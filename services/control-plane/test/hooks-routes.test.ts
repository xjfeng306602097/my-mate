import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { conversationWorkspaceSessionId } from "../src/conversation-coding-workspace.js";
import { runPreToolUseHooks, type HookContext } from "../src/hooks/engine.js";
import type { HookDefinition } from "../src/hooks/types.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const askHook: HookDefinition = { id: "ask", event: "PreToolUse", source: "user", matcher: "*", type: "command", command: ["x"], timeout_ms: 1000, required: false, on_error: "allow" };
const askCtx = (requestApproval?: HookContext["requestApproval"]): HookContext =>
  ({ sessionId: "s", hooks: [askHook], audit: () => undefined, runner: async () => ({ decision: "ask", reason: "confirm" }), requestApproval });

test("ask: approved allows, rejected denies, missing callback denies", async () => {
  assert.equal((await runPreToolUseHooks(askCtx(async () => true), "t", {})).action, "allow");
  assert.equal((await runPreToolUseHooks(askCtx(async () => false), "t", {})).action, "deny");
  const none = await runPreToolUseHooks(askCtx(), "t", {});
  assert.equal(none.action, "deny");
  assert.match((none as { reason: string }).reason, /unavailable/u);
});

test("workspace hooks routes: inspect, stale digest, approve, revoke, unbound denial", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-route-"));
  fs.mkdirSync(path.join(root, ".my-mate"));
  fs.writeFileSync(path.join(root, ".my-mate", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ command: ["node", "-v"] }] } }));
  const session = createSession({ workspace_id: "default", created_by: "test" });
  const unbound = createSession({ workspace_id: "default", created_by: "test" });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: conversationWorkspaceSessionId(session), desktopInstanceId: "d1",
    capabilityId: "workspace.bind", rootPath: root, access: "sandbox-write", scope: "session" } as Parameters<typeof registerWorkspaceBinding>[0]);
  const server = await startTestServer();
  const base = `${server.baseUrl}/api/registry/workspace-hooks`;
  try {
    const seen = await getJson(`${base}?session_id=${session.session_id}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.approved, false);
    assert.equal(seen.body.hooks.length, 1);
    assert.equal((await postJson(`${base}/approve`, { session_id: session.session_id, digest: "stale" })).status, 409);
    assert.equal((await postJson(`${base}/approve`, { session_id: session.session_id, digest: seen.body.digest })).status, 201);
    assert.equal((await getJson(`${base}?session_id=${session.session_id}`)).body.approved, true);
    assert.equal((await postJson(`${base}/revoke`, { digest: seen.body.digest })).status, 200);
    assert.equal((await getJson(`${base}?session_id=${session.session_id}`)).body.approved, false);
    assert.equal((await postJson(`${base}/revoke`, { digest: seen.body.digest })).status, 404);
    assert.equal((await getJson(`${base}?session_id=${unbound.session_id}`)).status, 404);
    assert.equal((await postJson(`${base}/approve`, { session_id: unbound.session_id, digest: seen.body.digest })).status, 404);
  } finally { await server.close?.(); }
});
