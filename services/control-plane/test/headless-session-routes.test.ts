import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import express from "express";

import { overrideDataDir } from "../src/config.js";
import { createConversationAction, getConversationAction, markConversationActionPendingApproval } from "../src/conversation-action-store.js";
import { registerHeadlessSessionRoutes } from "../src/routes/headless-session-routes.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";

function getSingleParam(value: unknown): string | null { return typeof value === "string" && value ? value : null; }

async function withServer<T>(fn: (base: string, sessionId: string, root: string) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-headless-"));
  const previousBackend = getJsonStorageBackend();
  const previous = { dir: process.env.MY_MATE_DATA_DIR, backend: process.env.MY_MATE_STORAGE_BACKEND };
  process.env.MY_MATE_DATA_DIR = root;
  process.env.MY_MATE_STORAGE_BACKEND = "file-json";
  overrideDataDir(root);
  setJsonStorageBackend(createJsonStorageBackend("file-json"));
  const app = express();
  app.use(express.json());
  registerHeadlessSessionRoutes(app, getSingleParam);
  const server = app.listen(0);
  try {
    const session = createSession({ title: "headless" });
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, session.session_id, root);
  } finally {
    server.close();
    setJsonStorageBackend(previousBackend);
    for (const [key, value] of [["MY_MATE_DATA_DIR", previous.dir], ["MY_MATE_STORAGE_BACKEND", previous.backend]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete process.env.MY_MATE_HEADLESS_APPROVALS;
    delete process.env.MY_MATE_HEADLESS_WORKSPACE_ROOTS;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function pending(sessionId: string, risk: "T0" | "T3", args: Record<string, unknown> = {}) {
  const action = createConversationAction({ workspaceId: "default", sessionId, toolCallId: `call-${risk}-${Math.random()}`,
    toolName: "workspace_run_command", arguments: args, riskLevel: risk });
  return markConversationActionPendingApproval(action, { type: "capability.approve", capability_id: "workspace_run_command",
    executor: "worker", risk_level: risk, arguments: args });
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("headless approvals are denied unless explicitly enabled", async () => {
  await withServer(async (base, sessionId) => {
    const action = pending(sessionId, "T0");
    const res = await post(`${base}/api/sessions/${sessionId}/pending-approvals/${action.action_id}/approve`, {});
    assert.equal(res.status, 403);
    assert.equal(getConversationAction(sessionId, action.action_id)?.status, "pending_approval");
  });
});

test("only_if_low_risk approves T0 but refuses T3 and public network", async () => {
  await withServer(async (base, sessionId) => {
    process.env.MY_MATE_HEADLESS_APPROVALS = "1";
    const low = pending(sessionId, "T0");
    const high = pending(sessionId, "T3");
    const net = pending(sessionId, "T0", { network: "public" });
    const list = await (await fetch(`${base}/api/sessions/${sessionId}/pending-approvals`)).json() as { items: { action_id: string; low_risk: boolean }[] };
    assert.equal(list.items.find((i) => i.action_id === low.action_id)?.low_risk, true);
    assert.equal(list.items.find((i) => i.action_id === high.action_id)?.low_risk, false);
    assert.equal((await post(`${base}/api/sessions/${sessionId}/pending-approvals/${high.action_id}/approve`, { only_if_low_risk: true })).status, 403);
    assert.equal((await post(`${base}/api/sessions/${sessionId}/pending-approvals/${net.action_id}/approve`, { only_if_low_risk: true })).status, 403);
    assert.equal((await post(`${base}/api/sessions/${sessionId}/pending-approvals/${low.action_id}/approve`, { only_if_low_risk: true })).status, 200);
    const approved = getConversationAction(sessionId, low.action_id);
    assert.equal(approved?.status, "running");
    assert.equal(approved?.result?.headless_approved, true);
    assert.equal((await post(`${base}/api/sessions/${sessionId}/pending-approvals/${low.action_id}/approve`, {})).status, 409);
    assert.equal((await post(`${base}/api/sessions/${sessionId}/pending-approvals/${high.action_id}/reject`, {})).status, 200);
    assert.equal(getConversationAction(sessionId, high.action_id)?.status, "failed");
  });
});

test("headless workspace binding enforces the realpath allowlist", async () => {
  await withServer(async (base, sessionId, root) => {
    const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-allowed-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-outside-"));
    try {
      const project = path.join(allowed, "proj");
      fs.mkdirSync(project);
      assert.equal((await post(`${base}/api/sessions/${sessionId}/headless-workspace`, { path: project })).status, 403, "disabled by default");
      process.env.MY_MATE_HEADLESS_WORKSPACE_ROOTS = allowed;
      assert.equal((await post(`${base}/api/sessions/${sessionId}/headless-workspace`, { path: outside })).status, 403);
      assert.equal((await post(`${base}/api/sessions/${sessionId}/headless-workspace`, { path: path.join(project, "..", "..") })).status, 403);
      let linked = false;
      try { fs.symlinkSync(outside, path.join(allowed, "link"), "junction"); linked = true; } catch { /* symlinks unavailable */ }
      if (linked) assert.equal((await post(`${base}/api/sessions/${sessionId}/headless-workspace`, { path: path.join(allowed, "link") })).status, 403);
      assert.equal((await post(`${base}/api/sessions/${sessionId}/headless-workspace`, { path: project })).status, 200);
      assert.ok(root);
    } finally {
      fs.rmSync(allowed, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test("exec-summary returns usage totals and artifacts", async () => {
  await withServer(async (base, sessionId) => {
    const body = await (await fetch(`${base}/api/sessions/${sessionId}/exec-summary`)).json() as { usage: { input_tokens: number }; artifacts: unknown[] };
    assert.equal(body.usage.input_tokens, 0);
    assert.deepEqual(body.artifacts, []);
  });
});
