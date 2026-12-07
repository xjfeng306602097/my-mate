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
  currentConversationTurnLeaseInstanceEpoch,
  isConversationTurnLeaseActive,
  assertConversationTurnLeaseFence,
  DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS,
  releaseConversationTurnLease,
  renewConversationTurnLease,
  resolveConversationTurnLeaseTtlMs,
} from "../src/conversation-turn-lease-store.js";
import { listTaskCheckpoints } from "../src/task-checkpoint-store.js";
import { postJson, resetTestRoot, startTestServer, withSyntheticProviderToolProbe } from "./helpers.js";

function seededLeasePath(workspaceId: string, sessionId: string): string {
  return path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(sessionId)}.json`);
}

function seededFencePath(workspaceId: string, sessionId: string): string {
  return path.join(CONVERSATION_TURN_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(sessionId)}.fence.json`);
}

test("Conversation Turn Lease defaults to the long-task budget and preserves short test overrides", () => {
  assert.equal(DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS, 30 * 60_000);
  assert.equal(resolveConversationTurnLeaseTtlMs(undefined), 30 * 60_000);
  assert.equal(resolveConversationTurnLeaseTtlMs("4500"), 4_500);
});

function seedActiveLease(input: { workspaceId: string; sessionId: string; ownerHost: string; ownerPid: number; token: number; instanceEpoch?: string }) {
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
    instance_epoch: input.instanceEpoch ?? "prior-runtime",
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
  const wallClockJumpedLease = JSON.parse(fs.readFileSync(seededLeasePath("default", "turn-lease-session"), "utf8"));
  wallClockJumpedLease.expires_at = "1970-01-01T00:00:00.000Z";
  fs.writeFileSync(
    seededLeasePath("default", "turn-lease-session"),
    `${JSON.stringify(wallClockJumpedLease, null, 2)}\n`,
    "utf8",
  );
  assert.equal(assertConversationTurnLeaseFence(first), true, "an absolute clock jump must not expire a v2 lease");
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

test("an expired unchanged heartbeat stays expired across repeated liveness checks", async () => {
  resetTestRoot();
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: "stable-expiry", ttlMs: 1_000 })!;
  assert.equal(isConversationTurnLeaseActive(lease), true);
  await new Promise(resolve => setTimeout(resolve, 1_050));
  for (let i = 0; i < 4; i++) assert.equal(isConversationTurnLeaseActive(lease), false);
  const next = acquireConversationTurnLease({ workspaceId: "default", sessionId: lease.session_id })!;
  assert.ok(next.fencing_token > lease.fencing_token);
  releaseConversationTurnLease(next);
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
  seedActiveLease({
    workspaceId,
    sessionId: liveSessionId,
    ownerHost: os.hostname(),
    ownerPid: process.pid,
    token: 6,
    instanceEpoch: currentConversationTurnLeaseInstanceEpoch(),
  });
  assert.equal(acquireConversationTurnLease({ workspaceId, sessionId: liveSessionId, ownerId: "other-owner" }), null);

  const restartedSamePidSessionId = "turn-lease-same-pid-prior-epoch";
  seedActiveLease({
    workspaceId,
    sessionId: restartedSamePidSessionId,
    ownerHost: os.hostname(),
    ownerPid: process.pid,
    token: 12,
    instanceEpoch: "prior-container-pid-1-epoch",
  });
  const reclaimedSamePid = acquireConversationTurnLease({ workspaceId, sessionId: restartedSamePidSessionId, ownerId: "restarted-pid-1" });
  assert.ok(reclaimedSamePid, "a same-host same-PID lease from a prior runtime instance_epoch should be reclaimed immediately after restart");
  assert.equal(reclaimedSamePid.fencing_token, 13);
  releaseConversationTurnLease(reclaimedSamePid);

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
  const app = createApp({ doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) }, conversation: { fetchImpl: providerFetch } });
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

test("an HTTP message turn returns conflict while another entry owns the session lease", async () => {
  resetTestRoot();
  let streamCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "http-lease-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    streamCalls += 1;
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "http-lease-model", usage: { input_tokens: 4 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Completed once." } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({ doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) }, conversation: { fetchImpl: providerFetch } });
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "http-turn-lease-provider",
      name: "HTTP Turn Lease Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["http-lease-model"],
      default_model: "http-lease-model",
      credential_source: "managed",
      api_key: "http-lease-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/http-turn-lease-provider/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Run one HTTP turn",
      provider_connection_id: "http-turn-lease-provider",
      model: "http-lease-model",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const activeLease = acquireConversationTurnLease({
      workspaceId: "default",
      sessionId,
      ownerId: "concurrent-entry",
      requestId: "first-request",
    });
    assert.ok(activeLease);
    const response = await postJson(`${baseUrl}/api/sessions/${sessionId}/messages`, { content: "Second request" });

    assert.equal(response.status, 409);
    assert.equal(response.body.code, "conversation_turn_in_progress");
    assert.equal(streamCalls, 0);
    assert.equal(listTaskCheckpoints(sessionId).length, 0);
    assert.equal(releaseConversationTurnLease(activeLease), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("HTTP conversation interrupt durably marks the active owner lease", async () => {
  resetTestRoot();
  const app = createApp();
  const server = app.listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Interrupt this remote turn",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const lease = acquireConversationTurnLease({
      workspaceId: "default",
      sessionId,
      ownerId: "remote-control-plane",
      requestId: "remote-turn-request",
    });
    assert.ok(lease);

    const wrongRequest = await postJson(`${baseUrl}/api/sessions/${sessionId}/conversation/interrupt`, {
      request_id: "different-turn-request",
    });
    assert.equal(wrongRequest.status, 409);
    assert.equal(wrongRequest.body.code, "conversation_interrupt_not_active");

    const interrupted = await postJson(`${baseUrl}/api/sessions/${sessionId}/conversation/interrupt`, {
      request_id: "remote-turn-request",
      reason: "Stop from another Control Plane instance.",
    });
    assert.equal(interrupted.status, 202);
    assert.ok(interrupted.body.cancel_requested_at);
    const renewed = renewConversationTurnLease(lease!, 1_000);
    assert.equal(renewed?.cancel_reason, "Stop from another Control Plane instance.");
    assert.ok(renewed?.cancel_requested_at);
    assert.equal(releaseConversationTurnLease(lease!), true);

    const inactive = await postJson(`${baseUrl}/api/sessions/${sessionId}/conversation/interrupt`, {});
    assert.equal(inactive.status, 409);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("HTTP conversation cancellation wakes local execution with the default long lease", async () => {
  resetTestRoot();
  const previousTtl = process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS;
  delete process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS;
  let providerStarted!: () => void;
  const started = new Promise<void>((resolve) => { providerStarted = resolve; });
  let providerAborted = false;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerStarted();
    await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => {
        providerAborted = true;
        reject(Object.assign(new Error("Task stopped by the user."), { name: "AbortError" }));
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    throw new Error("unreachable");
  };
  const server = await startTestServer({ conversation: { fetchImpl: providerFetch }, doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) } });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "http-cancel-provider", name: "HTTP Cancel Provider", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: "https://provider.example", models: ["glm-5.2"], default_model: "glm-5.2", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "http-cancel-secret", status: "active", metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/http-cancel-provider/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "Start a cancellable turn", provider_connection_id: "http-cancel-provider", model: "glm-5.2", defer_conversation_reply: true });
    const sessionId = String(created.body.session.session_id);
    const request = postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, { content: "Continue the long task", provider_connection_id: "http-cancel-provider", model: "glm-5.2" });
    await started;
    const interrupted = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/conversation/interrupt`, { reason: "Cancel from another process." });
    assert.equal(interrupted.status, 202, JSON.stringify(interrupted.body));
    const response = await Promise.race([request, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("HTTP conversation did not abort")), 8_000))]);
    assert.equal(response.status, 201);
    assert.equal(providerAborted, true);
  } finally {
    await server.close();
    if (previousTtl === undefined) delete process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS;
    else process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS = previousTtl;
  }
});
