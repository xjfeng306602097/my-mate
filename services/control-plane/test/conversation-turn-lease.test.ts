import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { CONVERSATION_TURN_LEASES_DIR } from "../src/config.js";
import {
  acquireConversationTurnLease,
  assertConversationTurnLeaseFence,
  releaseConversationTurnLease,
  renewConversationTurnLease,
} from "../src/conversation-turn-lease-store.js";
import { postJson, resetTestRoot } from "./helpers.js";

function seededLeasePath(workspaceId: string, sessionId: string): string {
  return path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(sessionId)}.json`);
}

function seededFencePath(workspaceId: string, sessionId: string): string {
  return path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(sessionId)}.fence.json`);
}

function seedActiveLease(input: { workspaceId: string; sessionId: string; ownerHost: string; ownerPid: number; token: number }) {
  const target = seededLeasePath(input.workspaceId, input.sessionId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify({
    schema_version: 2,
    lease_id: `seed-${input.sessionId}`,
    fencing_token: input.token,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    owner_id: `conversation-websocket:${input.ownerPid}:seed`,
    owner_host: input.ownerHost,
    owner_pid: input.ownerPid,
    instance_epoch: "prior-runtime",
    request_id: "seed-request",
    acquired_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 120_000).toISOString(),
    status: "active",
  }, null, 2)}\n`, "utf8");
  fs.writeFileSync(seededFencePath(input.workspaceId, input.sessionId), `${JSON.stringify({ schema_version: 1, fencing_token: input.token })}\n`, "utf8");
}

async function exitedChildPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  assert.ok(child.pid);
  return child.pid;
}

test("Conversation Turn Lease fences an expired owner with a monotonic token", async () => {
  resetTestRoot();
  const first = acquireConversationTurnLease({
    workspaceId: "default",
    sessionId: "turn-lease-session",
    ownerId: "owner-a",
    requestId: "request-a",
    ttlMs: 1_000,
  });
  assert.ok(first);
  assert.equal(assertConversationTurnLeaseFence(first), true);
  assert.equal(acquireConversationTurnLease({ workspaceId: "default", sessionId: "turn-lease-session", ownerId: "owner-b" }), null);
  assert.ok(renewConversationTurnLease(first, 1_000));
  assert.equal(releaseConversationTurnLease(first), true);

  const second = acquireConversationTurnLease({
    workspaceId: "default",
    sessionId: "turn-lease-session",
    ownerId: "owner-b",
    requestId: "request-b",
  });
  assert.ok(second);
  assert.ok(second.fencing_token > first.fencing_token);
  assert.equal(assertConversationTurnLeaseFence(first), false);
  assert.equal(assertConversationTurnLeaseFence(second), true);
});

test("Conversation Turn Lease only reclaims a dead same-host owner and monotonically fences it", async () => {
  resetTestRoot();
  const workspaceId = "default";

  const deadSessionId = "turn-lease-dead-local";
  const deadPid = await exitedChildPid();
  seedActiveLease({ workspaceId, sessionId: deadSessionId, ownerHost: os.hostname(), ownerPid: deadPid, token: 41 });
  const deadOriginal = JSON.parse(fs.readFileSync(seededLeasePath(workspaceId, deadSessionId), "utf8"));
  const reclaimed = acquireConversationTurnLease({ workspaceId, sessionId: deadSessionId, ownerId: "recovery-owner" });
  assert.ok(reclaimed, "a dead same-host owner should be recoverable before TTL expiry");
  assert.equal(reclaimed.fencing_token, 42);
  assert.equal(assertConversationTurnLeaseFence(deadOriginal), false);
  assert.equal(assertConversationTurnLeaseFence(reclaimed), true);

  const liveSessionId = "turn-lease-live-local";
  seedActiveLease({ workspaceId, sessionId: liveSessionId, ownerHost: os.hostname(), ownerPid: process.pid, token: 6 });
  assert.equal(acquireConversationTurnLease({ workspaceId, sessionId: liveSessionId, ownerId: "other-owner" }), null);

  const remoteSessionId = "turn-lease-remote-owner";
  seedActiveLease({ workspaceId, sessionId: remoteSessionId, ownerHost: "remote-control-plane", ownerPid: deadPid, token: 9 });
  assert.equal(acquireConversationTurnLease({ workspaceId, sessionId: remoteSessionId, ownerId: "other-owner" }), null);
});

test("concurrent Conversation Turn entries execute the Provider only once", async () => {
  resetTestRoot();
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
  let providerStarted!: () => void;
  const providerStart = new Promise<void>((resolve) => { providerStarted = resolve; });
  let streamCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "lease-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    streamCalls += 1;
    providerStarted();
    await providerGate;
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "lease-model", usage: { input_tokens: 4 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Completed once." } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "turn-lease-provider",
      name: "Turn Lease Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["lease-model"],
      default_model: "lease-model",
      credential_source: "managed",
      api_key: "lease-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/turn-lease-provider/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Run one durable turn",
      provider_connection_id: "turn-lease-provider",
      model: "lease-model",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const first = app.locals.streamConversationTurn({
      sessionId,
      resumeLatestUser: true,
      turnRequestId: "first-request",
      onDelta: () => {},
    });
    await providerStart;
    await assert.rejects(
      () => app.locals.streamConversationTurn({
        sessionId,
        resumeLatestUser: true,
        turnRequestId: "duplicate-request",
        onDelta: () => {},
      }),
      (error: unknown) => (error as { code?: string }).code === "conversation_turn_in_progress",
    );
    releaseProvider();
    const completed = await first;
    assert.equal(completed.assistantMessage.content.text, "Completed once.");
    assert.equal(streamCalls, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
