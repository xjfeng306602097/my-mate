import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import type { NodeProvisioner } from "../src/node-provisioner.js";
import { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import type { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import { createStubExecutionAdapter, postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import type { RuntimeWorkerJob, WorkerEvidence, WorkerEvent } from "../src/runtime-protocol.js";
import type { RuntimeDispatchResult } from "../src/runtime-dispatcher.js";
import { getConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import { createRuntimeJobRecord, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import type { DispatchEnvelope } from "../src/types.js";
import { setTaskExecutionRoutePreference } from "../src/task-execution-route.js";

function createWorkerDispatcher(): WorkerRuntimeDispatcher {
  const workerHub = {
    setEventHandler() {},
    setTerminalEventHandler() {},
    setStaleHandler() {},
    addEvidenceListener(_listener: (evidence: WorkerEvidence) => unknown) { return () => {}; },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() {
      throw new Error("not used during application startup");
    },
  };
  return new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
}

test("default AgentDag boundary starts with a WorkerRuntimeDispatcher", () => {
  resetTestRoot();
  assert.doesNotThrow(() => createApp({ dispatcher: createWorkerDispatcher() }));
});

test("Desktop startup reconciles historical DAG receipts without auto-running them", async () => {
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  try {
    resetTestRoot();
    const { session, binding } = configureBoundaryFixture();
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Historical desktop DAG", objective: "Inspect the interrupted dispatch.", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "desktop-historical-receipt" });
    const added = addAgentDagTask({ dag, name: "Historical work", objective: "Return the historical result.", binding, allowedTools: [], idempotencyKey: "desktop-historical-node" });
    const run = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { execution_generation: 1 } });
    const task = getAgentTask("default", added.task.task_id)!;
    task.status = "running";
    task.assigned_agent_run_id = run.agent_run_id;
    saveAgentTask(task);
    const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
    node.status = "running";
    node.metadata = { ...node.metadata, execution_generation: 1 };
    dag.status = "running";
    saveAgentDag(dag);

    const jobs: RuntimeWorkerJob[] = [];
    const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
    const recovery = await app.locals.recoverAgentDags();
    const recovered = getAgentDag("default", dag.dag_id)!;

    assert.equal(recovery.recovered, 1);
    assert.deepEqual(recovery.resumed, []);
    assert.equal(recovered.status, "waiting_human");
    assert.equal(recovered.nodes[0]?.status, "blocked");
    assert.equal(jobs.length, 0, "Desktop startup must not execute historical DAG work.");
    assert.ok(listAgentDagGates("default", dag.dag_id).some((gate) => gate.category === "dispatch_receipt" && gate.status === "pending"));
    assert.equal(getAgentDagRetryPlan("default", dag.dag_id).reason_code, "agent_dag_dispatch_receipt_pending");
  } finally {
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});

test("Desktop startup runs a DAG that the restart interrupted moments ago (docs/146 U-27)", async () => {
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  try {
    resetTestRoot();
    const { session, binding } = configureBoundaryFixture();
    // medxv4 after recovery: the DAG is ready again and its node is queued,
    // but no runner exists in the new process.
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Interrupted DAG", objective: "Finish the delegated work.", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "desktop-interrupted" });
    addAgentDagTask({ dag, name: "Delegated work", objective: "Return the result.", binding, allowedTools: [], idempotencyKey: "desktop-interrupted-node" });
    dag.status = "ready";
    saveAgentDag(dag);

    const jobs: RuntimeWorkerJob[] = [];
    const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
    await app.locals.recoverAgentDags();
    await app.locals.waitForAgentDagSupervisorIdle();
    assert.equal(jobs.length, 1, "the interrupted DAG must not wait for someone to press Run");
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  } finally {
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});

function configureBoundaryFixture() {
  const connection = upsertProviderConnection({
    connection_id: "worker-boundary-provider", name: "Worker boundary provider", agent_runtime: "glm",
    provider: "fixture", protocol: "openai-compatible", base_url: "https://provider.example",
    models: ["boundary-model"], default_model: "boundary-model", api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "boundary-model" });
  upsertAgentDefinition({ agentId: "boundary-worker", name: "Boundary worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "boundary-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "boundary-worker" });
  const session = createSession({ title: "Worker boundary", agent_id: binding.agent_id, provider_connection_id: connection.connection_id, model: "boundary-model", autonomy_mode: "autopilot" });
  return { session, binding };
}

function completingWorkerDispatcher(jobs: RuntimeWorkerJob[]) {
  const dispatcher = createWorkerDispatcher();
  dispatcher.dispatchJob = async (job) => {
    jobs.push(job);
    const sessionId = String(job.envelope.input_payload.conversation_session_id);
    assert.equal(getConversationTurnLease("default", sessionId)?.status, "active");
    const eventBase = { worker_id: "boundary-worker", job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id, created_at: new Date().toISOString() };
    return { status: "accepted", worker_events: [{
      ...eventBase, kind: "worker.handoff", event_id: `${job.job_id}:handoff`, idempotency_key: `${job.job_id}:handoff`, sequence: 1,
      handoff: { node_id: job.node_id, port: "output", content: { summary: "Worker completed the assigned analysis." }, created_at: new Date().toISOString() },
    } as WorkerEvent, {
      kind: "worker.completed", event_id: `${job.job_id}:complete`, idempotency_key: `${job.job_id}:complete`,
      ...eventBase, sequence: 2,
      report: { status: "completed", progress: { message: "Worker completed the assigned analysis." } },
    } as WorkerEvent] } as RuntimeDispatchResult;
  };
  return dispatcher;
}

function persistCreatedWorkerTurn(session: ReturnType<typeof createSession>, checkpointId: string): void {
  const runId = `conversation-worker:${session.session_id}:startup-recovery`;
  const nodeRunId = "conversation-turn:startup-recovery";
  const job = buildRuntimeWorkerJob({
    run_id: runId,
    node_run_id: nodeRunId,
    template_id: "conversation-turn",
    template_version: 1,
    workspace_id: session.workspace_id || "default",
    requested_by: session.created_by || "test",
    intent: "Continue the Worker analysis",
    node_id: nodeRunId,
    node_name: "Agent conversation turn",
    node_type: "conversation_turn",
    agent_id: "boundary-worker",
    runtime_agent_ref: "boundary-model",
    agent_runtime: "glm",
    harness_profile: null,
    provider_connection: null,
    allowed_skills: [],
    allowed_tools: [],
    registry_provenance: {
      agent_id_requested: "boundary-worker",
      agent_id_resolved: "boundary-worker",
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: 900,
    parallelism_budget: 1,
    retry_policy: { max_attempts: 2, attempt: 1 },
    input_payload: { node_config: {}, conversation_session_id: session.session_id },
    output_contract: {},
    trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: session.created_by || "test" },
  } satisfies DispatchEnvelope, { jobId: `job-${checkpointId}`, createdAt: "2026-09-15T00:00:00.000Z" });
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "created" }));
  session.metadata = {
    ...session.metadata,
    runtime_worker_turn: {
      checkpoint_id: checkpointId,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      allowed_tools: [],
      unresolved_tool_call_ids: [],
    },
  };
  saveSession(session);
}

test("Worker DAG executes through the application with the same fenced turn lease", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), agentDagExecutionBoundary: "runtime-worker" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Worker DAG", objective: "Analyze the assigned question", orchestratorBinding: binding, createdBy: "test", idempotencyKey: "boundary-dag" });
  addAgentDagTask({ dag, name: "Analyze", objective: "Analyze the assigned question", binding, allowedTools: [], idempotencyKey: "boundary-node" });
  dag.status = "ready";
  saveAgentDag(dag);
  await app.locals.runAgentDag("default", dag.dag_id);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(jobs.length, 1);
  const childId = String(jobs[0]!.envelope.input_payload.conversation_session_id);
  assert.equal(getSession(childId)?.metadata.execution_boundary, "runtime-worker");
  assert.equal(getLatestTaskCheckpoint(childId)?.status, "completed");
  assert.equal(getConversationTurnLease("default", childId)?.status, "released");
  assert.equal(
    listAgentRuns("default").find((run) => run.workflow_run_id === dag.dag_id && run.session_id === childId)?.metadata.dispatch_binding,
    undefined,
    "compatibility storage has no relational budget reservation, so it must not install the receipt callback",
  );
});

test("public Worker turn persists the same current-fact completion context used by recovery", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs) });
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "What is the stock price of AAPL today?",
    onDelta: () => {},
  });
  const contract = result.assistantMessage.content.completion_contract as { status: string };
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  assert.equal(jobs.length, 1);
  assert.equal(contract.status, "incomplete");
  assert.equal(checkpoint?.status, "waiting_human");
  assert.equal(checkpoint?.route_profile?.capability_projection.profile, "web_lookup");
});

test("HTTP messages enter the protected Worker coordinator", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const jobs: RuntimeWorkerJob[] = [];
  let directCalls = 0;
  const server = await startTestServer({
    dispatcher: completingWorkerDispatcher(jobs),
    conversation: { fetchImpl: async () => { directCalls += 1; throw new Error("HTTP Worker turn must not call Direct Provider"); } },
  });
  try {
    const response = await postJson(`${server.baseUrl}/api/sessions/${encodeURIComponent(session.session_id)}/messages`, {
      content: "Analyze this through the Runtime Worker.",
    });
    assert.equal(response.status, 201);
    assert.equal(jobs.length, 1);
    assert.equal(directCalls, 0);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(getConversationTurnLease("default", session.session_id)?.status, "released");
  } finally {
    await server.close();
  }
});

test("initial message keeps deferred semantics and appends the user request once", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const response = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Keep this initial request deferred.",
      defer_conversation_reply: true,
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.conversation_deferred, true);
    const sessionId = String(response.body.session.session_id);
    const messages = listSessionMessages(sessionId);
    assert.equal(messages.filter((message) => message.role === "user").length, 1);
    assert.equal(messages.filter((message) => message.role === "orchestrator").length, 0);
  } finally {
    await server.close();
  }
});

for (const changeRoute of [false, true]) {
test(`manual Direct continuation preserves the source completion context${changeRoute ? " after a route change" : ""}`, async () => {
  resetTestRoot();
  const { session } = configureBoundaryFixture();
  // Keep the first incomplete answer at a durable manual boundary. Autopilot
  // would recursively retry it before this test can exercise a user Continue.
  session.metadata = { ...session.metadata, autonomy_mode: "review_first" };
  saveSession(session);
  const request = "What is the stock price of AAPL today?";
  const output = "The AAPL stock price today is 250 USD.";
  const app = createApp({
    dispatcher: createWorkerDispatcher(),
    conversation: {
      fetchImpl: async () => new Response([
        `data: {"model":"boundary-model","choices":[{"delta":{"content":"${output}"},"finish_reason":"stop"}]}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  });

  const first = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: request,
    // Permit the Provider finalization response while keeping this regression
    // independent of an actual web-tool invocation.
    maxToolRounds: 1,
    onDelta: () => {},
  });
  assert.equal((first.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
  const firstCheckpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(firstCheckpoint?.status, "resumable");
  assert.equal(firstCheckpoint?.route_profile?.capability_projection.profile, "web_lookup");

  if (changeRoute) {
    const current = getSession(session.session_id)!;
    setTaskExecutionRoutePreference(current, { mode: "direct", source: "user" });
    saveSession(current);
  }
  const continued = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "Continue",
    maxToolRounds: 1,
    onDelta: () => {},
  });
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(continued.providerEvidence?.capability_projection?.profile, changeRoute ? "general_direct" : "web_lookup");
  assert.equal((continued.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
  assert.equal(checkpoint?.status, "resumable");
  assert.equal(checkpoint?.route_profile?.capability_projection.profile, changeRoute ? "general_direct" : "web_lookup");
  assert.equal(checkpoint?.route_profile?.requires_web_evidence, true);
  if (changeRoute) {
    const repeated = await app.locals.streamConversationTurn({
      sessionId: session.session_id, content: "Continue", maxToolRounds: 1, onDelta: () => {},
    });
    assert.equal((repeated.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.route_profile?.requires_web_evidence, true);
  }
});
}

test("startup routes a standalone Worker checkpoint to Worker and leaves DAG recovery to its supervisor", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the Worker analysis" } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  persistCreatedWorkerTurn(session, checkpoint.checkpoint_id);
  const child = createSession({ title: "DAG owned child", autonomy_mode: "autopilot" });
  child.metadata = { ...child.metadata, subagent: true, agent_dag_id: "owner-dag", execution_boundary: "runtime-worker" };
  saveSession(child);
  const childUser = createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Owned by DAG" } });
  const childCheckpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: childUser.message_id });
  const jobs: RuntimeWorkerJob[] = [];
  let directCalls = 0;
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), conversation: { fetchImpl: async () => { directCalls += 1; throw new Error("Worker recovery must not call Direct Provider"); } } });
  const recovery = await app.locals.recoverConversationCheckpoints();
  assert.equal(directCalls, 0);
  assert.equal(jobs.length, 1);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "user").length, 1);
  assert.equal(recovery.results.find((item: { checkpoint_id: string }) => item.checkpoint_id === childCheckpoint.checkpoint_id)?.status, "deferred");
});

test("startup fails closed when a standalone Worker checkpoint lacks a durable job mapping", async () => {
  resetTestRoot();
  const { session, binding } = configureBoundaryFixture();
  session.metadata = { ...session.metadata, execution_boundary: "runtime-worker", agent_binding_snapshot: binding };
  saveSession(session);
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the Worker analysis" } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const jobs: RuntimeWorkerJob[] = [];
  const app = createApp({ dispatcher: completingWorkerDispatcher(jobs), conversation: { fetchImpl: async () => { throw new Error("Worker recovery must not call Direct Provider"); } } });

  const recovery = await app.locals.recoverConversationCheckpoints();

  assert.equal(jobs.length, 0);
  const result = recovery.results.find((item: { checkpoint_id: string }) => item.checkpoint_id === checkpoint.checkpoint_id);
  assert.equal(result?.status, "failed");
  assert.match(result?.error || "", /cannot be mapped/i);
});

test("explicit worker boundary injects the worker turn adapter with durable DAG checkpoints", () => {
  resetTestRoot();
  assert.doesNotThrow(() => createApp({
    dispatcher: createWorkerDispatcher(),
    agentDagExecutionBoundary: "runtime-worker",
  }));
});
