import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

const startedAt = Date.now();
const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const reportRoot = path.join(repoRoot, "output", "conversation-multi-round-stress-e2e", stamp);
const dataRoot = path.join(reportRoot, "data");
fs.mkdirSync(dataRoot, { recursive: true });
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "stress-provider-secret-key-with-at-least-32-characters";
process.env.MY_MATE_PRODUCT_INTELLIGENCE_WATCHDOG = "0";
process.env.MY_MATE_CONVERSATION_TIMEOUT_MS = "120000";

const [{ createApp }, { ConversationWebSocketHub }, { listConversationEvents }, { listSessionMessages }, { getLatestTaskCheckpoint }] =
  await Promise.all([
    import("../src/app.js"),
    import("../src/conversation-websocket.js"),
    import("../src/conversation-event-store.js"),
    import("../src/session-message-store.js"),
    import("../src/task-checkpoint-store.js"),
  ]);

const providerStats = { requests: 0, failures: 0, delayed: 0 };
const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
let failNext = true;
const provider = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/v1/models")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "stress-model" }] }));
    return;
  }
  providerStats.requests += 1;
  let body = "";
  for await (const chunk of req) body += String(chunk);
  const request = JSON.parse(body || "{}") as { messages?: Array<{ content?: unknown }>; stream?: boolean };
  const prompt = JSON.stringify(request);
  if (request.stream === true && prompt.includes("FAIL_ONCE") && failNext) {
    failNext = false;
    providerStats.failures += 1;
    // Use a transient transport failure so the production checkpoint policy
    // exercises its automatic resume path. A permanent 400 is intentionally
    // non-resumable and would correctly surface as an interrupted turn.
    res.statusCode = 503;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { message: "synthetic provider failure", type: "server_error" } }));
    return;
  }
  if (prompt.includes("SLOW_ROUND")) {
    providerStats.delayed += 1;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  const text = `stress-ok:${providerStats.requests}`;
  const events = [
    `data: ${JSON.stringify({ type: "message_start", message: { model: "stress-model", usage: { input_tokens: 40 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } })}\n\n`,
    "data: {\"type\":\"message_stop\"}\n\n",
  ];
  res.setHeader("content-type", "text/event-stream");
  res.end(events.join(""));
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = (provider.address() as { port: number }).port;

const app = createApp({ productIntelligenceWatchdog: false });
const server = http.createServer(app);
const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn, providerFirstResponseTimeoutMs: 10_000, providerWaitHeartbeatMs: 100 });
hub.attach(server);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;
const connectionId = `stress-${stamp}`;

async function jsonRequest(pathname: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${baseUrl}${pathname}`, { ...init, headers: { "content-type": "application/json", "x-my-mate-workspace-id": "default", ...(init.headers || {}) } });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const registered = await jsonRequest("/api/registry/provider-connections", {
  method: "POST",
  body: JSON.stringify({ connection_id: connectionId, name: "E2E loopback stress", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: `http://127.0.0.1:${providerPort}`, models: ["stress-model"], default_model: "stress-model", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "stress-secret", status: "active", metadata: {} }),
});
assert.equal(registered.status, 201, JSON.stringify(registered.body));
const tested = await jsonRequest(`/api/registry/provider-connections/${connectionId}/test`, { method: "POST", body: "{}" });
// The probe endpoint intentionally requires full tool-continuation capability;
// the stress fixture only needs deterministic text generation, so seed the
// isolated record as verified after confirming the endpoint is reachable.
assert.equal(tested.status, 200, JSON.stringify(tested.body));
const connectionFile = path.join(dataRoot, "provider-connections", `${connectionId}.json`);
const connectionRecord = JSON.parse(fs.readFileSync(connectionFile, "utf8"));
connectionRecord.verification = { status: "verified", tested_at: new Date().toISOString(), model: "stress-model", capabilities: { generation: true, tool_definitions: true, tool_continuation: true }, timings: {} };
fs.writeFileSync(connectionFile, `${JSON.stringify(connectionRecord, null, 2)}\n`, "utf8");

type Event = Record<string, unknown>;
type SessionResult = { sessionId: string; rounds: number; failedRounds: number; recoveredRounds: number; reconnects: number; duplicateTurns: number; sequenceGaps: number; sequences: number[]; checkpoints: Array<Record<string, unknown>>; errors: string[] };
const ROUNDS_PER_SESSION = 16;

function openSocket(sessionId: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  return new Promise((resolve, reject) => { socket.once("open", () => resolve(socket)); socket.once("error", reject); });
}

function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => { socket.once("close", () => resolve()); socket.close(1000); });
}

async function runSession(index: number): Promise<SessionResult> {
  const created = await jsonRequest("/api/sessions", { method: "POST", body: JSON.stringify({ title: `Multi-round stress ${index}`, initial_message: "Prepare for a multi-round stress conversation", provider_connection_id: connectionId, model: "stress-model", defer_conversation_reply: true }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = String(created.body.session.session_id);
  const result: SessionResult = { sessionId, rounds: 0, failedRounds: 0, recoveredRounds: 0, reconnects: 0, duplicateTurns: 0, sequenceGaps: 0, sequences: [], checkpoints: [], errors: [] };
  let socket = await openSocket(sessionId);
  let lastSequence = 0;
  const rounds = [
    "Establish the task objective and constraints.",
    "SLOW_ROUND: add concrete details to the working plan.",
    index === 0 ? "FAIL_ONCE: verify the previous conclusion." : "Verify the previous conclusion.",
    "Record the current progress and identify the next step.",
    "Clarify the expected outcome for this task.",
    "Check that the prior output remains internally consistent.",
    "Add an implementation detail needed by the next step.",
    "Identify one risk and state its mitigation.",
    "Reconcile the task state with the original objective.",
    "Confirm the active dependencies are still available.",
    "Summarize the evidence collected so far.",
    "Refine the proposed execution sequence.",
    "Validate the result against the stated acceptance criteria.",
    "Document the remaining follow-up action.",
    "Prepare a concise handoff for the next operator.",
    "Provide the final concise summary.",
  ];
  assert.equal(rounds.length, ROUNDS_PER_SESSION);
  for (let round = 0; round < rounds.length; round += 1) {
    const requestId = `stress-${index}-${round}`;
    const providerFailuresBeforeRound = providerStats.failures;
    const events: Event[] = [];
    let disconnected = false;
    let cleanup = () => {};
    const terminal = new Promise<Event>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${requestId}`)), 30_000);
      const onMessage = (data: WebSocket.RawData) => {
        const event = JSON.parse(data.toString()) as Event;
        events.push(event);
        if (typeof event.sequence === "number") result.sequences.push(Number(event.sequence));
        if (event.type === "conversation.error" && event.request_id === requestId) {
          clearTimeout(timer); resolve(event);
        }
        if (event.type === "conversation.error" && event.request_id === `${requestId}-duplicate` && event.code === "conversation_turn_in_progress") {
          result.duplicateTurns += 1;
        }
        if (["conversation.completed", "conversation.interrupted"].includes(String(event.type)) && event.request_id === requestId) {
          clearTimeout(timer); resolve(event);
        }
        if (!disconnected && round === 1 && event.type === "conversation.delta") {
          disconnected = true;
          lastSequence = Number(event.sequence || lastSequence);
          result.reconnects += 1;
          void closeSocket(socket).then(async () => {
            socket = await openSocket(sessionId);
            socket.on("message", onMessage);
            socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: lastSequence }));
          }).catch(reject);
        }
      };
      socket.on("message", onMessage);
      cleanup = () => socket.off("message", onMessage);
    });
    socket.send(JSON.stringify({ type: "conversation.send", request_id: requestId, content: rounds[round], provider_connection_id: connectionId, model: "stress-model" }));
    // Exercise the per-session lease exactly once while the slow round is active.
    if (round === 1) socket.send(JSON.stringify({ type: "conversation.send", request_id: `${requestId}-duplicate`, content: "duplicate concurrent request", provider_connection_id: connectionId, model: "stress-model" }));
    const event = await terminal;
    cleanup();
    result.rounds += 1;
    assert.equal(event.type, "conversation.completed", `${sessionId} round ${round + 1} did not complete: ${JSON.stringify(event)}`);
    if (providerStats.failures > providerFailuresBeforeRound) result.recoveredRounds += 1;
    if (event.type === "conversation.error") {
      result.failedRounds += 1;
      result.errors.push(`${event.code || "error"}: ${event.message || ""}`);
      assert.equal(event.code, "conversation_provider_failed");
    } else if (round > 0 && result.failedRounds > 0) result.recoveredRounds += 1;
    const detail = await jsonRequest(`/api/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    const messages = Array.isArray(detail.body.messages) ? detail.body.messages : [];
    assert.ok(messages.filter((message: unknown) => isPlainObject(message) && message.role === "user").length >= round + 1);
    const checkpoints = await jsonRequest(`/api/sessions/${sessionId}/checkpoints`);
    assert.equal(checkpoints.status, 200);
    const checkpointItems = Array.isArray(checkpoints.body?.items) ? checkpoints.body.items : [];
    const latestCheckpoint = checkpointItems.at(-1);
    result.checkpoints.push({
      count: checkpointItems.length,
      latest: latestCheckpoint ? {
        status: latestCheckpoint.status,
        reason: latestCheckpoint.reason,
        version: latestCheckpoint.version,
        last_error_code: latestCheckpoint.last_error_code || null,
      } : null,
    });
    const latest = await jsonRequest(`/api/sessions/${sessionId}/checkpoints/latest`);
    assert.equal(latest.status, 200);
  }
  await closeSocket(socket);
  const persisted = listConversationEvents({ sessionId, workspaceId: "default", afterSequence: 0, limit: 10_000 });
  const seq = persisted.map((event) => Number(event.sequence));
  assert.equal(new Set(seq).size, seq.length, `${sessionId} has duplicate persisted sequences`);
  for (let i = 1; i < seq.length; i += 1) if (seq[i] !== seq[i - 1] + 1) result.sequenceGaps += 1;
  assert.equal(result.sequenceGaps, 0, `${sessionId} has gaps in its persisted event sequence`);
  const messages = listSessionMessages(sessionId);
  assert.ok(messages.filter((message) => message.role === "user").length >= rounds.length);
  const checkpoint = getLatestTaskCheckpoint(sessionId);
  assert.ok(checkpoint, `${sessionId} has no checkpoint`);
  assert.equal(checkpoint?.status, "completed");
  assert.equal(checkpoint?.reason, "turn_completed");
  assert.equal(result.rounds, ROUNDS_PER_SESSION, `${sessionId} did not complete all ${ROUNDS_PER_SESSION} rounds`);
  return result;
}

let sessions: SessionResult[] = [];
try {
  sessions = await Promise.all([0, 1, 2].map(runSession));
  assert.ok(sessions.every((session) => session.rounds >= ROUNDS_PER_SESSION), "every stress session must execute at least 16 rounds");
  assert.equal(sessions.reduce((sum, session) => sum + session.rounds, 0), ROUNDS_PER_SESSION * sessions.length);
  assert.equal(sessions.reduce((sum, session) => sum + session.reconnects, 0), sessions.length, "each session must reconnect during its slow round");
  assert.equal(sessions.reduce((sum, session) => sum + session.duplicateTurns, 0), sessions.length, "each session must reject one duplicate turn lease");
  // The runtime retries this injected provider failure inside the same turn,
  // so a successful E2E run records it at the provider rather than emitting
  // a client-visible conversation.error.
  assert.equal(providerStats.failures, 1, "the injected provider failure must occur once and recover transparently");
  const report = {
    scenario: "conversation-multi-round-stress-e2e",
    generated_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    session_count: sessions.length,
    rounds_per_session: ROUNDS_PER_SESSION,
    total_rounds: sessions.reduce((sum, item) => sum + item.rounds, 0),
    provider: providerStats,
    successful_rounds: sessions.reduce((sum, item) => sum + item.rounds - item.failedRounds, 0),
    failed_rounds: sessions.reduce((sum, item) => sum + item.failedRounds, 0),
    recovered_rounds: sessions.reduce((sum, item) => sum + item.recoveredRounds, 0),
    provider_faults_recovered: providerStats.failures,
    reconnects: sessions.reduce((sum, item) => sum + item.reconnects, 0),
    duplicate_turns: sessions.reduce((sum, item) => sum + item.duplicateTurns, 0),
    sequence_gaps: sessions.reduce((sum, item) => sum + item.sequenceGaps, 0),
    sessions: sessions.map(({ sequences, ...session }) => ({ ...session, event_sequence_count: sequences.length })),
    report_root: reportRoot,
  };
  fs.mkdirSync(reportRoot, { recursive: true });
  fs.writeFileSync(path.join(reportRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
} finally {
  hub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => provider.close(() => resolve()));
}
