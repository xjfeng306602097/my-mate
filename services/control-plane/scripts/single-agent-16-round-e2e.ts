import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

/**
 * Deterministic single-Agent conversation acceptance.
 *
 * Every Provider request is served by a loopback fixture. The scenario keeps
 * one session and sends sixteen user turns, which is long enough to expose
 * accidental per-turn state loss while remaining quick enough for CI.
 */
const startedAt = Date.now();
const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const reportRoot = path.join(repoRoot, "output", "single-agent-16-round-e2e", stamp);
const dataRoot = path.join(reportRoot, "data");
fs.mkdirSync(dataRoot, { recursive: true });
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "single-agent-e2e-secret-key-with-at-least-32-characters";
process.env.MY_MATE_PRODUCT_INTELLIGENCE_WATCHDOG = "0";
process.env.MY_MATE_CONVERSATION_TIMEOUT_MS = "120000";

const [
  { createApp },
  { ConversationWebSocketHub },
  { listConversationEvents },
  { listSessionMessages },
  { getLatestTaskCheckpoint },
] = await Promise.all([
  import("../src/app.js"),
  import("../src/conversation-websocket.js"),
  import("../src/conversation-event-store.js"),
  import("../src/session-message-store.js"),
  import("../src/task-checkpoint-store.js"),
]);

const model = "single-agent-e2e-model";
const providerStats = { requests: 0, modelCatalogRequests: 0, delayedRounds: 0 };
const provider = http.createServer(async (request, response) => {
  if (request.method === "GET" && request.url?.endsWith("/v1/models")) {
    providerStats.modelCatalogRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: model }] }));
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  providerStats.requests += 1;
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const payload = JSON.parse(body || "{}") as Record<string, unknown>;
  const serialized = JSON.stringify(payload);
  if (serialized.includes("SINGLE_AGENT_SLOW")) {
    providerStats.delayedRounds += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  const text = `single-agent-ok:${providerStats.requests}`;
  if (payload.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ model, choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] }));
    return;
  }
  const events = [
    { type: "message_start", message: { model, usage: { input_tokens: 24 } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = (provider.address() as { port: number }).port;

const app = createApp({ productIntelligenceWatchdog: false });
const server = http.createServer(app);
const hub = new ConversationWebSocketHub({
  security: app.locals.conversationSecurity,
  turnHandler: app.locals.streamConversationTurn,
  providerFirstResponseTimeoutMs: 10_000,
  providerWaitHeartbeatMs: 100,
});
hub.attach(server);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;
const connectionId = `single-agent-${stamp}`;

async function jsonRequest(pathname: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: { "content-type": "application/json", "x-my-mate-workspace-id": "default", ...(init.headers || {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const registered = await jsonRequest("/api/registry/provider-connections", {
  method: "POST",
  body: JSON.stringify({
    connection_id: connectionId,
    name: "Loopback single-Agent E2E Provider",
    agent_runtime: "glm",
    provider: "anthropic-compatible",
    protocol: "anthropic-messages",
    base_url: `http://127.0.0.1:${providerPort}`,
    models: [model],
    default_model: model,
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    api_key: "single-agent-e2e-secret",
    status: "active",
    metadata: { test_fixture: "single-agent-16-round-e2e" },
  }),
});
assert.equal(registered.status, 201, JSON.stringify(registered.body));
const tested = await jsonRequest(`/api/registry/provider-connections/${connectionId}/test`, { method: "POST", body: "{}" });
assert.equal(tested.status, 200, JSON.stringify(tested.body));
// The isolated fixture intentionally has no tool continuation. Mark only this
// disposable record verified after the reachability probe, like the existing
// deterministic stress harnesses do.
const connectionFile = path.join(dataRoot, "provider-connections", `${connectionId}.json`);
const connectionRecord = JSON.parse(fs.readFileSync(connectionFile, "utf8"));
connectionRecord.verification = {
  status: "verified",
  tested_at: new Date().toISOString(),
  model,
  capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  timings: {},
};
fs.writeFileSync(connectionFile, `${JSON.stringify(connectionRecord, null, 2)}\n`, "utf8");

type Event = Record<string, unknown>;
type StoredMessage = { role?: unknown };

function roleIs(message: StoredMessage, role: string): boolean {
  return message.role === role;
}

function eventNumber(event: Event, name: string): number | null {
  const value = event[name];
  return typeof value === "number" ? value : null;
}

function openSocket(sessionId: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}/conversation`);
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
    socket.close(1000);
  });
}

const rounds = [
  "Set the research objective and list the assumptions.",
  "Identify the primary entities and their relationships.",
  "SINGLE_AGENT_SLOW: expand the entity definitions with concrete examples.",
  "Summarize the first three conclusions without dropping details.",
  "List the risks and explain how each can be detected.",
  "Turn the risk list into measurable acceptance criteria.",
  "Compare two implementation options against those criteria.",
  "Choose the lower-risk option and explain the tradeoff.",
  "Draft a verification matrix for the selected option.",
  "Walk through the happy path using the verification matrix.",
  "Walk through a failure path and state the expected recovery.",
  "Check the earlier assumptions against the failure path.",
  "Revise any assumption that no longer holds.",
  "Produce a concise implementation checklist.",
  "Review the checklist for omissions and ordering problems.",
  "Return the final answer with conclusions, risks, and next actions.",
];

const created = await jsonRequest("/api/sessions", {
  method: "POST",
  body: JSON.stringify({
    title: "Deterministic single-Agent 16-round E2E",
    initial_message: "Prepare a bounded single-Agent conversation.",
    provider_connection_id: connectionId,
    model,
    defer_conversation_reply: true,
  }),
});
assert.equal(created.status, 201, JSON.stringify(created.body));
const sessionId = String(created.body.session?.session_id || "");
assert.ok(sessionId);

let socket = await openSocket(sessionId);
let reconnects = 0;
let duplicateLeaseErrors = 0;
const terminalEvents: Event[] = [];
const roundEvidence: Array<Record<string, unknown>> = [];

try {
  for (let index = 0; index < rounds.length; index += 1) {
    const requestId = `single-agent-round-${index + 1}`;
    const events: Event[] = [];
    let disconnected = false;
    let lastSequence = 0;
    let reconnectTask: Promise<void> | null = null;
    let listener: ((data: WebSocket.RawData) => void) | null = null;
    const terminal = new Promise<Event>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${requestId}`)), 30_000);
      listener = (data: WebSocket.RawData) => {
        const event = JSON.parse(data.toString()) as Event;
        events.push(event);
        const sequence = eventNumber(event, "sequence");
        if (sequence !== null) lastSequence = sequence;
        if (
          event.type === "conversation.error" &&
          event.request_id === `${requestId}-duplicate` && event.code === "conversation_turn_in_progress"
        ) {
          duplicateLeaseErrors += 1;
        }
        if (!disconnected && index === 2 && event.type === "conversation.delta") {
          disconnected = true;
          reconnects += 1;
          reconnectTask = closeSocket(socket).then(async () => {
            socket = await openSocket(sessionId);
            socket.on("message", listener!);
            socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: lastSequence }));
          }).catch(reject);
        }
        if (event.request_id !== requestId) return;
        if (event.type === "conversation.error" || event.type === "conversation.completed" || event.type === "conversation.interrupted") {
          clearTimeout(timeout);
          // Do not let the next user turn race the socket replacement. The
          // completion event may arrive on the old socket just after the
          // reconnect was initiated.
          if (reconnectTask) void reconnectTask.then(() => resolve(event), reject);
          else resolve(event);
        }
      };
      socket.on("message", listener);
    });
    socket.send(JSON.stringify({ type: "conversation.send", request_id: requestId, content: rounds[index], provider_connection_id: connectionId, model }));
    if (index === 2) {
      socket.send(JSON.stringify({ type: "conversation.send", request_id: `${requestId}-duplicate`, content: "duplicate concurrent request", provider_connection_id: connectionId, model }));
    }
    const terminalEvent = await terminal;
    if (listener) socket.off("message", listener);
    terminalEvents.push(terminalEvent);
    assert.equal(terminalEvent.type, "conversation.completed", JSON.stringify(terminalEvent));
    const detail = await jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const detailBody = detail.body && typeof detail.body === "object" ? detail.body as Record<string, unknown> : {};
    const messages = Array.isArray(detailBody.messages) ? detailBody.messages as StoredMessage[] : [];
    roundEvidence.push({
      round: index + 1,
      request_id: requestId,
      event_count: events.length,
      latest_sequence: lastSequence,
      persisted_user_messages: messages.filter((message) => roleIs(message, "user")).length,
      persisted_orchestrator_messages: messages.filter((message) => roleIs(message, "orchestrator")).length,
    });
  }
} finally {
  await closeSocket(socket);
}

const persistedEvents = listConversationEvents({ sessionId, workspaceId: "default", afterSequence: 0, limit: 20_000 });
const sequences = persistedEvents.map((event) => Number(event.sequence));
let sequenceGaps = 0;
for (let index = 1; index < sequences.length; index += 1) {
  if (sequences[index] !== sequences[index - 1] + 1) sequenceGaps += 1;
}
const messages = listSessionMessages(sessionId);
const checkpoint = getLatestTaskCheckpoint(sessionId);
assert.equal(rounds.length >= 16, true);
assert.equal(terminalEvents.length, rounds.length);
assert.ok(messages.filter((message) => roleIs(message, "user")).length >= rounds.length);
// Control Plane persists the main Agent's replies as `orchestrator` messages;
// the Provider role is represented in the conversation event payload.
const orchestratorMessages = messages.filter((message) => roleIs(message, "orchestrator"));
assert.ok(orchestratorMessages.length >= rounds.length);
assert.equal(new Set(sequences).size, sequences.length);
assert.equal(sequenceGaps, 0);
assert.ok(checkpoint);
assert.equal(reconnects, 1, "the slow round must exercise one WebSocket reconnect");
assert.equal(duplicateLeaseErrors, 1, "the concurrent duplicate turn must be rejected by the lease");
assert.equal(checkpoint?.status, "completed");
assert.equal(checkpoint?.reason, "turn_completed");

const report = {
  schema_version: 1,
  scenario: "single-agent-16-round-e2e",
  status: "passed",
  generated_at: new Date().toISOString(),
  duration_ms: Date.now() - startedAt,
  session_id: sessionId,
  agent_mode: "single_agent",
  round_count: rounds.length,
  minimum_required_rounds: 16,
  provider: providerStats,
  reconnects,
  duplicate_lease_errors: duplicateLeaseErrors,
  persisted_event_count: persistedEvents.length,
  event_sequence_count: sequences.length,
  sequence_gaps: sequenceGaps,
  persisted_user_messages: messages.filter((message) => roleIs(message, "user")).length,
  persisted_orchestrator_messages: orchestratorMessages.length,
  checkpoint: checkpoint ? { status: checkpoint.status, reason: checkpoint.reason, version: checkpoint.version } : null,
  rounds: roundEvidence,
  report_root: reportRoot,
};
fs.mkdirSync(reportRoot, { recursive: true });
fs.writeFileSync(path.join(reportRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

hub.close();
await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
