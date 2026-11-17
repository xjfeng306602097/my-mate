import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import type { NodeProvisioner } from "../src/node-provisioner.js";
import { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import type { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import type { RuntimeWorkerJob, WorkerEvidence, WorkerEvent } from "../src/runtime-protocol.js";
import { saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import { getRuntimeJobRecord, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { createStubExecutionAdapter, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { isPlainObject } from "../src/utils.js";

const signingSecret = "worker-review-fixture-only";

function headers(principalId = "reviewer", role = "owner", principalType = "user", workspaceId = "default") {
  const workspace = { workspace_id: workspaceId, workspace_name: workspaceId, role };
  const payload = Buffer.from(JSON.stringify({ schema_version: 1,
    principal: { principal_id: principalId, display_name: principalId, principal_type: principalType },
    selected_workspace: workspace, memberships: [workspace], permissions: [], auth_method: "bearer",
    issued_at: new Date().toISOString(), request_id: "review-api-fixture" })).toString("base64url");
  return { "x-my-mate-auth-context": payload,
    "x-my-mate-auth-signature": createHmac("sha256", signingSecret).update(payload).digest("base64url") };
}

async function waitUntil(predicate: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "the HTTP continuation must settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fixtureDispatcher() {
  const hub = { setEventHandler() {}, setTerminalEventHandler() {}, setStaleHandler() {},
    addEvidenceListener() { return () => {}; }, registerJobToolBridge() { return () => {}; } } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = { kind: "review-fixture", async provisionWorker() { throw new Error("No production worker."); } };
  const dispatcher = new WorkerRuntimeDispatcher(hub, provisioner, createStubExecutionAdapter());
  const evidenceListeners = new Set<(value: WorkerEvidence) => void | Promise<void>>();
  const eventListeners = new Set<(value: WorkerEvent) => void | Promise<void>>();
  const jobs: RuntimeWorkerJob[] = [];
  dispatcher.dispatchJob = async (job) => { jobs.push(job); return { status: "accepted", dispatch_id: job.job_id,
    job, target_kind: "local", worker_id: "fixture-worker", lease_id: null, accepted_at: new Date().toISOString(),
    worker_events: [], compatibility: { adapter_kind: "review-fixture", raw_ref: {
      dispatch_id: job.job_id, provider_refs: {},
    } } }; };
  dispatcher.addWorkerEvidenceListener = (listener) => { evidenceListeners.add(listener); return () => { evidenceListeners.delete(listener); }; };
  dispatcher.addWorkerEventListener = (listener) => { eventListeners.add(listener); return () => { eventListeners.delete(listener); }; };
  async function emit(job: RuntimeWorkerJob, kind: WorkerEvidence["kind"], sequence: number, payload: unknown) {
    const evidence: WorkerEvidence = { evidence_schema_version: 2, evidence_id: `${job.job_id}:evidence:${sequence}`,
      run_id: job.run_id, node_run_id: job.node_run_id, job_id: job.job_id, worker_id: "fixture-worker",
      kind, summary: kind, inline_payload: payload, storage_uri: null, redaction_status: "not_required", created_at: new Date().toISOString() };
    saveWorkerEvidence(evidence);
    for (const listener of evidenceListeners) await listener(evidence);
  }
  async function complete(job: RuntimeWorkerJob, text: string) {
    await emit(job, "model_text", 100, { text });
    const event = { kind: "worker.completed", event_id: `${job.job_id}:completed`, idempotency_key: `${job.job_id}:completed`,
      sequence: 101, run_id: job.run_id, node_run_id: job.node_run_id, job_id: job.job_id, worker_id: "fixture-worker",
      created_at: new Date().toISOString(), report: { status: "completed", progress: { message: text } } } as WorkerEvent;
    for (const listener of eventListeners) await listener(event);
  }
  return { dispatcher, jobs, emit, complete };
}

async function setup() {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "worker-review-provider", name: "Review fixture", agent_runtime: "glm",
    provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.example", models: ["review-model"],
    default_model: "review-model", api_key: "fixture-only", credential_source: "managed", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    detail: "fixture", duration_ms: 1, model: "review-model" });
  upsertAgentDefinition({ agentId: "review-worker", name: "Review Worker", createdBy: "fixture", version: { role: "worker",
    model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "review-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["Write", "Read"], denied_tools: [], max_tool_rounds: 2 },
    workspace_policy: { read: true, write: true, allowed_project_ids: [] } } });
  const session = createSession({ title: "Bound Worker review", agent_id: "review-worker", created_by: "reviewer",
    provider_connection_id: connection.connection_id, model: "review-model", defer_conversation_reply: true });
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker" };
  saveSession(session);
  const mock = fixtureDispatcher();
  const server = await startTestServer({ dispatcher: mock.dispatcher, security: { internalAuthSecret: signingSecret } });
  const turn = server.app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Write a note.",
    allowedToolNames: ["Write", "Read"], onDelta: () => {} });
  await waitUntil(() => mock.jobs.length === 1);
  const job = mock.jobs[0]!;
  await mock.emit(job, "tool_call", 1, { id: "write-effects", name: "Write" });
  await mock.emit(job, "tool_result", 2, { id: "write-effects", name: "Write", result: "Write failed", is_error: true, requires_review: true });
  await mock.complete(job, "The note still needs a reviewed continuation.");
  await turn;
  const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(checkpoint.status, "waiting_human");
  const url = `${server.baseUrl}/api/sessions/${session.session_id}/checkpoints/${checkpoint.checkpoint_id}`;
  const review = { job_id: job.job_id, checkpoint_version: checkpoint.version, tool_call_ids: ["write-effects"], decision: "continue" };
  return { server, mock, session, job, checkpoint, url, review };
}

test("real Worker review endpoint rejects unbound decisions and admits one read-only HTTP resume", async () => {
  const { server, mock, session, job, checkpoint, url, review } = await setup();
  try {
    assert.equal((await postJson(`${url}/resume`, { reviewed: true }, headers())).status, 409);
    assert.equal((await postJson(`${url}/review`, review, headers("viewer", "viewer"))).status, 403);
    assert.equal((await postJson(`${url}/review`, review, headers("service", "owner", "service"))).status, 403);
    assert.equal((await postJson(`${url}/review`, review, headers("outsider", "owner", "user", "other"))).status, 404);
    assert.equal((await postJson(`${url}/review`, { ...review, checkpoint_version: checkpoint.version - 1 }, headers())).status, 409);
    assert.equal((await postJson(`${url}/review`, { ...review, job_id: "unrelated-job" }, headers())).status, 409);
    assert.equal((await postJson(`${url}/review`, { ...review, tool_call_ids: [] }, headers())).body.code, "runtime_worker_review_incomplete");
    const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id, ownerId: "fixture", requestId: "busy" })!;
    assert.equal((await postJson(`${url}/review`, review, headers())).body.code, "conversation_turn_in_progress");
    releaseConversationTurnLease(lease);
    const accepted = await postJson(`${url}/review`, { ...review, reviewed_by: "spoofed" }, headers());
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.can_resume, true);
    const disposition = getSession(session.session_id)?.metadata?.runtime_worker_review_disposition;
    assert.ok(isPlainObject(disposition));
    assert.equal(disposition.reviewed_by, "reviewer");
    assert.equal((await postJson(`${url}/review`, review, headers())).body.idempotent_replay, true);
    assert.equal((await postJson(`${url}/review`, { ...review, decision: "stop" }, headers())).status, 409);
    assert.equal(listConversationEvents({ workspaceId: "default", sessionId: session.session_id })
      .filter((event) => event.type === "runtime_worker.effects_reviewed").length, 1);
    const receipt = getRuntimeJobRecord(job.run_id, job.job_id)!;
    saveRuntimeJobRecord({ ...receipt, status: "running" });
    assert.equal((await postJson(`${url}/resume`, {}, headers())).status, 409);
    saveRuntimeJobRecord(receipt);
    assert.equal((await postJson(`${url}/resume`, { request_id: "reviewed-continuation" }, headers())).status, 202);
    await waitUntil(() => mock.jobs.length === 2);
    const nextJob = mock.jobs[1]!;
    assert.ok(nextJob.harness.allowed_tools.every((name) => name === "Read"));
    assert.equal((nextJob.harness.allowed_tools as readonly string[]).includes("Write"), false);
    assert.equal((nextJob.envelope.input_payload.completed_tool_results as Array<{ reviewed: boolean }>)[0]?.reviewed, true);
    assert.equal(getSession(session.session_id)?.metadata?.runtime_worker_review_disposition, null);
    assert.equal((await postJson(`${url}/review`, review, headers())).status, 409);
    await mock.complete(nextJob, "The reviewed note is checked.");
    await waitUntil(() => !isConversationTurnLeaseActive(getConversationTurnLease("default", session.session_id)));
    assert.equal(mock.jobs.length, 2);
  } finally { await server.close(); }
});

test("Worker stop review uses the bound endpoint and never dispatches a continuation", async () => {
  const { server, mock, session, url, review } = await setup();
  try {
    const stopped = await postJson(`${url}/review`, { ...review, decision: "stop" }, headers());
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.checkpoint.status, "failed");
    assert.equal(stopped.body.can_resume, false);
    assert.equal(getSession(session.session_id)?.status, "failed");
    assert.equal((await postJson(`${url}/resume`, {}, headers())).status, 409);
    assert.equal(mock.jobs.length, 1);
  } finally { await server.close(); }
});
