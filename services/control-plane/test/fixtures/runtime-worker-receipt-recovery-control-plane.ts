import http from "node:http";
import { createJsonStorageBackend, setJsonStorageBackend } from "../../src/storage-backend.js";
import { RuntimeWorkerHub } from "../../src/runtime-worker-hub.js";
import { WorkerRuntimeDispatcher } from "../../src/worker-runtime-dispatcher.js";
import { RuntimeWorkerConversationTurnDispatcher } from "../../src/runtime-worker-conversation-turn.js";
import { createSession, getSession } from "../../src/session-store.js";
import { listSessionMessages } from "../../src/session-message-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../../src/provider-connection-store.js";
import { upsertAgentDefinition } from "../../src/agent-runtime-store.js";
import type { NodeProvisioner } from "../../src/node-provisioner.js";
import type { RuntimeWorkerJob, WorkerLease } from "../../src/runtime-protocol.js";
import { getRuntimeJobRecord } from "../../src/runtime/runtime-job-store.js";
import { getLatestTaskCheckpoint } from "../../src/task-checkpoint-store.js";

const [mode, portText, workerId, token, providerUrl, requestedSessionId, intent] = process.argv.slice(2);
if (!mode || !portText || !workerId || !token || !providerUrl || !intent) {
  throw new Error("Usage: <initial|recover> <port> <worker-id> <token> <provider-url> [session-id] <intent>");
}

setJsonStorageBackend(createJsonStorageBackend("sqlite"), "explicit");

const connectionId = "receipt-recovery-provider";
const agentId = "receipt-recovery-agent";
const hub = new RuntimeWorkerHub();
let provisionCalls = 0;
let turnStatus: "idle" | "dispatching" | "accepted" | "completed" | "failed" = "idle";
let accepted: Record<string, string> | null = null;
let failure: string | null = null;
let sessionId = requestedSessionId || "";

const provisioner: NodeProvisioner = {
  kind: "prestarted-receipt-worker",
  async provisionWorker(request) {
    provisionCalls += 1;
    const timestamp = new Date().toISOString();
    const lease: WorkerLease = {
      lease_id: `receipt-lease:${request.job.job_id}`,
      worker_id: workerId,
      target_kind: "docker-worker",
      run_id: request.job.run_id,
      node_run_id: request.job.node_run_id,
      container_id: "prestarted-external-worker",
      execution_ref: null,
      acquired_at: timestamp,
      expires_at: null,
      metadata: { fixture: "runtime-worker-receipt-recovery" },
    };
    return { status: "ready", lease };
  },
  async releaseWorker() {
    // The external test daemon deliberately survives Control Plane replacement.
    return undefined;
  },
};

const dispatcher = new WorkerRuntimeDispatcher(hub, provisioner, {} as never);
const conversation = new RuntimeWorkerConversationTurnDispatcher(dispatcher);

function seed(): string {
  const connection = upsertProviderConnection({
    connection_id: connectionId,
    name: "Receipt recovery local Anthropic fixture",
    agent_runtime: "claude-sdk",
    provider: "anthropic-fixture",
    protocol: "anthropic-messages",
    base_url: providerUrl,
    models: ["claude-sonnet-4-20250514"],
    default_model: "claude-sonnet-4-20250514",
    api_key: "receipt-recovery-fixture-key",
    credential_source: "managed",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "local receipt recovery fixture",
    duration_ms: 1,
    model: connection.default_model || "claude-sonnet-4-20250514",
  });
  upsertAgentDefinition({
    agentId,
    name: "Receipt recovery worker",
    createdBy: "receipt-recovery-e2e",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connectionId, model: connection.default_model, allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createSession({
    title: "Runtime Worker receipt recovery",
    agent_id: agentId,
    provider_connection_id: connectionId,
    model: connection.default_model || "claude-sonnet-4-20250514",
    created_by: "receipt-recovery-e2e",
    initial_message: intent,
  }).session_id;
}

if (mode === "initial") sessionId = seed();
if (!sessionId || !getSession(sessionId)) throw new Error("Receipt recovery session is unavailable.");

// The first Control Plane registers the expected daemon. The replacement Hub
// must authenticate it with the same process-wide token without overwriting
// the persisted active-job link used to recover its durable event stream.
if (mode === "initial") {
  hub.expectWorker({ workerId, token, metadata: { fixture: "runtime-worker-receipt-recovery" } });
}

function startTurn(): void {
  if (turnStatus !== "idle") return;
  turnStatus = "dispatching";
  void conversation.dispatch({
    sessionId,
    content: intent,
    providerConnectionId: connectionId,
    model: "claude-sonnet-4-20250514",
    allowedToolNames: [],
    automaticResume: mode === "recover",
    onDelta: async () => {},
    onRuntimeWorkerAccepted: async (receipt) => {
      accepted = receipt;
      turnStatus = "accepted";
    },
  }).then(() => {
    turnStatus = "completed";
  }).catch((error) => {
    failure = error instanceof Error ? error.stack || error.message : String(error);
    turnStatus = "failed";
  });
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url || "/", "http://fixture.local");
  if (request.method === "POST" && url.pathname === "/dispatch") {
    startTurn();
    response.writeHead(202, { "content-type": "application/json" });
    response.end(JSON.stringify({ session_id: sessionId }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/state") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      mode,
      session_id: sessionId,
      turn_status: turnStatus,
      accepted,
      failure,
      provision_calls: provisionCalls,
      worker_summary: hub.getSummary(),
      runtime_job: accepted ? getRuntimeJobRecord(accepted.runId, accepted.jobId) : null,
      checkpoint: getLatestTaskCheckpoint(sessionId),
      session_metadata: getSession(sessionId)?.metadata || null,
      assistant_messages: listSessionMessages(sessionId)
        .filter((message) => message.role === "orchestrator")
        .map((message) => message.content),
    }));
    return;
  }
  response.writeHead(404);
  response.end();
});
hub.attach(server);
server.listen(Number(portText), "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ event: "ready", mode, port: Number(portText), session_id: sessionId })}\n`);
  if (mode === "recover") startTurn();
});

const close = () => {
  hub.close();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
