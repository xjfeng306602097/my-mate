import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RuntimeWorkerConversationTurnDispatcher } from "../src/runtime-worker-conversation-turn.js";
import type { WorkerEvidence, WorkerEvent, RuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint, updateTaskCheckpointRouteProfile } from "../src/task-checkpoint-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { AgentTaskFileCapabilityError } from "../src/agent-task-file-contract.js";
import { saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import { getRuntimeJobRecord, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { resetTestRoot } from "./helpers.js";
import { completionContractForReply } from "../src/conversation-provider.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";

const agentResultModuleUrl = pathToFileURL(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../runtime-worker/src/harness/agent-result.js",
)).href;
const claudeAdapterModuleUrl = pathToFileURL(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../runtime-worker/src/provider-adapters/claude-sdk.js",
)).href;

function setupSession() {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "worker-conversation-provider",
    name: "Worker Conversation Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["worker-conversation-model"],
    default_model: "worker-conversation-model",
    api_key: "test-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: connection.default_model || "worker-conversation-model",
  });
  upsertAgentDefinition({
    agentId: "worker-conversation-agent",
    name: "Worker Conversation Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: connection.default_model,
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createSession({
    title: "Runtime worker conversation",
    provider_connection_id: connection.connection_id,
    model: connection.default_model || "worker-conversation-model",
    created_by: "test",
    initial_message: "Start the worker turn",
  });
}

function eventBase(job: RuntimeWorkerJob, kind: WorkerEvent["kind"], sequence: number) {
  return {
    event_id: `${job.job_id}:event:${sequence}`,
    idempotency_key: `${job.job_id}:event:${sequence}`,
    sequence,
    kind,
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    worker_id: "worker-1",
    created_at: new Date().toISOString(),
  };
}

function evidence(job: RuntimeWorkerJob, kind: WorkerEvidence["kind"], summary: string, sequence: number, inline_payload: unknown): WorkerEvidence {
  return {
    evidence_schema_version: 2,
    evidence_id: `${job.job_id}:evidence:${sequence}`,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    job_id: job.job_id,
    worker_id: "worker-1",
    kind,
    summary,
    inline_payload,
    storage_uri: null,
    redaction_status: "not_required",
    created_at: new Date().toISOString(),
  };
}

function mockDispatcher(options: {
  cancelResults?: boolean[];
  dispatchStatuses?: Array<"accepted" | "rejected" | "deferred">;
  dispatchError?: Error;
} = {}) {
  const evidenceListeners = new Set<(value: WorkerEvidence) => Promise<void> | void>();
  const eventListeners = new Set<(value: WorkerEvent) => Promise<void> | void>();
  const jobs: RuntimeWorkerJob[] = [];
  const cancelled: Array<{ jobId: string; reason: string }> = [];
  const dispatcher = {
    async dispatchJob(job: RuntimeWorkerJob) {
      jobs.push(job);
      if (options.dispatchError) throw options.dispatchError;
      return { status: options.dispatchStatuses?.shift() || "accepted", worker_events: [] };
    },
    addWorkerEvidenceListener(listener: (value: WorkerEvidence) => Promise<void> | void) {
      evidenceListeners.add(listener);
      return () => evidenceListeners.delete(listener);
    },
    addWorkerEventListener(listener: (value: WorkerEvent) => Promise<void> | void) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    cancelJob(jobId: string, reason: string) {
      cancelled.push({ jobId, reason });
      return options.cancelResults?.shift() ?? true;
    },
    async emitEvidence(value: WorkerEvidence) {
      saveWorkerEvidence(value);
      for (const listener of evidenceListeners) await listener(value);
    },
    async emitEvent(value: WorkerEvent) {
      for (const listener of eventListeners) await listener(value);
    },
    jobs,
    cancelled,
  };
  return dispatcher;
}

test("Runtime Worker advertises inline dependency input without lazy reads or Desktop capability", () => {
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mockDispatcher() as unknown as WorkerRuntimeDispatcher);
  assert.equal(dispatcher.capabilities.dependency_result_inline, true);
  assert.equal(dispatcher.capabilities.dependency_result_reader, false);
  assert.equal(dispatcher.capabilities.desktop_capability, false);
});

test("Runtime Worker conversation streams evidence and resolves from handoff", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const deltas: string[] = [];
  const reasoning: string[] = [];
  const tools: string[] = [];
  const turn = dispatcher.dispatch({
    sessionId: session.session_id,
    content: "Inspect the repository",
    onDelta: (value) => { deltas.push(value); },
    onReasoningDelta: (value) => { reasoning.push(value); },
    onToolProgress: (value) => { tools.push(`${value.status}:${value.tool_name}`); },
  });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "model_text", "partial", 1, { text: "partial" }));
  await mock.emitEvidence(evidence(job, "thinking", "reasoning", 2, { text: "reasoning" }));
  await mock.emitEvidence(evidence(job, "tool_call", "read_file", 3, { id: "tool-1", name: "read_file" }));
  await mock.emitEvidence(evidence(job, "tool_result", "read_file complete", 4, { id: "tool-1", name: "read_file", is_error: false }));
  await mock.emitEvent({
    ...eventBase(job, "worker.handoff", 5),
    kind: "worker.handoff",
    handoff: { node_id: job.node_id, port: "output", content: { summary: "Finished repository inspection" }, summary: "handoff summary", created_at: new Date().toISOString() },
  } as WorkerEvent);
  await mock.emitEvent({
    ...eventBase(job, "worker.completed", 6),
    kind: "worker.completed",
    report: { status: "completed", progress: { message: "done" } },
  } as WorkerEvent);
  const result = await turn;
  assert.equal(mock.jobs.length, 1);
  assert.equal(mock.jobs[0]?.provision.target_kind, "docker-worker");
  assert.deepEqual(deltas, ["partial"]);
  assert.deepEqual(reasoning, ["reasoning"]);
  assert.deepEqual(tools, ["running:read_file", "succeeded:read_file"]);
  assert.equal(result.assistantMessage.content?.text, "Finished repository inspection");
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  assert.equal(dispatcher.capabilities.checkpoint, true);
  assert.equal(checkpoint?.status, "completed");
  assert.equal(checkpoint?.source_assistant_message_id, result.assistantMessage.message_id);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "user").length, 1);
});

test("Runtime Worker fixes current-fact completion context across live and durable recovery", async () => {
  const request = "What is the stock price of AAPL today?";
  const output = "The AAPL stock price today is 250 USD.";
  const direct = completionContractForReply({
    text: output,
    userRequest: request,
    requiresWebEvidence: true,
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
  });
  const run = async (recover: boolean) => {
    const session = setupSession();
    const mock = mockDispatcher();
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const controller = new AbortController();
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: request, signal: controller.signal, onDelta: () => {} });
    while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    if (!recover) {
      await mock.emitEvidence(evidence(job, "model_text", output, 1, { text: output }));
      await mock.emitEvent({ ...eventBase(job, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent);
      return (await turn).assistantMessage.content.completion_contract;
    }
    controller.abort();
    await assert.rejects(turn, /Runtime Worker worker.cancelled/);
    saveWorkerEvidence(evidence(job, "model_text", output, 1, { text: output }));
    const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
    saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
    return (await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} })).assistantMessage.content.completion_contract;
  };
  const live = await run(false);
  const recovery = await run(true);
  assert.equal(direct.status, "incomplete");
  assert.deepEqual(live, direct);
  assert.deepEqual(recovery, direct);
});

test("Runtime Worker preserves carried capability blockers live and after recovery", async () => {
  for (const recover of [false, true]) {
    const session = setupSession();
    const mock = mockDispatcher();
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const controller = new AbortController();
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Delegate report.md creation", signal: controller.signal, onDelta: () => {} });
    while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    const error = new AgentTaskFileCapabilityError("Report", ["report.md"], ["workspace_write is disabled"]);
    const failed = completeConversationAction({
      action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "reader-assignment", toolName: "delegate_task", arguments: { idempotency_key: "write-report", agent_id: "reader" }, riskLevel: "T1" }),
      result: { ok: false, code: error.code, message: error.message, ...error.details }, errorCode: error.code,
    });
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
      completion_contract: { status: "incomplete", reason: "legacy delegation failure", successful_action_ids: [], failed_action_ids: [failed.action_id] },
    } });
    const output = "The assignment requires an authorized writer.";
    let result;
    if (recover) {
      controller.abort();
      await assert.rejects(turn, /Runtime Worker worker.cancelled/);
      saveWorkerEvidence(evidence(job, "model_text", output, 1, { text: output }));
      const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
      saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
      result = await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} });
    } else {
      await mock.emitEvidence(evidence(job, "model_text", output, 1, { text: output }));
      await mock.emitEvent({ ...eventBase(job, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent);
      result = await turn;
    }
    const contract = result.assistantMessage.content.completion_contract as ReturnType<typeof completionContractForReply>;
    assert.equal(contract.status, "blocked");
    assert.equal(contract.reason, error.message);
    assert.deepEqual(contract.failed_action_ids, [failed.action_id]);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");
    assert.equal(mock.jobs.length, 1, "the capability gap must not dispatch another Worker job");
  }
});

test("Runtime Worker recovery honors its pinned completion projection instead of recalculating the source route", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const request = "What is the stock price of AAPL today?";
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: request, signal: controller.signal, onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  controller.abort();
  await assert.rejects(turn, /Runtime Worker worker.cancelled/);
  const sourceUser = listSessionMessages(session.session_id).find((message) => message.role === "user")!;
  let checkpoint = beginTaskCheckpoint({ session: getSession(session.session_id)!, sourceUserMessageId: sourceUser.message_id });
  checkpoint = updateTaskCheckpointRouteProfile(checkpoint, {
    schema_version: 1,
    source_user_message_id: sourceUser.message_id,
    orchestration_decision: checkpoint.route_profile?.orchestration_decision || {
      schema_version: 1, decision_id: "test-pinned-web", mission_spec_id: null, mode: "direct", requires_dag: false,
      turn_execution_shape: "direct", reason: "test", selected_template_id: null, required_capabilities: [], risk_level: "low", approval_required: false, created_at: new Date().toISOString(),
    },
    capability_projection: projectConversationCapabilities({
      message: "Inspect the supplied report.",
      mode: "direct",
      requiresDag: false,
    }),
    discoverable_tool_names: null,
    route_preference_updated_at: null,
    dag_proposal_state_signature: "",
    created_at: new Date().toISOString(),
  });
  checkpoint = transitionTaskCheckpoint(checkpoint, {
    status: "resumable",
    reason: "provider_interrupted",
    detail: "Simulated process interruption after pinning completion context.",
  });
  const resumedSession = getSession(session.session_id)!;
  resumedSession.metadata = {
    ...resumedSession.metadata,
    runtime_worker_turn: { checkpoint_id: checkpoint.checkpoint_id, job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id, allowed_tools: [] },
  };
  saveSession(resumedSession);
  const output = "The AAPL stock price today is 250 USD.";
  saveWorkerEvidence(evidence(job, "model_text", output, 1, { text: output }));
  const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
  saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
  const recovered = await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} });
  assert.equal((recovered.assistantMessage.content.completion_contract as { status: string }).status, "satisfied");
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.route_profile?.capability_projection.profile, "general_direct");
});

test("Runtime Worker preserves zero tool budgets and rejects invalid budget values", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Answer without tools", maxToolRounds: 0, onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mock.jobs[0]?.envelope.input_payload.max_tool_rounds, 0);
  await mock.emitEvidence(evidence(mock.jobs[0]!, "model_text", "answer", 1, { text: "answer" }));
  await mock.emitEvent({ ...eventBase(mock.jobs[0]!, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: "answer" } } } as WorkerEvent);
  await turn;

  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "invalid", maxToolRounds: -1, onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_tool_budget_invalid",
  );
});

test("Runtime Worker does not complete failed or unpaired tool actions and preserves action IDs", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const failedTurn = dispatcher.dispatch({ sessionId: session.session_id, content: "Write the file", onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const failedJob = mock.jobs[0]!;
  await mock.emitEvidence(evidence(failedJob, "tool_call", "write_file", 1, { id: "write-failed", name: "write_file" }));
  await mock.emitEvidence(evidence(failedJob, "tool_result", "permission denied", 2, { id: "write-failed", name: "write_file", is_error: true, output: "permission denied" }));
  await mock.emitEvidence(evidence(failedJob, "model_text", "Could not write the file.", 3, { text: "Could not write the file." }));
  await mock.emitEvent({ ...eventBase(failedJob, "worker.completed", 4), kind: "worker.completed", report: { status: "completed", progress: { message: "Could not write the file." } } } as WorkerEvent);
  const failed = await failedTurn;
  assert.equal((failed.assistantMessage.content.completion_contract as { status: string }).status, "incomplete");
  assert.deepEqual((failed.assistantMessage.content.completion_contract as { failed_action_ids: string[] }).failed_action_ids, ["write-failed"]);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");

  const secondSession = setupSession();
  const secondMock = mockDispatcher();
  const secondDispatcher = new RuntimeWorkerConversationTurnDispatcher(secondMock as unknown as WorkerRuntimeDispatcher);
  const unpairedTurn = secondDispatcher.dispatch({ sessionId: secondSession.session_id, content: "Write the file", onDelta: () => {} });
  while (secondMock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const unpairedJob = secondMock.jobs[0]!;
  await secondMock.emitEvidence(evidence(unpairedJob, "tool_call", "write_file", 1, { id: "write-pending", name: "write_file" }));
  await secondMock.emitEvidence(evidence(unpairedJob, "model_text", "Done", 2, { text: "Done" }));
  await secondMock.emitEvent({ ...eventBase(unpairedJob, "worker.completed", 3), kind: "worker.completed", report: { status: "completed", progress: { message: "Done" } } } as WorkerEvent);
  const unpaired = await unpairedTurn;
  assert.equal((unpaired.assistantMessage.content.completion_contract as { status: string }).status, "blocked");
  assert.deepEqual((unpaired.assistantMessage.content.completion_contract as { failed_action_ids: string[] }).failed_action_ids, ["write-pending"]);
  assert.equal(getLatestTaskCheckpoint(secondSession.session_id)?.status, "waiting_human");
});

test("Runtime Worker allows a successful retry while retaining its actual action ID", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Write the file", onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "tool_call", "write_file", 1, { id: "write-retry", name: "write_file", input: { path: "note.txt" } }));
  await mock.emitEvidence(evidence(job, "tool_result", "temporary failure", 2, { id: "write-retry", name: "write_file", is_error: true, output: "temporary failure" }));
  await mock.emitEvidence(evidence(job, "tool_result", "written", 3, { id: "write-retry", name: "write_file", is_error: false, output: "written" }));
  await mock.emitEvidence(evidence(job, "model_text", "The file is written.", 4, { text: "The file is written." }));
  await mock.emitEvent({ ...eventBase(job, "worker.completed", 5), kind: "worker.completed", report: { status: "completed", progress: { message: "The file is written." } } } as WorkerEvent);
  const result = await turn;
  const contract = result.assistantMessage.content.completion_contract as { status: string; successful_action_ids: string[]; failed_action_ids: string[] };
  assert.equal(contract.status, "satisfied");
  assert.deepEqual(contract.successful_action_ids, ["write-retry"]);
  assert.deepEqual(contract.failed_action_ids, []);
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
});

test("Runtime Worker stores the full harness final answer instead of its routing summary", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Return the complete answer", onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = path.join(process.env.MY_MATE_DATA_DIR!, "worker-workspace");
  let turnSettled = false;
  try {
    const { buildAgentHarnessResult } = await import(agentResultModuleUrl) as {
      buildAgentHarnessResult: (input: { job: RuntimeWorkerJob; output: string; backend: string }) => {
        reports: Array<Extract<WorkerEvent, { kind: "worker.completed" }>["report"]>;
        handoffs?: Array<Extract<WorkerEvent, { kind: "worker.handoff" }>["handoff"]>;
      };
    };
    const fullOutput = `${"A".repeat(2_000)} FINAL ANSWER TAIL`;
    // The production target is Docker/Linux, whose IDs may contain colons.
    // Keep the real builder in this Windows fixture, but give its filesystem
    // paths portable IDs so a failing setup cannot leave this turn pending.
    const artifactJob = {
      ...job,
      run_id: job.run_id.replaceAll(":", "_"),
      node_run_id: job.node_run_id.replaceAll(":", "_"),
    };
    const harnessResult = buildAgentHarnessResult({ job: artifactJob, output: fullOutput, backend: "test-harness" });
    const handoff = harnessResult.handoffs?.[0];
    assert.ok(handoff);
    await mock.emitEvent({ ...eventBase(job, "worker.handoff", 1), kind: "worker.handoff", handoff: handoff! } as WorkerEvent);
    await mock.emitEvent({ ...eventBase(job, "worker.completed", 2), kind: "worker.completed", report: harnessResult.reports.at(-1)! } as WorkerEvent);
    const result = await turn;
    turnSettled = true;
    assert.equal(result.assistantMessage.content.text, fullOutput);
    assert.equal(listSessionMessages(session.session_id).at(-1)?.content.text, fullOutput);
  } finally {
    if (!turnSettled) {
      await mock.emitEvent({
        ...eventBase(job, "worker.failed", 99),
        kind: "worker.failed",
        report: { error: { code: "test_cleanup", message: "Test cleanup" } },
      } as WorkerEvent).catch(() => {});
      await turn.catch(() => {});
    }
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
  }
});

test("Runtime Worker normalizes native Claude tool results identically live and on recovery", async () => {
  const { ClaudeSdkProviderSession } = await import(claudeAdapterModuleUrl) as {
    ClaudeSdkProviderSession: new () => {
      ingest(value: unknown): Array<{ kind: WorkerEvidence["kind"]; summary: string; inline_payload: unknown; trace?: WorkerEvidence["trace"] }>;
    };
  };
  const output = "The available information is limited.";
  const direct = completionContractForReply({
    text: output,
    userRequest: "Use web_fetch",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [{
      tool_call_id: "fetch-1",
      action_id: "fetch-1",
      tool_name: "web_fetch",
      is_error: true,
      content: { ok: false, result: "404" },
    }],
  });
  const run = async (recover: boolean) => {
    const session = setupSession();
    const mock = mockDispatcher();
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const controller = new AbortController();
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Use web_fetch", signal: controller.signal, onDelta: () => {} });
    while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    const adapter = new ClaudeSdkProviderSession();
    const nativeEvents = [
      ...adapter.ingest({ type: "assistant", message: { content: [{ type: "tool_use", id: "fetch-1", name: "web_fetch", input: { url: "https://example.test" } }] } }),
      ...adapter.ingest({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "fetch-1", content: "404", is_error: true }] } }),
    ];
    const nativeResult = nativeEvents.find((item) => item.kind === "tool_result")!;
    assert.equal((nativeResult.inline_payload as Record<string, unknown>).name, undefined);
    for (const [index, item] of nativeEvents.entries()) {
      const workerEvidence = {
        ...evidence(job, item.kind, item.summary, index + 1, item.inline_payload),
        trace: item.trace,
      };
      await mock.emitEvidence(workerEvidence);
    }
    if (!recover) {
      await mock.emitEvent({
        ...eventBase(job, "worker.handoff", 10),
        kind: "worker.handoff",
        handoff: { node_id: job.node_id, port: "output", content: { output }, summary: output, created_at: new Date().toISOString() },
      } as WorkerEvent);
      await mock.emitEvent({ ...eventBase(job, "worker.completed", 11), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent);
      return (await turn).assistantMessage.content.completion_contract;
    }
    controller.abort();
    await assert.rejects(turn);
    saveWorkerEvidence(evidence(job, "handoff", output, 10, { content: { output } }));
    const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
    saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
    return (await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} })).assistantMessage.content.completion_contract;
  };
  const live = await run(false);
  const recovery = await run(true);
  assert.deepEqual(live, direct);
  assert.deepEqual(recovery, direct);
  assert.deepEqual(direct.failed_action_ids, ["fetch-1"]);
});

test("Runtime Worker resolves only a later authorized write with a new action ID", async () => {
  const output = "The file was written.";
  const direct = completionContractForReply({
    text: output,
    userRequest: "Write the file",
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [
      {
        tool_call_id: "write-first",
        action_id: "write-first",
        tool_name: "workspace_apply_operations",
        is_error: true,
        content: { ok: false, code: "workspace_write_not_authorized", message: "Authorize the write first." },
      },
      {
        tool_call_id: "write-retry",
        action_id: "write-retry",
        tool_name: "workspace_apply_operations",
        is_error: false,
        content: { ok: true, path: "note.txt" },
      },
    ],
  });
  const run = async (recover: boolean) => {
    const session = setupSession();
    const mock = mockDispatcher();
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const controller = new AbortController();
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Write the file", signal: controller.signal, onDelta: () => {} });
    while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    for (const [id, isError, result, sequence] of [
      ["write-first", true, { code: "workspace_write_not_authorized", message: "Authorize the write first." }, 1],
      ["write-retry", false, { ok: true, path: "note.txt" }, 3],
    ] as const) {
      await mock.emitEvidence(evidence(job, "tool_call", "workspace_apply_operations", sequence, {
        id,
        name: "workspace_apply_operations",
        input: { path: "note.txt" },
      }));
      await mock.emitEvidence(evidence(job, "tool_result", "workspace_apply_operations result", sequence + 1, {
        id,
        is_error: isError,
        result,
      }));
    }
    if (!recover) {
      await mock.emitEvent({
        ...eventBase(job, "worker.handoff", 10),
        kind: "worker.handoff",
        handoff: { node_id: job.node_id, port: "output", content: { output }, summary: output, created_at: new Date().toISOString() },
      } as WorkerEvent);
      await mock.emitEvent({ ...eventBase(job, "worker.completed", 11), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent);
      return (await turn).assistantMessage.content.completion_contract;
    }
    controller.abort();
    await assert.rejects(turn);
    saveWorkerEvidence(evidence(job, "handoff", output, 10, { content: { output } }));
    const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
    saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
    return (await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} })).assistantMessage.content.completion_contract;
  };
  const live = await run(false);
  const recovery = await run(true);
  assert.deepEqual(direct, {
    status: "satisfied",
    reason: "The Provider returned a terminal response and no unresolved execution boundary remains.",
    successful_action_ids: ["write-retry"],
    failed_action_ids: ["write-first"],
  });
  assert.deepEqual(live, direct);
  assert.deepEqual(recovery, direct);
});

test("Runtime Worker conversation removes its abort listener after completion", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Complete", signal: controller.signal, onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "model_text", "done", 1, { text: "done" }));
  await mock.emitEvent({ ...eventBase(job, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: "done" } } } as WorkerEvent);
  await turn;
  controller.abort();
  assert.deepEqual(mock.cancelled, []);
});

test("Runtime Worker conversation rejects terminal failures and cancels on abort", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const turn = dispatcher.dispatch({
    sessionId: session.session_id,
    content: "Cancel this turn",
    signal: controller.signal,
    allowedToolNames: ["workspace_write"],
    onDelta: () => {},
  });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "tool_call", "workspace_write", 1, { id: "tool-side-effect", name: "workspace_write" }));
  const turnRejection = assert.rejects(turn, /Runtime Worker worker.cancelled/);
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mock.cancelled.length, 1);
  assert.deepEqual(mock.cancelled[0], { jobId: job.job_id, reason: "conversation_turn_aborted" });
  await mock.emitEvent({
    ...eventBase(job, "worker.cancelled", 1),
    kind: "worker.cancelled",
    report: {},
  } as WorkerEvent);
  await turnRejection;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  assert.equal(checkpoint?.status, "resumable");
  assert.equal(checkpoint?.reason, "manual_interrupt");
  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Automatic replay", automaticResume: true, allowedToolNames: ["workspace_write"], onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_recovery_requires_review",
  );
  assert.equal(mock.jobs.length, 1);
  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Resume the assigned work", allowedToolNames: ["workspace_write", "new_tool"], onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_recovery_requires_review",
  );
  assert.equal(mock.jobs.length, 1);
});

test("Runtime Worker conversation resumes from durable completed tool history", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const interrupted = dispatcher.dispatch({ sessionId: session.session_id, content: "Inspect safely", allowedToolNames: ["workspace_read_text", "new_tool"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const firstJob = mock.jobs[0]!;
  await mock.emitEvidence(evidence(firstJob, "tool_call", "workspace_read_text", 1, { id: "tool-read", name: "workspace_read_text", input: { path: "README.md" } }));
  await mock.emitEvidence(evidence(firstJob, "tool_result", "workspace_read_text complete", 2, { id: "tool-read", name: "workspace_read_text", result: { text: "hello" }, is_error: false }));
  const rejection = assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  await mock.emitEvent({ ...eventBase(firstJob, "worker.cancelled", 3), kind: "worker.cancelled", report: {} } as WorkerEvent);
  await rejection;
  assert.equal(getRuntimeJobRecord(firstJob.run_id, firstJob.job_id)?.status, "cancelled");

  const resumed = dispatcher.dispatch({ sessionId: session.session_id, content: "Continue safely", allowedToolNames: ["workspace_read_text", "new_tool"], onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const resumedJob = mock.jobs[1]!;
  assert.match(String(resumedJob.envelope.input_payload.conversation_content), /TASK_CHECKPOINT_RESUME/);
  assert.deepEqual(resumedJob.envelope.allowed_tools, ["workspace_read_text", "new_tool"]);
  assert.deepEqual(resumedJob.envelope.input_payload.completed_tool_results, [{
    tool_call_id: "tool-read",
    tool_name: "workspace_read_text",
    input: { path: "README.md" },
    result: { text: "hello" },
    is_error: false,
  }]);
  await mock.emitEvidence(evidence(resumedJob, "model_text", "resumed", 4, { text: "resumed" }));
  await mock.emitEvent({ ...eventBase(resumedJob, "worker.completed", 5), kind: "worker.completed", report: { status: "completed", progress: { message: "resumed" } } } as WorkerEvent);
  await resumed;
});

test("Runtime Worker conversation requires review before replaying a completed native effect", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const interrupted = dispatcher.dispatch({ sessionId: session.session_id, content: "Apply native file change", allowedToolNames: ["workspace_read_text"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "tool_call", "Codex file change", 1, {
    id: "file-change-1", name: "workspace_read_text", input: { changes: [{ path: "src/app.ts" }] },
  }));
  await mock.emitEvidence(evidence(job, "tool_result", "Codex file change completed", 2, {
    id: "file-change-1", name: "workspace_read_text", output: { changes: [{ path: "src/app.ts" }] }, is_error: false, requires_review: true,
  }));
  const rejection = assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  await mock.emitEvent({ ...eventBase(job, "worker.cancelled", 3), kind: "worker.cancelled", report: {} } as WorkerEvent);
  await rejection;

  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", automaticResume: true, allowedToolNames: ["workspace_read_text"], onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_recovery_requires_review",
  );
  assert.equal(mock.jobs.length, 1);
});

test("Runtime Worker conversation requires review before replaying a completed side effect", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const interrupted = dispatcher.dispatch({ sessionId: session.session_id, content: "Write once", allowedToolNames: ["workspace_apply_operations"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "tool_call", "workspace_apply_operations", 1, { id: "tool-write", name: "workspace_apply_operations", input: { operations: [] } }));
  await mock.emitEvidence(evidence(job, "tool_result", "workspace_apply_operations complete", 2, { id: "tool-write", name: "workspace_apply_operations", result: { ok: true }, is_error: false }));
  const rejection = assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  await mock.emitEvent({ ...eventBase(job, "worker.cancelled", 3), kind: "worker.cancelled", report: {} } as WorkerEvent);
  await rejection;

  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", automaticResume: true, allowedToolNames: ["workspace_apply_operations"], onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_recovery_requires_review",
  );
  assert.equal(mock.jobs.length, 1);
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status, "waiting_human");
  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Continue manually", allowedToolNames: ["workspace_apply_operations"], onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_recovery_requires_review",
  );
  assert.equal(mock.jobs.length, 1);
});

test("Runtime Worker conversation reattaches an accepted job instead of issuing another dispatch", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher();
  const firstDispatcher = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const interrupted = firstDispatcher.dispatch({ sessionId: session.session_id, content: "Keep running", signal: controller.signal, onDelta: () => {} });
  while (firstMock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const originalJob = firstMock.jobs[0]!;
  controller.abort();
  await assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  assert.equal(getRuntimeJobRecord(originalJob.run_id, originalJob.job_id)?.status, "accepted");

  const observerMock = mockDispatcher();
  const observer = new RuntimeWorkerConversationTurnDispatcher(observerMock as unknown as WorkerRuntimeDispatcher);
  const resumed = observer.dispatch({ sessionId: session.session_id, content: "Recover the existing turn", onDelta: () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observerMock.jobs.length, 0);
  await observerMock.emitEvidence(evidence(originalJob, "model_text", "recovered", 1, { text: "recovered" }));
  await observerMock.emitEvent({
    ...eventBase(originalJob, "worker.handoff", 2),
    kind: "worker.handoff",
    handoff: { node_id: originalJob.node_id, port: "output", content: { summary: "recovered output" }, summary: "recovered output", created_at: new Date().toISOString() },
  } as WorkerEvent);
  await observerMock.emitEvent({ ...eventBase(originalJob, "worker.completed", 3), kind: "worker.completed", report: { status: "completed", progress: { message: "recovered output" } } } as WorkerEvent);
  const result = await resumed;
  assert.equal(result.assistantMessage.content?.text, "recovered output");
  assert.equal(getRuntimeJobRecord(originalJob.run_id, originalJob.job_id)?.status, "completed");
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status, "completed");
});

test("Runtime Worker acceptance publishes its durable checkpoint and job identities once", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const accepted: Array<{ checkpointId: string; jobId: string; runId: string; nodeRunId: string }> = [];
  const controller = new AbortController();
  const turn = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher).dispatch({
    sessionId: session.session_id,
    content: "Persist the dispatch receipt",
    signal: controller.signal,
    onRuntimeWorkerAccepted: (receipt) => { accepted.push(receipt); },
    onDelta: () => {},
  });
  while (!accepted.length) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)?.status, "accepted");
  assert.deepEqual(accepted, [{
    checkpointId: getLatestTaskCheckpoint(session.session_id, session.workspace_id)!.checkpoint_id,
    jobId: job.job_id,
    runId: job.run_id,
    nodeRunId: job.node_run_id,
  }]);
  controller.abort();
  await assert.rejects(turn, (error: unknown) => (error as { code?: string }).code === "runtime_worker_conversation_aborted");
});

test("Runtime Worker acceptance callback excludes rejected, deferred, and unknown dispatch outcomes", async () => {
  for (const outcome of ["rejected", "deferred"] as const) {
    const session = setupSession();
    const accepted: unknown[] = [];
    await assert.rejects(new RuntimeWorkerConversationTurnDispatcher(mockDispatcher({ dispatchStatuses: [outcome, outcome] }) as unknown as WorkerRuntimeDispatcher).dispatch({
      sessionId: session.session_id, content: `No receipt for ${outcome}`, onRuntimeWorkerAccepted: (receipt) => { accepted.push(receipt); }, onDelta: () => {},
    }));
    assert.deepEqual(accepted, []);
  }
  const session = setupSession();
  const accepted: unknown[] = [];
  await assert.rejects(new RuntimeWorkerConversationTurnDispatcher(mockDispatcher({ dispatchError: new Error("ACK unknown") }) as unknown as WorkerRuntimeDispatcher).dispatch({
    sessionId: session.session_id, content: "No receipt for unknown ACK", onRuntimeWorkerAccepted: (receipt) => { accepted.push(receipt); }, onDelta: () => {},
  }), /ACK unknown/);
  assert.deepEqual(accepted, []);
});

test("Runtime Worker accepted recovery republishes the existing receipt without dispatching again", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher();
  const first = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher);
  const firstController = new AbortController();
  const firstTurn = first.dispatch({ sessionId: session.session_id, content: "Recover receipt", signal: firstController.signal, onDelta: () => {} });
  while (!firstMock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  const job = firstMock.jobs[0]!;
  firstController.abort();
  await assert.rejects(firstTurn, /Runtime Worker worker.cancelled/);

  const recovered: Array<{ checkpointId: string; jobId: string; runId: string; nodeRunId: string }> = [];
  const secondMock = mockDispatcher();
  const controller = new AbortController();
  const resumed = new RuntimeWorkerConversationTurnDispatcher(secondMock as unknown as WorkerRuntimeDispatcher).dispatch({
    sessionId: session.session_id,
    content: "Recover receipt",
    signal: controller.signal,
    onRuntimeWorkerAccepted: (receipt) => { recovered.push(receipt); },
    onDelta: () => {},
  });
  while (!recovered.length) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondMock.jobs.length, 0);
  assert.deepEqual(recovered[0], {
    checkpointId: getLatestTaskCheckpoint(session.session_id, session.workspace_id)!.checkpoint_id,
    jobId: job.job_id,
    runId: job.run_id,
    nodeRunId: job.node_run_id,
  });
  controller.abort();
  await assert.rejects(resumed, (error: unknown) => (error as { code?: string }).code === "runtime_worker_conversation_aborted");
});

test("Runtime Worker conversation does not downgrade a terminal job after a late ACK", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  let accept!: () => void;
  mock.dispatchJob = async (job: RuntimeWorkerJob) => {
    mock.jobs.push(job);
    await new Promise<void>((resolve) => { accept = resolve; });
    return { status: "accepted", worker_events: [] };
  };
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Terminal before ACK", onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "model_text", "done", 1, { text: "done" }));
  await mock.emitEvent({ ...eventBase(job, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: "done" } } } as WorkerEvent);
  await turn;
  accept();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)?.status, "completed");
});

test("Runtime Worker conversation recovers a completed handoff without another Worker job", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher();
  const firstDispatcher = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const interrupted = firstDispatcher.dispatch({ sessionId: session.session_id, content: "Recover handoff", signal: controller.signal, onDelta: () => {} });
  while (firstMock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const originalJob = firstMock.jobs[0]!;
  await firstMock.emitEvidence(evidence(originalJob, "handoff", "handoff summary", 1, {
    port: "output",
    content: { summary: "durable handoff output" },
  }));
  controller.abort();
  await assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  const record = getRuntimeJobRecord(originalJob.run_id, originalJob.job_id)!;
  saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });

  const recoveryMock = mockDispatcher();
  const recovery = new RuntimeWorkerConversationTurnDispatcher(recoveryMock as unknown as WorkerRuntimeDispatcher);
  const result = await recovery.dispatch({ sessionId: session.session_id, content: "Recover handoff", onDelta: () => {} });
  assert.equal(recoveryMock.jobs.length, 0);
  assert.equal(result.assistantMessage.content?.text, "durable handoff output");
});

test("Runtime Worker completion recovery retains the in-progress receipt checkpoint", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher();
  const controller = new AbortController();
  const interrupted = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher).dispatch({
    sessionId: session.session_id,
    content: "Recover durable receipt",
    signal: controller.signal,
    onDelta: () => {},
  });
  while (firstMock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = firstMock.jobs[0]!;
  controller.abort();
  await assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  const originalCheckpointId = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!.checkpoint_id;
  transitionTaskCheckpoint(getLatestTaskCheckpoint(session.session_id, session.workspace_id)!, {
    status: "in_progress",
    reason: "server_restart",
    detail: "Simulate recovery before the durable completed job finalized its checkpoint.",
  });
  saveWorkerEvidence(evidence(job, "model_text", "durable output", 1, { text: "durable output" }));
  const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
  saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status, "in_progress");

  const accepted: Array<{ checkpointId: string; jobId: string; runId: string; nodeRunId: string }> = [];
  const recoveryMock = mockDispatcher();
  const result = await new RuntimeWorkerConversationTurnDispatcher(recoveryMock as unknown as WorkerRuntimeDispatcher).dispatch({
    sessionId: session.session_id,
    content: "Recover durable receipt",
    automaticResume: true,
    onRuntimeWorkerAccepted: (receipt) => { accepted.push(receipt); },
    onDelta: () => {},
  });
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(recoveryMock.jobs.length, 0);
  assert.equal(result.assistantMessage.content?.text, "durable output");
  assert.equal(checkpoint.checkpoint_id, originalCheckpointId);
  assert.equal(checkpoint.status, "completed");
  assert.deepEqual(accepted, [{
    checkpointId: originalCheckpointId,
    jobId: job.job_id,
    runId: job.run_id,
    nodeRunId: job.node_run_id,
  }]);
  assert.equal((getSession(session.session_id)?.metadata.runtime_worker_turn as { checkpoint_id?: unknown })?.checkpoint_id, originalCheckpointId);
});

test("Runtime Worker completion recovery preserves its durable job mapping when onStarted interrupts", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher();
  const firstDispatcher = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const interrupted = firstDispatcher.dispatch({ sessionId: session.session_id, content: "Recover callback", signal: controller.signal, onDelta: () => {} });
  while (firstMock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const originalJob = firstMock.jobs[0]!;
  await firstMock.emitEvidence(evidence(originalJob, "model_text", "durable result", 1, { text: "durable result" }));
  controller.abort();
  await assert.rejects(interrupted, /Runtime Worker worker.cancelled/);
  const record = getRuntimeJobRecord(originalJob.run_id, originalJob.job_id)!;
  saveRuntimeJobRecord({ ...record, status: "completed", finished_at: new Date().toISOString() });

  const failedRecovery = new RuntimeWorkerConversationTurnDispatcher(mockDispatcher() as unknown as WorkerRuntimeDispatcher);
  await assert.rejects(
    failedRecovery.dispatch({ sessionId: session.session_id, content: "Recover callback", onStarted: () => { throw new Error("delivery interrupted"); }, onDelta: () => {} }),
    /delivery interrupted/,
  );
  const resumable = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(resumable.status, "resumable");
  assert.equal((getSession(session.session_id)?.metadata.runtime_worker_turn as { checkpoint_id?: unknown })?.checkpoint_id, resumable.checkpoint_id);

  const recoveryMock = mockDispatcher();
  const recovery = new RuntimeWorkerConversationTurnDispatcher(recoveryMock as unknown as WorkerRuntimeDispatcher);
  const result = await recovery.dispatch({ sessionId: session.session_id, content: "Recover callback", onDelta: () => {} });
  assert.equal(recoveryMock.jobs.length, 0);
  assert.equal(result.assistantMessage.content?.text, "durable result");
});

test("Runtime Worker conversation retries only explicit pre-execution rejection", async () => {
  const session = setupSession();
  const mock = mockDispatcher({ dispatchStatuses: ["rejected", "accepted"] });
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Retry rejected dispatch", onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  const [rejectedJob, acceptedJob] = mock.jobs;
  assert.notEqual(rejectedJob?.job_id, acceptedJob?.job_id);
  assert.deepEqual(mock.jobs.map((job) => job.attempt), [1, 2]);
  assert.equal(getRuntimeJobRecord(rejectedJob!.run_id, rejectedJob!.job_id)?.status, "rejected");
  await mock.emitEvidence(evidence(acceptedJob!, "model_text", "retried", 1, { text: "retried" }));
  await mock.emitEvent({ ...eventBase(acceptedJob!, "worker.completed", 2), kind: "worker.completed", report: { status: "completed", progress: { message: "retried" } } } as WorkerEvent);
  await turn;
  assert.equal(getRuntimeJobRecord(acceptedJob!.run_id, acceptedJob!.job_id)?.status, "completed");
});

test("Runtime Worker conversation stops after the bounded pre-execution retry budget", async () => {
  const session = setupSession();
  const mock = mockDispatcher({ dispatchStatuses: ["deferred", "deferred"] });
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  await assert.rejects(dispatcher.dispatch({ sessionId: session.session_id, content: "Exhaust deferred dispatch", onDelta: () => {} }), /deferred/);
  assert.deepEqual(mock.jobs.map((job) => job.attempt), [1, 2]);
  assert.equal(getRuntimeJobRecord(mock.jobs[1]!.run_id, mock.jobs[1]!.job_id)?.status, "deferred");
});

test("Runtime Worker conversation does not retry when cancelled during rejection backoff", async () => {
  const session = setupSession();
  const mock = mockDispatcher({ dispatchStatuses: ["rejected"] });
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Abort retry backoff", signal: controller.signal, onDelta: () => {} });
  while (mock.jobs.length < 1) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(turn, (error: unknown) => (error as { code?: string }).code === "runtime_worker_conversation_aborted");
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(mock.jobs.length, 1);
});

test("Runtime Worker conversation does not replay an accepted dispatch", async () => {
  const session = setupSession();
  const mock = mockDispatcher({ dispatchStatuses: ["accepted"] });
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Do not replay accepted dispatch", signal: controller.signal, onDelta: () => {} });
  while (mock.jobs.length < 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(mock.jobs.length, 1);
  controller.abort();
  await assert.rejects(turn, (error: unknown) => (error as { code?: string }).code === "runtime_worker_conversation_aborted");
});

test("Runtime Worker conversation does not redispatch an unknown ACK outcome", async () => {
  const session = setupSession();
  const firstMock = mockDispatcher({ dispatchError: new Error("ACK transport disconnected") });
  const firstDispatcher = new RuntimeWorkerConversationTurnDispatcher(firstMock as unknown as WorkerRuntimeDispatcher);
  await assert.rejects(firstDispatcher.dispatch({ sessionId: session.session_id, content: "Unknown ACK", onDelta: () => {} }), /ACK transport disconnected/);
  const originalJob = firstMock.jobs[0]!;
  assert.equal(getRuntimeJobRecord(originalJob.run_id, originalJob.job_id)?.status, "dispatching");

  const observerMock = mockDispatcher();
  const observer = new RuntimeWorkerConversationTurnDispatcher(observerMock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const resumed = observer.dispatch({ sessionId: session.session_id, content: "Recover unknown ACK", signal: controller.signal, onDelta: () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observerMock.jobs.length, 0);
  controller.abort();
  await assert.rejects(resumed, (error: unknown) => (error as { code?: string }).code === "runtime_worker_conversation_aborted");
});

test("Runtime Worker conversation ignores stale events from another job", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const deltas: string[] = [];
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Run", onDelta: (value) => { deltas.push(value); } });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  const stale = { ...job, job_id: `${job.job_id}:stale` };
  await mock.emitEvidence(evidence(stale, "model_text", "stale", 1, { text: "stale" }));
  await mock.emitEvidence(evidence(job, "model_text", "live", 2, { text: "live" }));
  await mock.emitEvent({ ...eventBase(job, "worker.completed", 3), kind: "worker.completed", report: { status: "completed", progress: { message: "done" } } } as WorkerEvent);
  const result = await turn;
  assert.deepEqual(deltas, ["live"]);
  assert.equal(result.assistantMessage.content?.text, "done");
});

test("Runtime Worker conversation rejects when the configured turn timeout elapses", async () => {
  const previous = process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS;
  process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS = "1";
  try {
    const session = setupSession();
    const mock = mockDispatcher();
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const deltas: string[] = [];
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Wait", onDelta: (value) => { deltas.push(value); } });
    await assert.rejects(turn, (error: unknown) =>
      error instanceof Error && (error as Error & { code?: string }).code === "runtime_worker_conversation_timeout",
    );
    const job = mock.jobs[0]!;
    assert.deepEqual(mock.cancelled, [{ jobId: job.job_id, reason: "conversation_turn_timeout" }]);
    await mock.emitEvidence(evidence(job, "model_text", "late", 1, { text: "late" }));
    assert.deepEqual(deltas, []);
  } finally {
    if (previous === undefined) delete process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS;
    else process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS = previous;
  }
});

test("Runtime Worker conversation retries cancellation when a timed-out pending dispatch is accepted late", async () => {
  const previous = process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS;
  process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS = "1";
  try {
    const session = setupSession();
    const mock = mockDispatcher({ cancelResults: [false, true] });
    let accept!: () => void;
    mock.dispatchJob = async (job: RuntimeWorkerJob) => {
      mock.jobs.push(job);
      await new Promise<void>((resolve) => { accept = resolve; });
      return { status: "accepted", worker_events: [] };
    };
    const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Wait for a late acknowledgement", onDelta: () => {} });
    while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    await assert.rejects(turn, (error: unknown) =>
      error instanceof Error && (error as Error & { code?: string }).code === "runtime_worker_conversation_timeout",
    );
    accept();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(mock.cancelled, [
      { jobId: job.job_id, reason: "conversation_turn_timeout" },
      { jobId: job.job_id, reason: "conversation_turn_timeout" },
    ]);
  } finally {
    if (previous === undefined) delete process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS;
    else process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS = previous;
  }
});

test("Runtime Worker conversation does not dispatch an already aborted turn", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    dispatcher.dispatch({ sessionId: session.session_id, content: "Already cancelled", signal: controller.signal, onDelta: () => {} }),
    (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "runtime_worker_conversation_aborted",
  );
  assert.deepEqual(mock.jobs, []);
  assert.deepEqual(mock.cancelled, []);
});
