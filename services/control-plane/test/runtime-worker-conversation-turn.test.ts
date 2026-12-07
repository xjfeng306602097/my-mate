import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RuntimeWorkerConversationTurnDispatcher, recordRuntimeWorkerReviewDisposition } from "../src/runtime-worker-conversation-turn.js";
import type { WorkerEvidence, WorkerEvent, RuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate, transitionTaskCheckpoint, updateTaskCheckpointRouteProfile } from "../src/task-checkpoint-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { AgentTaskFileCapabilityError } from "../src/agent-task-file-contract.js";
import { listWorkerEvidence, saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import { getRuntimeJobRecord, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { resetTestRoot } from "./helpers.js";
import { completionContractForReply, deepSeekConversationIntent } from "../src/conversation-provider.js";
import { createSessionAttachment, deleteSessionAttachment } from "../src/session-attachment-store.js";
import { projectConversationCapabilities, projectConversationCompletionContext } from "../src/conversation-capability-projection.js";
import { accountWorkerCheckpoint, projectWorkerUsage, workerUsageEvidence } from "../src/runtime-worker-conversation-accounting.js";
import { resetLongTaskBudgetClocksForTest } from "../src/long-task-budget-clock.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { taskContextPrompt, readAgentTaskContext } from "../src/agent-task-context.js";
import { frozenWorkerTaskContext, workerTaskContextReadSatisfied } from "../src/runtime-worker-task-context.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { updateBrowserRuntimeState } from "../src/browser-runtime-state.js";
import { readSessionLifecycleTrace } from "../src/lifecycle-trace-store.js";

const agentResultModuleUrl = pathToFileURL(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../runtime-worker/src/harness/agent-result.js",
)).href;
const claudeAdapterModuleUrl = pathToFileURL(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../runtime-worker/src/provider-adapters/claude-sdk.js",
)).href;

function setupSession(deepSeek = false) {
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
        ...(deepSeek ? { routing_mode: "pinned" as const } : {}),
      },
      ...(deepSeek ? {
        system_prompt: "Frozen DeepSeek instructions",
        runtime_policy: { runtime: "native" as const, executor: "deepseek-harness" as const, sandbox: "docker" as const, timeout_seconds: 30 },
        skill_policy: { dynamic_activation: false, locked_skills: [], denied_skills: [] },
      } : {}),
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: deepSeek ? 0 : 2 },
      workspace_policy: { read: !deepSeek, write: false, allowed_project_ids: [] },
    },
  });
  return createSession({
    title: "Runtime worker conversation",
    provider_connection_id: connection.connection_id,
    model: connection.default_model || "worker-conversation-model",
    created_by: "test",
    ...(deepSeek ? { agent_id: "worker-conversation-agent" } : {}),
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

function usageEvidence(job: RuntimeWorkerJob, sequence: number, input: number | null, output: number | null, receiptId = "result", scope = "job"): WorkerEvidence {
  return {
    ...evidence(job, "usage", "native usage", sequence, { usage_scope: scope, usage_receipt_id: receiptId }),
    source: { synthetic: false, provider: "glm", model: "worker-conversation-model", native_event_id: `native-usage-${sequence}` },
    usage: {
      availability: input !== null && output !== null ? "available" : "partial",
      input_tokens: input, output_tokens: output, total_tokens: input !== null && output !== null ? input + output : null,
      cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, duration_ms: null, turn_count: null,
      provider_reported_cost: null, estimated_cost: null,
    },
  };
}

async function completeWorker(mock: ReturnType<typeof mockDispatcher>, job: RuntimeWorkerJob, output: string): Promise<void> {
  await mock.emitEvidence(evidence(job, "model_text", output, 100, { text: output }));
  await mock.emitEvent({ ...eventBase(job, "worker.completed", 101), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent);
}

test("a second DeepSeek chat turn replays only earlier visible text from the same session", { timeout: 5_000 }, async () => {
  const session = setupSession(true);
  const other = createSession({ title: "Separate conversation", initial_message: "foreign-secret", created_by: "test" });
  createSessionMessage({ session_id: other.session_id, role: "user", kind: "text", content: { text: "foreign-secret" } });
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const firstInput = "Remember the phrase pennyroyal lighthouse.";
  const firstOutput = "I will remember it.";
  const secondInput = "What phrase did I tell you?";
  const first = dispatcher.dispatch({ sessionId: session.session_id, content: firstInput, onDelta: () => {} });
  while (!mock.jobs.length) await new Promise(resolve => setImmediate(resolve));
  await completeWorker(mock, mock.jobs[0]!, firstOutput);
  await first;
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "orchestrator_turn",
    content: { narrative_reply: "technical-projection" } });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
    content: { text: "hidden-recovery", recovery_attempt: true, publish_to_conversation: false } });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
    content: { text: "A visible note.", reasoning_content: "private-reasoning", reasoning_blocks: [{ signature: "private-signature" }] } });
  createSessionMessage({ session_id: session.session_id, role: "system", kind: "text", content: { text: "private-system-event" } });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", created_at: "2100-01-01T00:00:00.000Z",
    content: { text: "future-message" } });
  const second = dispatcher.dispatch({ sessionId: session.session_id, content: secondInput, onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise(resolve => setImmediate(resolve));
  const { envelope } = mock.jobs[1]!;
  assert.equal(mock.jobs[1]!.harness.agent_runtime, "deepseek-harness");
  assert.equal(envelope.timeout_seconds, 30);
  assert.equal(envelope.agent_binding_snapshot?.system_prompt, "Frozen DeepSeek instructions");
  assert.equal(envelope.intent.split(firstInput).length - 1, 1);
  assert.equal(envelope.intent.split(firstOutput).length - 1, 1);
  assert.ok(envelope.intent.indexOf(firstInput) < envelope.intent.indexOf(firstOutput));
  assert.ok(envelope.intent.includes("A visible note."));
  assert.equal(envelope.intent.split(secondInput).length - 1, 1);
  assert.ok(envelope.intent.endsWith(secondInput));
  assert.doesNotMatch(envelope.intent, /foreign-secret|technical-projection|hidden-recovery|private-|future-message/);
  await completeWorker(mock, mock.jobs[1]!, "Pennyroyal lighthouse.");
  await second;
});

test("DeepSeek chat rejects foreign source text and attachments, and can start a new text turn after removal", { timeout: 5_000 }, async () => {
  const session = setupSession(true);
  const other = createSession({ title: "Separate conversation", created_by: "test" });
  const foreign = createSessionMessage({ session_id: other.session_id, role: "user", kind: "text", content: { text: "Foreign text" } });
  assert.throws(() => deepSeekConversationIntent({
    session, connectionId: "worker-conversation-provider", model: "worker-conversation-model",
    sourceMessageId: foreign.message_id, content: "A new turn", systemPrompt: "",
  }), { code: "deepseek_harness_source_message_missing" });
  const attachment = createSessionAttachment({ sessionId: session.session_id, request: { storage_uri: "attachment://sample.png", mime_type: "image/png" } });
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  await assert.rejects(dispatcher.dispatch({ sessionId: session.session_id, content: "Read my attachment", onDelta: () => {} }),
    { code: "deepseek_harness_attachments_unsupported" });
  assert.equal(mock.jobs.length, 0);
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status, "failed");
  deleteSessionAttachment(session.session_id, attachment.attachment_id);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Say hello", onDelta: () => {} });
  while (!mock.jobs.length) await new Promise(resolve => setImmediate(resolve));
  await completeWorker(mock, mock.jobs[0]!, "Hello.");
  await turn;
});

test("native turns discover the restored task browser without exposing another task or stale heartbeat", async () => {
  const session = setupSession();
  const root = path.join(process.env.MY_MATE_DATA_DIR!, "native-browser-context");
  fs.mkdirSync(root, { recursive: true });
  assert.ok(session.workspace_id);
  registerWorkspaceBinding({ workspaceId: session.workspace_id, sessionId: session.session_id,
    desktopInstanceId: "native-browser-desktop", capabilityId: "native-browser-capability", rootPath: root, access: "snapshot-read", scope: "session" });
  updateBrowserRuntimeState("native-browser-desktop", "native-browser-runtime", [
    { owner_task_id: session.session_id, browser_session_id: "browser-restored-current", mode: "chrome", paused: false, url: "https://example.com/restored?token=secret" },
    { owner_task_id: "foreign-task", browser_session_id: "foreign-browser" },
  ]);
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Continue on my restored page", allowedToolNames: ["browser_snapshot"], onDelta: () => {} });
  while (!mock.jobs.length) await new Promise(resolve => setImmediate(resolve));
  const intent = mock.jobs[0]!.envelope.intent;
  assert.match(intent, /browser-restored-current/);
  assert.match(intent, /https:\/\/example.com\/restored/);
  assert.doesNotMatch(intent, /foreign-browser|token=secret/);
  await completeWorker(mock, mock.jobs[0]!, "Restored page identified.");
  await turn;
  updateBrowserRuntimeState("native-browser-desktop", "native-browser-runtime", [
    { owner_task_id: session.session_id, browser_session_id: "stale-browser" },
  ], Date.now() - 60_000);
  const next = dispatcher.dispatch({ sessionId: session.session_id, content: "Check browser again", allowedToolNames: ["browser_snapshot"], onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise(resolve => setImmediate(resolve));
  assert.match(mock.jobs[1]!.envelope.intent, /desktop_heartbeat_timeout/);
  assert.doesNotMatch(mock.jobs[1]!.envelope.intent, /stale-browser/);
  await completeWorker(mock, mock.jobs[1]!, "Browser state expired.");
  await next;
});

function setupFrozenTaskSession() {
  const session = setupSession();
  const binding = createAgentBindingSnapshot({ agentId: "worker-conversation-agent" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "worker-context", title: "Context", objective: "Read frozen inputs", orchestratorBinding: binding, createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: "Reader", objective: "Read frozen inputs", binding, idempotencyKey: "context-task" });
  task.assigned_agent_run_id = "worker-context-run";
  saveAgentTask(task, { recovery: true });
  const prompt = taskContextPrompt(dag, task, { requirements: "required context|".repeat(3000) }, { goal: "Verify requirements" });
  session.metadata = { ...session.metadata, subagent: true, agent_task_id: task.task_id, agent_dag_id: dag.dag_id, parent_agent_run_id: task.assigned_agent_run_id };
  saveSession(session);
  return { session, task, prompt };
}

test("Worker frozen context requires a granted, verified read live and in recovery", async () => {
  const { session, prompt } = setupFrozenTaskSession();
  const context = frozenWorkerTaskContext(session, ["agent_task_context_read"])!;
  assert.ok(prompt.length < 1600);
  assert.ok(String(context.serialized).length > 16_384);
  assert.throws(() => frozenWorkerTaskContext(session, []), (error: unknown) => (error as { code: string }).code === "agent_task_context_reader_unavailable");
  assert.throws(() => frozenWorkerTaskContext({ ...session, metadata: { ...session.metadata, parent_agent_run_id: "another-run" } }, ["agent_task_context_read"]), (error: unknown) => (error as { code: string }).code === "agent_task_context_scope_invalid");
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: prompt, allowedToolNames: ["agent_task_context_read"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  assert.ok(String(job.envelope.input_payload.conversation_content).length < 1600);
  assert.deepEqual(job.envelope.input_payload.task_context_snapshot, context);
  await completeWorker(mock, job, "All inputs were considered.");
  assert.equal((await turn).providerEvidence?.completion_contract?.status, "incomplete");
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status, "resumable");
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.auto_resume_eligible, false);

  const resumed = dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", allowedToolNames: ["agent_task_context_read"], onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const next = mock.jobs[1]!;
  const args = { context_ref: String(context.context_ref), offset: 0, max_chars: 16_000 };
  const page = { ok: true, ...readAgentTaskContext(session, args) };
  assert.equal(workerTaskContextReadSatisfied(context, [{ tool_name: "agent_task_context_read", input: args, result: { ...page, content: "fabricated" }, is_error: false }]), false);
  for (const text of ["null", "[]", "1", "invalid JSON"]) {
    assert.equal(workerTaskContextReadSatisfied(context, [{ tool_name: "agent_task_context_read", input: args, result: { content: [{ type: "text", text }] }, is_error: false }]), false);
  }
  await mock.emitEvidence(evidence(next, "tool_call", "context read", 1, { id: "context-read", name: "agent_task_context_read", input: args }));
  await mock.emitEvidence(evidence(next, "tool_result", "context page", 2, { id: "context-read", name: "agent_task_context_read", result: page }));
  await completeWorker(mock, next, "Verified the required frozen input page.");
  assert.equal((await resumed).providerEvidence?.completion_contract?.status, "satisfied");

  const recoveredSession = setupFrozenTaskSession().session;
  const recoveryMock = mockDispatcher();
  const recoveryDispatcher = new RuntimeWorkerConversationTurnDispatcher(recoveryMock as unknown as WorkerRuntimeDispatcher);
  const abort = new AbortController();
  const interrupted = recoveryDispatcher.dispatch({ sessionId: recoveredSession.session_id, content: "Read frozen inputs", allowedToolNames: ["agent_task_context_read"], signal: abort.signal, onDelta: () => {} });
  while (!recoveryMock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  const recoveryJob = recoveryMock.jobs[0]!;
  await recoveryMock.emitEvidence(evidence(recoveryJob, "model_text", "Unread completion", 1, { text: "Unread completion" }));
  abort.abort();
  await assert.rejects(interrupted);
  saveRuntimeJobRecord({ ...getRuntimeJobRecord(recoveryJob.run_id, recoveryJob.job_id)!, status: "completed", finished_at: new Date().toISOString() });
  const result = await recoveryDispatcher.dispatch({ sessionId: recoveredSession.session_id, content: "Continue", allowedToolNames: ["agent_task_context_read"], onDelta: () => {} });
  assert.equal(result.providerEvidence?.completion_contract?.status, "incomplete");
  assert.equal(recoveryMock.jobs.length, 1);
});

test("Worker native incomplete without the mandatory context read cannot auto-resume", async () => {
  const { session, prompt } = setupFrozenTaskSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: prompt, allowedToolNames: ["agent_task_context_read"], onDelta: () => {} });
  const rejection = assert.rejects(turn, (error: unknown) => {
    const failure = error as { partial_evidence: { completion_contract: { status: string; auto_resume_eligible: boolean } } };
    assert.equal(failure.partial_evidence.completion_contract.status, "incomplete");
    assert.equal(failure.partial_evidence.completion_contract.auto_resume_eligible, false);
    return true;
  });
  while (!mock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvent({ ...eventBase(job, "worker.failed", 1), kind: "worker.failed", report: { status: "failed", terminal_outcome: "incomplete", error: { code: "agent_terminal_incomplete", message: "Frozen context was not read." } } } as unknown as WorkerEvent);
  await rejection;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(checkpoint.status, "resumable");
  assert.equal(checkpoint.auto_resume_eligible, false);
});

test("Worker settles native failures with their code and partial authoritative evidence", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Fail explicitly", onDelta: () => {} });
  const rejection = assert.rejects(turn, (error: unknown) => {
    const failure = error as { code: string; partial_evidence: { completion_contract: { status: string }; usage: { input_tokens: number } } };
    assert.equal(failure.code, "native_auth_failed");
    assert.equal(failure.partial_evidence.completion_contract.status, "blocked");
    assert.equal(failure.partial_evidence.usage.input_tokens, 12);
    return true;
  });
  while (!mock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  const receipt = usageEvidence(job, 1, 12, 3);
  receipt.usage!.cache_read_tokens = 5;
  receipt.usage!.cache_write_tokens = 0;
  receipt.usage!.reasoning_tokens = 2;
  await mock.emitEvidence(receipt);
  await mock.emitEvent({ ...eventBase(job, "worker.failed", 2), kind: "worker.failed", report: { status: "failed", terminal_outcome: "failed", error: { code: "native_auth_failed", message: "Denied" } } } as unknown as WorkerEvent);
  await rejection;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(checkpoint.status, "failed");
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 15);
  assert.equal(checkpoint.long_task_runtime.cumulative_cache_read_tokens, 5);
  assert.equal(checkpoint.long_task_runtime.cumulative_cache_write_tokens, 0);
  assert.equal(checkpoint.long_task_runtime.cumulative_reasoning_tokens, 2);
  const spans = readSessionLifecycleTrace(session.workspace_id || "default", session.session_id).items;
  const workerSpan = spans.find(span => span.name === "invoke_agent runtime_worker")!;
  assert.equal(workerSpan.status, "error");
  assert.equal(workerSpan.attributes["error.type"], "native_auth_failed");
  assert.ok(workerSpan.events.some(event => event.name === "my_mate.worker.accepted" && event.attributes["my_mate.job_id"] === job.job_id));
});

test("Worker usage combines message receipts without double counting job snapshots or inventing unknown zero", () => {
  const job = { job_id: "usage-job" } as RuntimeWorkerJob;
  const projected = projectWorkerUsage([
    usageEvidence(job, 1, 10, null, "message-one", "message"),
    usageEvidence(job, 2, 10, 3, "message-one", "message"),
    usageEvidence(job, 3, 20, 5, "message-two", "message"),
    usageEvidence(job, 4, 30, 8),
    usageEvidence(job, 4, 30, 8),
  ]);
  assert.equal(projected.usage.input_tokens, 30);
  assert.equal(projected.usage.output_tokens, 8);
  assert.equal(projected.totalTokens, 38);
  assert.equal(projected.usage.input_token_accounting, "reported");
  const unknown = projectWorkerUsage([usageEvidence(job, 5, null, null)]);
  assert.equal(unknown.usage.input_tokens, null);
  assert.equal(unknown.usage.output_tokens, null);
  assert.equal(unknown.totalTokens, null);
  assert.equal(unknown.usage.input_token_accounting, "unavailable");
  const cached = usageEvidence(job, 8, 10, 3);
  cached.inline_payload = { usage_scope: "job", input_tokens_include_cache: false };
  cached.usage!.cache_read_tokens = 5;
  cached.usage!.cache_write_tokens = 2;
  assert.equal(projectWorkerUsage([cached]).usage.input_tokens, 17);
  assert.equal(projectWorkerUsage([cached]).totalTokens, 20);
});

test("Worker reported input does not disguise estimated output and the same job corrects it once", () => {
  const session = setupSession();
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Account output provenance" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const job = {
    run_id: "output-accounting-run",
    job_id: "output-accounting-job",
    envelope: { input_payload: { runtime_worker_accounting_baseline: structuredClone(checkpoint.long_task_runtime) } },
  } as unknown as RuntimeWorkerJob;
  const partial = usageEvidence(job, 1, 100, null);
  const text = evidence(job, "model_text", "output", 2, { text: "x".repeat(400) });
  const estimated = workerUsageEvidence(job, [partial, text]);
  assert.equal(estimated.input_token_accounting, "reported");
  assert.equal(estimated.output_tokens, 100);
  assert.equal(estimated.output_token_accounting, "estimated");
  checkpoint = accountWorkerCheckpoint(checkpoint, job, [partial, text], 0);
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 200);
  assert.equal(checkpoint.long_task_runtime.output_token_accounting, "estimated");
  assert.equal(getTaskCheckpointSessionAggregate(session.session_id)?.output_token_accounting, "estimated");
  const reported = usageEvidence(job, 3, 100, 7);
  const recoveredJob = structuredClone(job);
  checkpoint = accountWorkerCheckpoint(checkpoint, recoveredJob, [partial, text, reported], 0, true);
  checkpoint = accountWorkerCheckpoint(checkpoint, recoveredJob, [partial, text, reported, reported], 0, true);
  assert.equal(checkpoint.long_task_runtime.cumulative_input_tokens, 100);
  assert.equal(checkpoint.long_task_runtime.cumulative_output_tokens, 7);
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 107);
  assert.equal(checkpoint.long_task_runtime.input_token_accounting, "reported");
  assert.equal(checkpoint.long_task_runtime.output_token_accounting, "reported");
  assert.equal(getTaskCheckpointSessionAggregate(session.session_id)?.output_token_accounting, "reported");
  const zero = usageEvidence(job, 4, 100, 0);
  assert.equal(workerUsageEvidence(job, [zero, text]).output_tokens, 0);
  assert.equal(workerUsageEvidence(job, [zero, text]).output_token_accounting, "reported");
});

test("Worker partial output receipts retain their reported lower bound until the missing receipt arrives", () => {
  const job = { job_id: "partial-output-job", envelope: { input_payload: {} } } as unknown as RuntimeWorkerJob;
  const first = usageEvidence(job, 1, 10, 80, "message-one", "message");
  const second = usageEvidence(job, 2, 20, null, "message-two", "message");
  const partial = workerUsageEvidence(job, [first, second, first]);
  assert.equal(partial.input_token_accounting, "reported");
  assert.equal(partial.output_tokens, 80);
  assert.equal(partial.output_token_accounting, "mixed");
  const completed = usageEvidence(job, 3, 20, 5, "message-two", "message");
  const reported = workerUsageEvidence(job, [first, second, completed, completed]);
  assert.equal(reported.output_tokens, 85);
  assert.equal(reported.output_token_accounting, "reported");
  assert.equal(projectWorkerUsage([]).usage.output_token_accounting, "unavailable");
});

test("Worker cost coverage requires every message receipt unless a job bill covers them", () => {
  const job = { job_id: "cost-coverage-job" } as RuntimeWorkerJob;
  const first = usageEvidence(job, 1, 10, 3, "message-one", "message");
  first.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.10" };
  const second = usageEvidence(job, 2, 20, 5, "message-two", "message");
  const partial = projectWorkerUsage([first, second]);
  assert.deepEqual(partial.costs, { USD: "0.10" });
  assert.equal(partial.costStatus, "partial");
  assert.equal(partial.totalTokens, 38);
  second.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.20" };
  const complete = projectWorkerUsage([first, second, second]);
  assert.deepEqual(complete.costs, { USD: "0.30" });
  assert.equal(complete.costStatus, "complete");
  const bill = usageEvidence(job, 3, 30, 8);
  bill.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.25" };
  assert.deepEqual(projectWorkerUsage([first, second, bill, bill]).costs, { USD: "0.25" });
  assert.equal(projectWorkerUsage([first, second, bill]).costStatus, "complete");
  assert.equal(projectWorkerUsage([]).costStatus, "unavailable");
});

test("Worker checkpoint cost gaps survive later fully priced jobs and replay", () => {
  const session = setupSession();
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Account usage" } });
  let checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  for (const [index, expectedStatus] of ["unavailable", "partial", "partial"].entries()) {
    const job = {
      run_id: `cost-history-run-${index}`,
      job_id: `cost-history-job-${index}`,
      envelope: { input_payload: { runtime_worker_accounting_baseline: structuredClone(checkpoint.long_task_runtime) } },
    } as unknown as RuntimeWorkerJob;
    const receipt = usageEvidence(job, 1, 10, 3);
    if (index > 0) receipt.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.10" };
    checkpoint = accountWorkerCheckpoint(checkpoint, job, [receipt], 0, true);
    checkpoint = accountWorkerCheckpoint(checkpoint, job, [receipt, receipt], 0, true);
    assert.equal(checkpoint.long_task_runtime.cost_status, expectedStatus);
    assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, (index + 1) * 13);
  }
  assert.deepEqual(checkpoint.long_task_runtime.cumulative_costs, { USD: "0.20" });
});

test("Worker checkpoint does not mark a partially billed job complete", () => {
  const session = setupSession();
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Account partial bill" } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const job = {
    run_id: "partial-cost-run",
    job_id: "partial-cost-job",
    envelope: { input_payload: { runtime_worker_accounting_baseline: structuredClone(checkpoint.long_task_runtime) } },
  } as unknown as RuntimeWorkerJob;
  const first = usageEvidence(job, 1, 10, 3, "message-one", "message");
  first.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.10" };
  const second = usageEvidence(job, 2, 20, 5, "message-two", "message");
  const accounted = accountWorkerCheckpoint(checkpoint, job, [first, second], 0, true);
  assert.equal(accounted.long_task_runtime.cumulative_total_tokens, 38);
  assert.deepEqual(accounted.long_task_runtime.cumulative_costs, { USD: "0.10" });
  assert.equal(accounted.long_task_runtime.cost_status, "partial");
});

test("Worker turn-attempt and wall-time exhaustion block continuation without dispatch", async () => {
  const session = setupSession();
  session.metadata = { ...session.metadata, long_task_budget: { max_turn_attempts: 1 } };
  saveSession(session);
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Finish the required work", onDelta: () => {} });
  while (!mock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  await completeWorker(mock, mock.jobs[0]!, "I will continue working on this task.");
  await turn;
  assert.equal(getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.long_task_runtime.exhausted_reason, "turn_attempts");
  await assert.rejects(dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} }), (error: unknown) => (error as { code: string }).code === "long_task_budget_exhausted");
  assert.equal(mock.jobs.length, 1);

  const wallSession = setupSession();
  wallSession.metadata = { ...wallSession.metadata, long_task_budget: { max_wall_time_ms: 60_000 } };
  saveSession(wallSession);
  const wallMock = mockDispatcher();
  const wallDispatcher = new RuntimeWorkerConversationTurnDispatcher(wallMock as unknown as WorkerRuntimeDispatcher);
  const controller = new AbortController();
  const wallTurn = wallDispatcher.dispatch({ sessionId: wallSession.session_id, content: "Resume active work", signal: controller.signal, onDelta: () => {} });
  while (!wallMock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(wallTurn);
  const job = wallMock.jobs[0]!;
  const receipt = getRuntimeJobRecord(job.run_id, job.job_id)!;
  receipt.job.envelope.input_payload.runtime_worker_clock_started_at = new Date(Date.now() - 65_000).toISOString();
  saveRuntimeJobRecord(receipt);
  resetLongTaskBudgetClocksForTest();
  await assert.rejects(wallDispatcher.dispatch({ sessionId: wallSession.session_id, content: "Continue", automaticResume: true, onDelta: () => {} }), (error: unknown) => (error as { code: string }).code === "long_task_budget_exhausted");
  assert.equal(wallMock.jobs.length, 1);
  assert.equal(getLatestTaskCheckpoint(wallSession.session_id, wallSession.workspace_id)?.long_task_runtime.exhausted_reason, "wall_time");
});

test("Worker authoritative completion and accounting survive Continue and active-job restart", async () => {
  const session = setupSession();
  session.metadata = { ...session.metadata, long_task_budget: { max_wall_time_ms: 60_000, max_turn_attempts: 3, max_total_tokens: 16_384 } };
  saveSession(session);
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const request = "What is the stock price of AAPL today?";
  const completionContext = { ...projectConversationCompletionContext({ message: request, mode: "direct", requiresDag: false, callerAllowedToolNames: ["Read"] }), requires_web_evidence: true };
  const first = dispatcher.dispatch({ sessionId: session.session_id, content: request, completionContext, allowedToolNames: ["Read"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const firstJob = mock.jobs[0]!;
  await mock.emitEvidence(usageEvidence(firstJob, 1, 50, 7));
  await mock.emitEvidence(usageEvidence(firstJob, 1, 50, 7));
  await mock.emitEvidence(evidence(firstJob, "tool_call", "Read", 2, { id: "read-once", name: "Read" }));
  await mock.emitEvidence(evidence(firstJob, "tool_result", "Read finished", 3, { id: "read-once", name: "Read", result: "file", is_error: false }));
  await completeWorker(mock, firstJob, "The AAPL stock price today is 250 USD.");
  const firstResult = await first;
  const firstCheckpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(firstCheckpoint.status, "resumable");
  assert.equal(firstResult.providerEvidence?.completion_contract.status, "incomplete");
  assert.deepEqual(firstResult.providerEvidence?.completion_contract, firstCheckpoint.provider_state?.completion_contract);
  assert.deepEqual(firstResult.providerEvidence?.completion_contract, firstResult.assistantMessage.content.completion_contract);
  assert.equal(firstResult.toolRoundsUsed, 1);
  assert.equal(firstCheckpoint.long_task_runtime.cumulative_total_tokens, 57);
  assert.equal(firstCheckpoint.long_task_runtime.cumulative_tool_rounds, 1);
  const controller = new AbortController();
  const second = dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", allowedToolNames: ["Read"], signal: controller.signal, onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const secondJob = mock.jobs[1]!;
  assert.equal(secondJob.envelope.input_payload.accumulated_tool_rounds, 1);
  assert.equal((secondJob.envelope.input_payload.execution_budget as { remaining_total_tokens: number }).remaining_total_tokens, 16_384 - 57);
  await mock.emitEvidence(usageEvidence(secondJob, 1, 30, 4));
  await new Promise((resolve) => setTimeout(resolve, 25));
  const detached = assert.rejects(second, (error: unknown) => (error as { code: string }).code === "agent_dag_lease_lost");
  controller.abort(Object.assign(new Error("owner lost"), { code: "agent_dag_lease_lost" }));
  await detached;
  const interrupted = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(interrupted.long_task_runtime.cumulative_total_tokens, 91);
  assert.ok(interrupted.long_task_runtime.elapsed_ms >= 25);
  resetLongTaskBudgetClocksForTest();
  const observer = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const recovered = observer.dispatch({ sessionId: session.session_id, content: "Continue", automaticResume: true, allowedToolNames: ["Read"], onDelta: () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mock.jobs.length, 2);
  await completeWorker(mock, secondJob, "The AAPL stock price today is 250 USD.");
  const final = await recovered;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(final.providerEvidence?.usage.input_tokens, 30);
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 91);
  assert.equal(checkpoint.long_task_runtime.cumulative_tool_rounds, 1);
  assert.ok(checkpoint.long_task_runtime.elapsed_ms >= interrupted.long_task_runtime.elapsed_ms);
  assert.equal(checkpoint.source_user_message_id, firstCheckpoint.source_user_message_id);
});

test("Worker side-effect review is pinned, single use, and admits only read-only continuation", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Write a note", allowedToolNames: ["Write", "Read"], onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "tool_call", "Write", 1, { id: "write-reviewed", name: "Write" }));
  await mock.emitEvidence(evidence(job, "tool_result", "Write failed", 2, { id: "write-reviewed", name: "Write", result: "write failed", is_error: true, requires_review: true }));
  await completeWorker(mock, job, "The note still needs work.");
  const result = await turn;
  assert.equal(result.providerEvidence?.completion_contract.status, "blocked");
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  const review = { sessionId: session.session_id, checkpointId: checkpoint.checkpoint_id, checkpointVersion: checkpoint.version, jobId: job.job_id, toolCallIds: ["write-reviewed"], decision: "continue" as const, reviewedBy: "fixture-reviewer" };
  await assert.rejects(dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} }), (error: unknown) => (error as { code: string }).code === "runtime_worker_recovery_requires_review");
  assert.throws(() => recordRuntimeWorkerReviewDisposition({ ...review, checkpointVersion: checkpoint.version - 1 }), (error: unknown) => (error as { code: string }).code === "runtime_worker_review_stale");
  assert.throws(() => recordRuntimeWorkerReviewDisposition({ ...review, toolCallIds: [] }), (error: unknown) => (error as { code: string }).code === "runtime_worker_review_incomplete");
  recordRuntimeWorkerReviewDisposition(review);
  const resumed = dispatcher.dispatch({ sessionId: session.session_id, content: "Continue from reviewed effects", allowedToolNames: ["Write", "Read"], onDelta: () => {} });
  while (mock.jobs.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const nextJob = mock.jobs[1]!;
  assert.deepEqual(nextJob.harness.allowed_tools, ["Read"]);
  assert.equal((nextJob.envelope.input_payload.completed_tool_results as Array<{ reviewed: boolean }>)[0]?.reviewed, true);
  assert.equal(getSession(session.session_id)?.metadata?.runtime_worker_review_disposition, null);
  assert.throws(() => recordRuntimeWorkerReviewDisposition(review), (error: unknown) => (error as { code: string }).code === "runtime_worker_review_stale");
  await completeWorker(mock, nextJob, "The reviewed write remains unresolved.");
  await resumed;
  assert.equal(mock.jobs.length, 2);
});

test("Worker native token exhaustion cancels once and cannot dispatch again", async () => {
  const session = setupSession();
  session.metadata = { ...session.metadata, long_task_budget: { max_total_tokens: 16_384 } };
  saveSession(session);
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const turn = dispatcher.dispatch({ sessionId: session.session_id, content: "Analyze", onDelta: () => {} });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  const rejection = assert.rejects(turn, (error: unknown) => (error as { code: string }).code === "long_task_budget_exhausted");
  await mock.emitEvidence(usageEvidence(job, 1, 16_000, 400));
  await rejection;
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
  assert.equal(checkpoint.status, "failed");
  assert.equal(checkpoint.reason, "budget_limit");
  assert.equal(checkpoint.long_task_runtime.cumulative_total_tokens, 16_400);
  assert.equal(checkpoint.long_task_runtime.exhausted_reason, "total_tokens");
  assert.equal(mock.cancelled.length, 1);
  await assert.rejects(dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", automaticResume: true, onDelta: () => {} }), (error: unknown) => (error as { code: string }).code === "long_task_budget_exhausted");
  assert.equal(mock.jobs.length, 1);
});

test("Runtime Worker advertises inline dependency input without lazy reads or Desktop capability", () => {
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mockDispatcher() as unknown as WorkerRuntimeDispatcher);
  assert.equal(dispatcher.capabilities.dependency_result_inline, true);
  assert.equal(dispatcher.capabilities.dependency_result_reader, false);
  assert.equal(dispatcher.capabilities.desktop_capability, true);
});

test("Runtime Worker conversation streams evidence and resolves from handoff", async () => {
  const session = setupSession();
  const mock = mockDispatcher();
  const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
  const deltas: string[] = [];
  const reasoning: string[] = [];
  const tools: string[] = [];
  const toolDetails: Array<{ arguments?: unknown; result?: unknown }> = [];
  const turn = dispatcher.dispatch({
    sessionId: session.session_id,
    content: "Inspect the repository",
    onDelta: (value) => { deltas.push(value); },
    onReasoningDelta: (value) => { reasoning.push(value); },
    onToolProgress: (value) => { tools.push(`${value.status}:${value.tool_name}`); toolDetails.push(value); },
  });
  while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const job = mock.jobs[0]!;
  await mock.emitEvidence(evidence(job, "model_text", "partial", 1, { text: "partial" }));
  await mock.emitEvidence(evidence(job, "thinking", "reasoning", 2, { text: "reasoning" }));
  await mock.emitEvidence(evidence(job, "tool_call", "read_file", 3, { id: "tool-1", name: "read_file", input: { path: "README.md", authorization: "private" } }));
  await mock.emitEvidence(evidence(job, "tool_result", "read_file complete", 4, { id: "tool-1", name: "read_file", result: { text: "hello", api_key: "private" }, is_error: false }));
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
  assert.deepEqual(toolDetails[0]?.arguments, { path: "README.md", authorization: "[redacted]" });
  assert.deepEqual(toolDetails[1]?.result, { text: "hello", api_key: "[redacted]" });
  assert.equal(result.assistantMessage.content?.text, "Finished repository inspection");
  const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  assert.equal(dispatcher.capabilities.checkpoint, true);
  assert.equal(checkpoint?.status, "completed");
  assert.equal(checkpoint?.source_assistant_message_id, result.assistantMessage.message_id);
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.role === "user").length, 1);
});

test("Runtime Worker preserves explicit verified-fact requirements across live and durable recovery", async () => {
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
    const completionContext = { ...projectConversationCompletionContext({ message: request, mode: "direct", requiresDag: false }), requires_web_evidence: true };
    const turn = dispatcher.dispatch({ sessionId: session.session_id, content: request, completionContext, signal: controller.signal, onDelta: () => {} });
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

test("Runtime Worker ends ordinary source-limited turns with audited warnings live and after recovery", async () => {
  for (const recover of [false, true]) {
    for (const failedRead of [false, true]) {
      const session = setupSession();
      const mock = mockDispatcher();
      const dispatcher = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher);
      const controller = new AbortController();
      const request = "What is the stock price of AAPL today?";
      const output = "I could not retrieve a current source, so I cannot verify today's price.";
      const turn = dispatcher.dispatch({ sessionId: session.session_id, content: request, signal: controller.signal, onDelta: () => {} });
      while (mock.jobs.length === 0) await new Promise((resolve) => setImmediate(resolve));
      const job = mock.jobs[0]!;
      if (failedRead) {
        await mock.emitEvidence(evidence(job, "tool_call", "web_fetch", 1, { id: "source-read", name: "web_fetch" }));
        await mock.emitEvidence(evidence(job, "tool_result", "Source unavailable", 2, { id: "source-read", name: "web_fetch", result: { ok: false, code: "web_dns_failed" }, is_error: true }));
      }
      let result;
      if (recover) {
        controller.abort();
        await assert.rejects(turn, /Runtime Worker worker.cancelled/);
        saveWorkerEvidence(evidence(job, "model_text", output, 3, { text: output }));
        const receipt = getRuntimeJobRecord(job.run_id, job.job_id)!;
        saveRuntimeJobRecord({ ...receipt, status: "completed", finished_at: new Date().toISOString() });
        result = await dispatcher.dispatch({ sessionId: session.session_id, content: "Continue", onDelta: () => {} });
      } else {
        await completeWorker(mock, job, output);
        result = await turn;
      }
      const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
      const contract = result.providerEvidence!.completion_contract;
      assert.equal(contract.status, "satisfied");
      assert.ok(contract.evidence_warnings?.length);
      assert.deepEqual(contract.failed_action_ids, failedRead ? ["source-read"] : []);
      assert.deepEqual(result.assistantMessage.content.completion_contract, contract);
      assert.deepEqual(checkpoint.provider_state?.completion_contract, contract);
      assert.equal(checkpoint.status, "completed");
      assert.equal(checkpoint.next_action, null);
      assert.equal(mock.jobs.length, 1);
    }
  }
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
    capabilityProjection: projectConversationCapabilities({ message: "Use web_fetch", mode: "direct", requiresDag: false }),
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

test("Runtime Worker live and recovery resolve only a durable same-target authorized write", async () => {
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
  const run = async (recover: boolean, target?: "same" | "other") => {
    const session = setupSession();
    const persisted = target ? [true, false].map(failed => completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: failed ? "write-first" : "write-retry", toolName: "workspace_apply_operations", arguments: { operations: [{ kind: "write", path: !failed && target === "other" ? "other.txt" : "note.txt", content: "done" }] }, riskLevel: "T1" }), result: failed ? { ok: false, code: "workspace_write_not_authorized" } : { ok: true }, errorCode: failed ? "workspace_write_not_authorized" : null })) : null;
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
        action_id: persisted ? persisted[isError ? 0 : 1]!.action_id : id,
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
  assert.equal(direct.status, "blocked", "missing target evidence cannot be replaced by a later success");
  for (const target of [undefined, "same", "other"] as const) {
    const live = await run(false, target);
    const recovery = await run(true, target);
    assert.ok(live && typeof live === "object" && "status" in live);
    assert.ok(recovery && typeof recovery === "object" && "status" in recovery);
    assert.equal(live.status, target === "same" ? "satisfied" : "blocked");
    assert.equal(recovery.status, live.status);
    if (!target) assert.deepEqual(live, direct);
  }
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
  assert.equal(checkpoint?.status, "waiting_human");
  assert.equal(checkpoint?.reason, "waiting_approval");
  assert.equal(checkpoint?.auto_resume_eligible, false);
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

test("Runtime Worker reuses the persisted reply across live terminal replay and completion recovery", async () => {
  for (const recover of [false, true]) {
    const session = setupSession();
    const mock = mockDispatcher();
    const controller = new AbortController();
    let toolNotifications = 0;
    const onToolProgress = () => { toolNotifications += 1; };
    const turn = new RuntimeWorkerConversationTurnDispatcher(mock as unknown as WorkerRuntimeDispatcher).dispatch({
      sessionId: session.session_id,
      content: "Finish the worker task",
      allowedToolNames: ["Write"],
      signal: controller.signal,
      onDelta: () => {},
      onToolProgress,
    });
    while (!mock.jobs.length) await new Promise((resolve) => setImmediate(resolve));
    const job = mock.jobs[0]!;
    const receipt = usageEvidence(job, 1, 50, 7);
    receipt.usage!.cache_read_tokens = 5;
    receipt.usage!.cache_write_tokens = 0;
    receipt.usage!.provider_reported_cost = { currency: "USD", amount_decimal: "0.10" };
    await mock.emitEvidence(receipt);
    await mock.emitEvidence(receipt);
    await mock.emitEvidence(evidence(job, "tool_call", "Write", 2, { id: "write-once", name: "Write", input: { path: "fixture-output.txt" } }));
    await mock.emitEvidence(evidence(job, "tool_result", "Write finished", 3, { id: "write-once", name: "Write", result: { ok: true, path: "fixture-output.txt" }, is_error: false }));
    const output = "The task is complete.";
    await mock.emitEvidence(evidence(job, "model_text", output, 4, { text: output }));
    const reply = createSessionMessage({
      session_id: session.session_id,
      role: "orchestrator",
      kind: "text",
      content: { text: output, runtime_worker_job_id: job.job_id },
    });
    const unfinished = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
    assert.equal(unfinished.status, "in_progress");
    assert.equal(unfinished.source_assistant_message_id, null);
    const toolEvidence = listWorkerEvidence(job.run_id, job.node_run_id).filter((item) => item.kind === "tool_call" || item.kind === "tool_result");
    const terminal = { ...eventBase(job, "worker.completed", 5), kind: "worker.completed", report: { status: "completed", progress: { message: output } } } as WorkerEvent;
    let result;
    if (recover) {
      controller.abort();
      await assert.rejects(turn, /Runtime Worker worker.cancelled/);
      transitionTaskCheckpoint(getLatestTaskCheckpoint(session.session_id, session.workspace_id)!, {
        status: "in_progress", reason: "server_restart",
      });
      saveRuntimeJobRecord({ ...getRuntimeJobRecord(job.run_id, job.job_id)!, status: "completed", finished_at: new Date().toISOString() });
      const recoveryMock = mockDispatcher();
      result = await new RuntimeWorkerConversationTurnDispatcher(recoveryMock as unknown as WorkerRuntimeDispatcher).dispatch({
        sessionId: session.session_id, content: "Continue", automaticResume: true,
        allowedToolNames: ["Write"], onDelta: () => {}, onToolProgress,
      });
      assert.equal(recoveryMock.jobs.length, 0);
    } else {
      await mock.emitEvent(terminal);
      await mock.emitEvent(terminal);
      result = await turn;
    }
    const completed = getLatestTaskCheckpoint(session.session_id, session.workspace_id)!;
    const replies = listSessionMessages(session.session_id).filter((message) => message.role === "orchestrator" && message.content.runtime_worker_job_id === job.job_id);
    assert.equal(mock.jobs.length, 1);
    assert.equal(toolNotifications, 2);
    assert.deepEqual(listWorkerEvidence(job.run_id, job.node_run_id).filter((item) => item.kind === "tool_call" || item.kind === "tool_result"), toolEvidence);
    assert.deepEqual(replies.map((message) => message.message_id), [reply.message_id]);
    assert.equal(result.assistantMessage.message_id, reply.message_id);
    assert.deepEqual(result.assistantMessage.content, reply.content);
    assert.equal(completed.checkpoint_id, unfinished.checkpoint_id);
    assert.equal(completed.status, "completed");
    assert.equal(completed.source_assistant_message_id, reply.message_id);
    assert.equal(completed.long_task_runtime.cumulative_total_tokens, 57);
    assert.equal(completed.long_task_runtime.cumulative_cache_read_tokens, 5);
    assert.equal(completed.long_task_runtime.cumulative_tool_rounds, 1);
    assert.deepEqual(completed.long_task_runtime.cumulative_costs, { USD: "0.10" });
    assert.equal(completed.long_task_runtime.cost_status, "complete");
  }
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
