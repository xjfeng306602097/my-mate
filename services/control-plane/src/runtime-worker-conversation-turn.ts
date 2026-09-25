import { randomUUID } from "node:crypto";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import { createSessionMessage, listSessionMessages } from "./session-message-store.js";
import { getSession, saveSession } from "./session-store.js";
import { assertConversationTurnLeaseFence } from "./conversation-turn-lease-store.js";
import { resolveSessionAgentBinding } from "./agent-runtime-store.js";
import { snapshotProviderConnection } from "./provider-connection-store.js";
import type { WorkerEvidence, WorkerEvent, RuntimeWorkerJob } from "./runtime-protocol.js";
import { buildRuntimeWorkerJob } from "./runtime-protocol.js";
import { listWorkerEvidence } from "./runtime/worker-evidence-store.js";
import {
  createRuntimeJobRecord,
  getRuntimeJobRecord,
  saveRuntimeJobRecord,
  type RuntimeJobStatus,
} from "./runtime/runtime-job-store.js";
import type { DispatchEnvelope, TaskCheckpointRecord } from "./types.js";
import type { AgentTurnDispatcher } from "./agent-turn-dispatcher.js";
import type { WorkerRuntimeDispatcher } from "./worker-runtime-dispatcher.js";
import type { ConversationToolProgress } from "./conversation-tools.js";
import type { ConversationToolResult } from "./conversation-tools.js";
import { isCheckpointReusableReadOnlyTool } from "./conversation-tools.js";
import {
  projectConversationCompletionContext,
  type ConversationCompletionContext,
} from "./conversation-capability-projection.js";
import { completionContractForReply, completionContractToolResults, unresolvedCarriedDelegationFailureActionIds } from "./conversation-provider.js";
import {
  beginTaskCheckpoint,
  getLatestTaskCheckpoint,
  taskCheckpointContextSummary,
  taskCheckpointResumePrompt,
  transitionTaskCheckpoint,
  updateTaskCheckpointContinuation,
  updateTaskCheckpointRouteProfile,
} from "./task-checkpoint-store.js";
import { nowIso } from "./utils.js";

type LiveCallbacks = Pick<ConversationStreamTurnInput,
  "onStarted" | "onPhase" | "onDelta" | "onReasoningDelta" | "onToolProgress"
>;

function textPayload(evidence: WorkerEvidence): string {
  const payload = evidence.inline_payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const text = (payload as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  return evidence.kind === "model_text" || evidence.kind === "thinking" ? evidence.summary : "";
}

function toolPayload(evidence: WorkerEvidence, fallbackName?: string): { id: string; name: string } {
  const payload = evidence.inline_payload;
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
  return {
    id: typeof record.id === "string" ? record.id : evidence.trace?.tool_call_id || `worker-tool:${evidence.evidence_id}`,
    name: typeof record.name === "string" ? record.name : fallbackName || evidence.summary,
  };
}

function toToolProgress(
  evidence: WorkerEvidence,
  status: ConversationToolProgress["status"],
  tool = toolPayload(evidence),
): ConversationToolProgress {
  return {
    action_id: tool.id,
    tool_call_id: tool.id,
    tool_name: tool.name,
    risk_level: "T1",
    status,
    summary: evidence.summary,
  };
}

function outputFromHandoff(event: Extract<WorkerEvent, { kind: "worker.handoff" }>): string {
  const content = event.handoff.content;
  if (typeof content === "string") return content.trim();
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const record = content as Record<string, unknown>;
    // A handoff summary is deliberately bounded for routing. Conversation
    // history must retain the final answer instead of that abbreviated view.
    for (const key of ["output", "text", "narrative_reply", "summary"]) {
      if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
    }
  }
  return event.handoff.summary?.trim() || "Runtime Worker completed without a textual summary.";
}

interface CompletedToolResult {
  tool_call_id: string;
  tool_name: string;
  input: unknown;
  result: unknown;
  is_error: boolean;
  requires_review?: boolean;
}

interface RuntimeWorkerTurnMetadata {
  checkpoint_id: string;
  job_id: string;
  run_id: string;
  node_run_id: string;
  allowed_tools: string[];
}

interface RuntimeWorkerRecovery {
  completedToolResults: CompletedToolResult[];
  unresolvedToolCallIds: string[];
  existingJob: RuntimeWorkerJob | null;
  recoveredJob: RuntimeWorkerJob | null;
  completedOutput: string | null;
  terminalOutcomeIncomplete: boolean;
  redriveExistingJob: boolean;
  retryAttempt: number;
}

function workerCompletionContext(
  input: ConversationStreamTurnInput,
  userRequest: string,
  checkpoint: TaskCheckpointRecord,
): ConversationCompletionContext {
  const persistedProfile = checkpoint.route_profile;
  if (persistedProfile?.source_user_message_id === checkpoint.source_user_message_id) {
    return {
      schema_version: 1,
      source_user_request: userRequest,
      requires_web_evidence: persistedProfile.requires_web_evidence === true,
      capability_projection: structuredClone(persistedProfile.capability_projection),
    };
  }
  const projected = projectConversationCompletionContext({
    message: userRequest,
    mode: "direct",
    requiresDag: false,
    callerAllowedToolNames: input.allowedToolNames,
  });
  const supplied = input.completionContext;
  // The public entry supplies this context. Recompute when a legacy internal
  // caller supplies a different request or projection so missing context never
  // relaxes a completion requirement.
  if (
    supplied?.schema_version === 1 &&
    supplied.source_user_request === projected.source_user_request &&
    supplied.capability_projection.profile === projected.capability_projection.profile
  ) return structuredClone(supplied);
  return projected;
}

function workerRouteProfile(input: {
  checkpoint: TaskCheckpointRecord;
  context: ConversationCompletionContext;
}): import("./types.js").TaskCheckpointRouteProfile {
  return {
    schema_version: 1,
    source_user_message_id: input.checkpoint.source_user_message_id,
    // Worker completion consumes only the projection. This explicit direct
    // fallback preserves the existing route-profile schema for legacy Worker
    // callers that did not run the Direct intent interpreter.
    orchestration_decision: {
      schema_version: 1,
      decision_id: `runtime-worker:${input.checkpoint.checkpoint_id}`,
      mission_spec_id: null,
      mode: "direct",
      requires_dag: false,
      turn_execution_shape: "direct",
      reason: "Runtime Worker completion context.",
      selected_template_id: null,
      required_capabilities: [],
      risk_level: "low",
      approval_required: false,
      created_at: nowIso(),
    },
    capability_projection: structuredClone(input.context.capability_projection),
    requires_web_evidence: input.context.requires_web_evidence === true,
    discoverable_tool_names: null,
    route_preference_updated_at: null,
    dag_proposal_state_signature: "",
    created_at: nowIso(),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function workerTurnMetadata(value: unknown, checkpointId: string | undefined): RuntimeWorkerTurnMetadata | null {
  const record = asRecord(value);
  if (!record || record.checkpoint_id !== checkpointId ||
    typeof record.job_id !== "string" || typeof record.run_id !== "string" || typeof record.node_run_id !== "string") {
    return null;
  }
  return {
    checkpoint_id: record.checkpoint_id as string,
    job_id: record.job_id as string,
    run_id: record.run_id as string,
    node_run_id: record.node_run_id as string,
    allowed_tools: Array.isArray(record.allowed_tools)
      ? record.allowed_tools.filter((value): value is string => typeof value === "string" && value.length > 0)
      : [],
  };
}

function durableToolRecovery(metadata: RuntimeWorkerTurnMetadata): Pick<RuntimeWorkerRecovery, "completedToolResults" | "unresolvedToolCallIds"> {
  const calls = new Map<string, {
    tool_call_id: string;
    tool_name: string;
    input: unknown;
    result?: unknown;
    is_error?: boolean;
    requires_review?: boolean;
  }>();
  for (const evidence of listWorkerEvidence(metadata.run_id, metadata.node_run_id)) {
    if (evidence.job_id !== metadata.job_id || (evidence.kind !== "tool_call" && evidence.kind !== "tool_result")) continue;
    const payload = asRecord(evidence.inline_payload) || {};
    const toolCallId = typeof payload.id === "string"
      ? payload.id
      : typeof payload.tool_call_id === "string"
        ? payload.tool_call_id
        : evidence.trace?.tool_call_id || null;
    if (!toolCallId) continue;
    const current = calls.get(toolCallId) || {
      tool_call_id: toolCallId,
      tool_name: typeof payload.name === "string" ? payload.name : evidence.summary,
      input: payload.input ?? payload.arguments ?? null,
    };
    if (evidence.kind === "tool_call") {
      current.tool_name = typeof payload.name === "string" ? payload.name : current.tool_name;
      current.input = payload.input ?? payload.arguments ?? current.input;
    } else {
      current.result = payload.result ?? payload.output ?? evidence.inline_payload;
      current.is_error = payload.is_error === true;
      current.requires_review = payload.requires_review === true;
    }
    calls.set(toolCallId, current);
  }
  const values = [...calls.values()];
  return {
    completedToolResults: values
      .filter((call): call is typeof call & { result: unknown; is_error: boolean } => Object.hasOwn(call, "result"))
      .map((call) => ({
        tool_call_id: call.tool_call_id,
        tool_name: call.tool_name,
        input: call.input,
        result: call.result,
        is_error: call.is_error === true,
        ...(call.requires_review === true ? { requires_review: true } : {}),
      })),
    unresolvedToolCallIds: values.filter((call) => !Object.hasOwn(call, "result")).map((call) => call.tool_call_id).sort(),
  };
}

function recoveredWorkerOutput(metadata: RuntimeWorkerTurnMetadata): string | null {
  const evidence = listWorkerEvidence(metadata.run_id, metadata.node_run_id)
    .filter((item) => item.job_id === metadata.job_id);
  const handoff = evidence.filter((item) => item.kind === "handoff").at(-1);
  if (handoff) {
    const payload = asRecord(handoff.inline_payload);
    const content = payload?.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    const record = asRecord(content);
    for (const key of ["output", "text", "narrative_reply", "summary"]) {
      if (typeof record?.[key] === "string" && record[key].trim()) return record[key].trim();
    }
    if (handoff.summary.trim()) return handoff.summary.trim();
  }
  // Provider text can include explanations before tool calls. Use it only
  // when no terminal handoff supplies the explicit final answer.
  const output = evidence.filter((item) => item.kind === "model_text").map(textPayload).filter(Boolean).join("");
  return output.trim() || null;
}

function toolResultsForCompletion(tools: Iterable<CompletedToolResult>): ConversationToolResult[] {
  return [...tools].map((tool) => ({
    tool_call_id: tool.tool_call_id,
    tool_name: tool.tool_name,
    action_id: tool.tool_call_id,
    is_error: tool.is_error,
    // Provider adapters preserve their native result in `result`. Expose its
    // structured fields as Direct does, while retaining that unmodified value
    // for recovery and audit.
    content: {
      ...(asRecord(tool.result) || {}),
      ok: !tool.is_error,
      result: tool.result,
      ...(tool.requires_review ? { requires_review: true } : {}),
    },
  }));
}

function workerCompletionContract(input: {
  output: string;
  tools: Iterable<CompletedToolResult>;
  unresolvedToolCallIds: Iterable<string>;
  session: NonNullable<ReturnType<typeof getSession>>;
  userRequest: string;
  requiresWebEvidence?: boolean;
}): ReturnType<typeof completionContractForReply> {
  const tools = [...input.tools];
  const unresolvedToolCallIds = [...new Set(input.unresolvedToolCallIds)].sort();
  const toolResults = toolResultsForCompletion(tools);
  const priorDelegationFailures = unresolvedCarriedDelegationFailureActionIds(
    input.session,
    listSessionMessages(input.session.session_id),
    toolResults,
  );
  const base = completionContractForReply({
    text: input.output,
    userRequest: input.userRequest,
    requiresWebEvidence: input.requiresWebEvidence,
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: completionContractToolResults(input.session, toolResults, priorDelegationFailures),
    priorUnresolvedDelegationFailureActionIds: priorDelegationFailures,
    durableOrchestrationContext: input.session.metadata?.subagent === true &&
      typeof input.session.metadata?.agent_dag_id === "string",
  });
  if (unresolvedToolCallIds.length) {
    return {
      status: "blocked",
      reason: `Runtime Worker has ${unresolvedToolCallIds.length} tool call(s) without a durable result; review is required before the task can complete.`,
      successful_action_ids: base.successful_action_ids,
      failed_action_ids: [...new Set([...base.failed_action_ids, ...unresolvedToolCallIds])],
    };
  }
  const reviewActionIds = tools.filter((tool) => tool.requires_review).map((tool) => tool.tool_call_id);
  if (reviewActionIds.length) {
    return {
      status: "blocked",
      reason: "Runtime Worker tool effects require review before the task can complete.",
      successful_action_ids: base.successful_action_ids,
      failed_action_ids: [...new Set([...base.failed_action_ids, ...reviewActionIds])],
    };
  }
  return base;
}

function userRequestFromMessage(message: ReturnType<typeof createSessionMessage>): string {
  const content = asRecord(message.content);
  for (const key of ["text", "narrative_reply", "turn_summary", "summary"]) {
    const value = content?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function buildEnvelope(
  input: ConversationStreamTurnInput,
  content: string,
  allowedTools: string[],
  completedToolResults: CompletedToolResult[],
  attempt = 1,
): DispatchEnvelope {
  if (input.maxToolRounds !== undefined &&
    (!Number.isFinite(input.maxToolRounds) || input.maxToolRounds < 0 || !Number.isInteger(input.maxToolRounds))) {
    throw Object.assign(new Error("Runtime Worker maxToolRounds must be a non-negative integer."), {
      code: "runtime_worker_tool_budget_invalid",
    });
  }
  const session = getSession(input.sessionId);
  if (!session) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
  const binding = resolveSessionAgentBinding(session);
  const connection = snapshotProviderConnection(
    input.providerConnectionId || binding.provider_connection_id,
    input.model || binding.model,
  );
  if (!connection) {
    throw Object.assign(new Error("The Agent Provider Connection is unavailable or unverified."), {
      code: "agent_provider_unavailable",
    });
  }
  const runId = `conversation-worker:${session.session_id}:${randomUUID()}`;
  const nodeRunId = `conversation-turn:${randomUUID()}`;
  const configuredMaxAttempts = input.runtimeWorkerRetryPolicy?.maxAttempts ?? (Number(process.env.MY_MATE_RUNTIME_WORKER_RETRY_MAX_ATTEMPTS) || 2);
  const configuredBackoffSeconds = input.runtimeWorkerRetryPolicy?.backoffSeconds ?? (Number(process.env.MY_MATE_RUNTIME_WORKER_RETRY_BACKOFF_SECONDS) || 0);
  const maxAttempts = Math.min(10, Math.max(1, Math.floor(Number.isFinite(configuredMaxAttempts) ? configuredMaxAttempts : 2)));
  const backoffSeconds = Math.min(300, Math.max(0, Number.isFinite(configuredBackoffSeconds) ? configuredBackoffSeconds : 0));
  return {
    run_id: runId,
    node_run_id: nodeRunId,
    template_id: "conversation-turn",
    template_version: 1,
    workspace_id: session.workspace_id || "default",
    requested_by: session.created_by,
    intent: content,
    node_id: nodeRunId,
    node_name: "Agent conversation turn",
    node_type: "conversation_turn",
    agent_id: binding.agent_id,
    agent_version: binding.agent_version,
    agent_binding_snapshot: binding,
    runtime_agent_ref: binding.model,
    agent_runtime: connection.agent_runtime,
    harness_profile: null,
    provider_connection: connection,
    allowed_skills: [],
    allowed_tools: allowedTools,
    registry_provenance: {
      agent_id_requested: binding.agent_id,
      agent_id_resolved: binding.agent_id,
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: Math.max(1, Number(process.env.MY_MATE_AGENT_TURN_TIMEOUT_SECONDS) || 900),
    parallelism_budget: 1,
    retry_policy: { max_attempts: maxAttempts, backoff_seconds: backoffSeconds, attempt },
    input_payload: {
      node_config: {},
      conversation_session_id: session.session_id,
      conversation_content: content,
      accumulated_tool_rounds: input.accumulatedToolRounds || 0,
      max_tool_rounds: input.maxToolRounds ?? null,
      completed_tool_results: completedToolResults,
    },
    output_contract: {},
    trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: session.created_by },
  };
}

function checkpointSourceMessage(input: ConversationStreamTurnInput): {
  session: NonNullable<ReturnType<typeof getSession>>;
  checkpoint: TaskCheckpointRecord;
  content: string;
  allowedTools: string[];
  userMessage: ReturnType<typeof createSessionMessage>;
  completionContext: ConversationCompletionContext;
  recovery: RuntimeWorkerRecovery;
} {
  const session = getSession(input.sessionId);
  if (!session) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
  const latest = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
  const resumeFrom = latest?.status === "resumable" ||
    (input.automaticResume === true && latest?.status === "in_progress")
    ? latest
    : null;
  const recoverySource = resumeFrom ?? (latest?.status === "waiting_human" ? latest : null);
  const priorWorkerRecord = workerTurnMetadata(session.metadata?.runtime_worker_turn, recoverySource?.checkpoint_id);
  if (recoverySource && !priorWorkerRecord) {
    throw Object.assign(new Error("The interrupted Runtime Worker job cannot be mapped to its checkpoint; review its outcome before continuing."), {
      code: "runtime_worker_recovery_job_unknown",
    });
  }
  const durableRecovery = priorWorkerRecord
    ? durableToolRecovery(priorWorkerRecord)
    : { completedToolResults: [], unresolvedToolCallIds: [] };
  if (durableRecovery.unresolvedToolCallIds.length) {
    throw Object.assign(new Error("Runtime Worker recovery is blocked until unfinished tool side effects are reviewed."), {
      code: "runtime_worker_recovery_requires_review",
      unresolved_tool_call_ids: durableRecovery.unresolvedToolCallIds,
    });
  }
  const priorJobRecord = priorWorkerRecord
    ? getRuntimeJobRecord(priorWorkerRecord.run_id, priorWorkerRecord.job_id)
    : null;
  if (priorWorkerRecord && !priorJobRecord) {
    throw Object.assign(new Error("The previous Runtime Worker job cannot be verified; review its outcome before continuing."), {
      code: "runtime_worker_recovery_job_unknown",
      job_id: priorWorkerRecord.job_id,
    });
  }
  const priorJobIsActive = priorJobRecord && ["created", "dispatching", "accepted", "running", "waiting_human"].includes(priorJobRecord.status);
  const priorJobCompleted = priorJobRecord?.status === "completed";
  const completedOutput = priorJobCompleted ? recoveredWorkerOutput(priorWorkerRecord!) : null;
  const retryAttempt = priorJobRecord && ["rejected", "deferred"].includes(priorJobRecord.status)
    ? priorJobRecord.attempt + 1
    : 1;
  if (priorJobRecord && ["rejected", "deferred"].includes(priorJobRecord.status) && retryAttempt > priorJobRecord.job.envelope.retry_policy.max_attempts) {
    throw Object.assign(new Error("The Runtime Worker pre-execution retry budget was exhausted."), {
      code: "runtime_worker_dispatch_retry_exhausted",
      job_id: priorJobRecord.job_id,
    });
  }
  const completedUnsafeTools = durableRecovery.completedToolResults
    .filter((tool) => {
      return tool.requires_review || !isCheckpointReusableReadOnlyTool(tool.tool_name);
    })
    .map((tool) => tool.tool_name);
  if (priorWorkerRecord && !priorJobIsActive && !completedOutput && completedUnsafeTools.length) {
    if (resumeFrom) {
      transitionTaskCheckpoint(resumeFrom, {
        status: "waiting_human",
        reason: "waiting_approval",
        detail: "Completed Runtime Worker side effects require review before another job can run.",
        progressSummary: "Runtime Worker recovery requires side-effect review.",
        contextSummary: taskCheckpointContextSummary(session),
        nextAction: "Review completed side effects, then submit a newly authorized action instead of continuing this checkpoint.",
        errorCode: "runtime_worker_recovery_requires_review",
        errorMessage: `Completed tool effects require review: ${[...new Set(completedUnsafeTools)].join(", ")}.`,
      });
    }
    throw Object.assign(new Error("Runtime Worker recovery is blocked until completed tool side effects are reviewed."), {
      code: "runtime_worker_recovery_requires_review",
      completed_tool_names: [...new Set(completedUnsafeTools)],
    });
  }
  if (latest?.status === "waiting_human" && priorWorkerRecord) {
    throw Object.assign(new Error("Runtime Worker recovery is awaiting side-effect review."), {
      code: "runtime_worker_recovery_requires_review",
    });
  }
  const messages = listSessionMessages(session.session_id);
  const sourceMessage = resumeFrom
    ? messages.find((message) => message.message_id === resumeFrom.source_user_message_id) || null
    : null;
  const userMessage = sourceMessage || createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: input.content?.trim() || session.current_goal || "Continue the Agent conversation." },
  });
  // A durable Worker job and its recovered terminal output belong to this
  // exact checkpoint. Reopen it in place so receipt recovery cannot
  // manufacture a new checkpoint identity for an accepted provider request.
  let checkpoint = (priorJobIsActive || (priorJobCompleted && completedOutput)) && resumeFrom
    ? transitionTaskCheckpoint(resumeFrom, {
        status: "in_progress",
        reason: "server_restart",
        detail: priorJobIsActive
          ? "Reattached the active Runtime Worker job after Control Plane recovery."
          : "Recovered a completed Runtime Worker job before its checkpoint was finalized.",
      })
    : beginTaskCheckpoint({
        session,
        sourceUserMessageId: userMessage.message_id,
        resumeFrom,
        automaticResume: input.automaticResume === true,
      });
  if (checkpoint.status === "failed") {
    throw Object.assign(new Error("Task checkpoint resume budget was exhausted."), {
      code: "task_checkpoint_resume_limit",
    });
  }
  checkpoint = updateTaskCheckpointContinuation(checkpoint, {
    continuation_mode: resumeFrom ? "synthetic_replay" : "native",
    reused_action_ids: durableRecovery.completedToolResults.map((tool) => tool.tool_call_id),
    source_checkpoint_id: resumeFrom?.checkpoint_id || null,
    provider_message_format_version: resumeFrom ? 1 : null,
  });
  const completionContext = workerCompletionContext(input, userRequestFromMessage(userMessage), checkpoint);
  if (!checkpoint.route_profile) {
    checkpoint = updateTaskCheckpointRouteProfile(checkpoint, workerRouteProfile({ checkpoint, context: completionContext }));
  }
  const content = [
    input.content?.trim() || session.current_goal || "Continue the Agent conversation.",
    resumeFrom ? taskCheckpointResumePrompt(checkpoint) : null,
  ].filter((value): value is string => Boolean(value)).join("\n\n");
  const currentAllowedTools = [...new Set((input.allowedToolNames || []).filter((value) => typeof value === "string" && value.trim()))];
  const priorAllowedTools = priorWorkerRecord?.allowed_tools || null;
  const allowedTools = priorAllowedTools
    ? priorAllowedTools.filter((value) => currentAllowedTools.includes(value))
    : currentAllowedTools;
  return {
    session,
    checkpoint,
    content,
    allowedTools,
    userMessage,
    completionContext,
    recovery: {
      ...durableRecovery,
      existingJob: priorJobIsActive ? priorJobRecord!.job : null,
      recoveredJob: priorJobRecord?.job || null,
      completedOutput,
      terminalOutcomeIncomplete: priorJobCompleted && !completedOutput,
      redriveExistingJob: priorJobRecord?.status === "created",
      retryAttempt,
    },
  };
}

export class RuntimeWorkerConversationTurnDispatcher implements AgentTurnDispatcher {
  readonly kind = "runtime-worker-conversation-turn";
  readonly executionBoundary = "runtime-worker" as const;
  readonly contractVersion = 1 as const;
  readonly capabilities = Object.freeze({
    stream_delta: true,
    reasoning_delta: true,
    tool_progress: true,
    checkpoint: true,
    completion_contract: true,
    desktop_capability: false,
    // The Worker can consume a complete immutable bundle in turn input, but
    // has no authority to resolve an arbitrary Control Plane page reference.
    dependency_result_inline: true,
    dependency_result_reader: false,
  });

  constructor(private readonly dispatcher: WorkerRuntimeDispatcher) {}

  async dispatch(input: ConversationStreamTurnInput): Promise<ConversationStreamTurnResult> {
    const assertTurnLease = (): void => {
      if (input.turnLease && !assertConversationTurnLeaseFence(input.turnLease)) {
        throw Object.assign(new Error("Conversation turn lease was fenced by another owner."), {
          code: "conversation_turn_lease_fenced",
        });
      }
    };
    assertTurnLease();
    const prepared = checkpointSourceMessage(input);
    let checkpoint = prepared.checkpoint;
    if (prepared.recovery.completedOutput) {
      const recoveredJob = prepared.recovery.recoveredJob;
      if (!recoveredJob) throw new Error("Completed Runtime Worker recovery has no durable job identity.");
      prepared.session.metadata = {
        ...(prepared.session.metadata || {}),
        runtime_worker_turn: {
          checkpoint_id: checkpoint.checkpoint_id,
          job_id: recoveredJob.job_id,
          run_id: recoveredJob.run_id,
          node_run_id: recoveredJob.node_run_id,
          allowed_tools: prepared.allowedTools,
          unresolved_tool_call_ids: [],
        },
      };
      saveSession(prepared.session);
      try {
        if (getRuntimeJobRecord(recoveredJob.run_id, recoveredJob.job_id)?.status === "completed") {
          await input.onRuntimeWorkerAccepted?.({
            checkpointId: checkpoint.checkpoint_id,
            jobId: recoveredJob.job_id,
            runId: recoveredJob.run_id,
            nodeRunId: recoveredJob.node_run_id,
          });
        }
        await input.onStarted?.({
          userMessage: prepared.userMessage,
          providerConnectionId: null,
          model: null,
          checkpointId: checkpoint.checkpoint_id,
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        checkpoint = transitionTaskCheckpoint(checkpoint, {
          status: "resumable",
          reason: "provider_interrupted",
          detail: failure.message,
          progressSummary: "Runtime Worker completion recovery was interrupted before delivery.",
          contextSummary: taskCheckpointContextSummary(prepared.session),
          nextAction: "Resume the completed Runtime Worker turn from its durable checkpoint.",
          errorCode: "runtime_worker_recovery_delivery_interrupted",
          errorMessage: failure.message,
        });
        throw failure;
      }
      assertTurnLease();
      const completionContract = workerCompletionContract({
        output: prepared.recovery.completedOutput,
        tools: prepared.recovery.completedToolResults,
        unresolvedToolCallIds: prepared.recovery.unresolvedToolCallIds,
        session: prepared.session,
        userRequest: prepared.completionContext.source_user_request,
        requiresWebEvidence: prepared.completionContext.requires_web_evidence === true ||
          prepared.completionContext.capability_projection.profile === "web_lookup",
      });
      const assistantMessage = createSessionMessage({
        session_id: input.sessionId,
        role: "orchestrator",
        kind: "text",
        content: {
          text: prepared.recovery.completedOutput,
          runtime_worker_job_id: recoveredJob.job_id,
          completion_contract: completionContract,
        },
      });
      checkpoint = completionContract.status === "satisfied"
        ? transitionTaskCheckpoint(checkpoint, {
            status: "completed",
            reason: "turn_completed",
            detail: "Recovered the completed Runtime Worker conversation turn from durable evidence.",
            sourceAssistantMessageId: assistantMessage.message_id,
            progressSummary: prepared.recovery.completedOutput,
            contextSummary: taskCheckpointContextSummary(prepared.session),
            nextAction: null,
          })
        : transitionTaskCheckpoint(checkpoint, {
            status: "waiting_human",
            reason: "waiting_approval",
            detail: completionContract.reason,
            sourceAssistantMessageId: assistantMessage.message_id,
            progressSummary: prepared.recovery.completedOutput,
            contextSummary: taskCheckpointContextSummary(prepared.session),
            nextAction: "Review the Runtime Worker action evidence before continuing.",
            errorCode: "runtime_worker_completion_contract_incomplete",
            errorMessage: completionContract.reason,
          });
      return { session: prepared.session, assistantMessage };
    }
    if (prepared.recovery.terminalOutcomeIncomplete) {
      // A terminal Worker with no textual evidence cannot be completed or replayed safely.
      checkpoint = transitionTaskCheckpoint(checkpoint, {
        status: "waiting_human",
        reason: "waiting_approval",
        detail: "The previous Runtime Worker finished without recoverable conversation output.",
        progressSummary: "Runtime Worker outcome requires review.",
        contextSummary: taskCheckpointContextSummary(prepared.session),
        nextAction: "Review the completed Runtime Worker evidence before continuing.",
        errorCode: "runtime_worker_recovery_terminal_outcome_incomplete",
        errorMessage: "Completed Runtime Worker output was not available in durable evidence.",
      });
      throw Object.assign(new Error("Completed Runtime Worker output was not available in durable evidence."), {
        code: "runtime_worker_recovery_terminal_outcome_incomplete",
      });
    }
    let envelope: DispatchEnvelope;
    try {
      envelope = prepared.recovery.existingJob
        ? prepared.recovery.existingJob.envelope as DispatchEnvelope
        : buildEnvelope(input, prepared.content, prepared.allowedTools, prepared.recovery.completedToolResults, prepared.recovery.retryAttempt);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      checkpoint = transitionTaskCheckpoint(checkpoint, {
        status: "waiting_human",
        reason: "waiting_approval",
        detail: failure.message,
        progressSummary: "Runtime Worker turn could not be configured.",
        contextSummary: taskCheckpointContextSummary(prepared.session),
        nextAction: "Configure and verify the Agent Provider Connection before resuming this turn.",
        errorCode: typeof (failure as Error & { code?: unknown }).code === "string"
          ? (failure as Error & { code: string }).code
          : "runtime_worker_configuration_failed",
        errorMessage: failure.message,
      });
      throw failure;
    }
    let job = prepared.recovery.existingJob || buildRuntimeWorkerJob(envelope, { targetKind: "docker-worker" });
    if (!prepared.recovery.existingJob) {
      saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "created" }));
    }
    assertTurnLease();
    prepared.session.metadata = {
      ...(prepared.session.metadata || {}),
      runtime_worker_turn: {
        checkpoint_id: checkpoint.checkpoint_id,
        job_id: job.job_id,
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        allowed_tools: prepared.allowedTools,
        unresolved_tool_call_ids: [],
      },
    };
    saveSession(prepared.session);
    const notifyRuntimeWorkerAccepted = async (): Promise<void> => {
      await input.onRuntimeWorkerAccepted?.({
        checkpointId: checkpoint.checkpoint_id,
        jobId: job.job_id,
        runId: job.run_id,
        nodeRunId: job.node_run_id,
      });
    };
    const callbacks: LiveCallbacks = input;
    let handoff: Extract<WorkerEvent, { kind: "worker.handoff" }> | null = null;
    let settled = false;
    let resolveDone!: (value: ConversationStreamTurnResult) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<ConversationStreamTurnResult>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // The dispatch acknowledgement can arrive after the conversation has
    // already timed out. Keep this handled from creation so that race cannot
    // become an unhandled rejection while dispatchJob is still pending.
    void done.catch(() => {});
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let cancellationReason: string | null = null;
    let cancellationDelivered = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveRetryBackoff: (() => void) | null = null;
    let abortListener: (() => void) | null = null;
    let checkpointSettled = false;
    let sawWorkerOutput = false;
    const unresolvedToolCalls = new Set<string>();
    const completedToolResults = new Map<string, CompletedToolResult>(
      prepared.recovery.completedToolResults.map((tool) => [tool.tool_call_id, tool]),
    );
    const updateJobStatus = (status: RuntimeJobStatus, error: string | null = null, event?: WorkerEvent): void => {
      const record = getRuntimeJobRecord(job.run_id, job.job_id);
      if (!record) return;
      if (["completed", "failed", "cancelled"].includes(record.status) && !["completed", "failed", "cancelled"].includes(status)) return;
      record.status = status;
      record.last_error = error;
      record.last_event_id = event?.event_id || record.last_event_id;
      if (status === "accepted") record.accepted_at ||= event?.created_at || new Date().toISOString();
      if (["completed", "failed", "cancelled"].includes(status)) record.finished_at ||= event?.created_at || new Date().toISOString();
      saveRuntimeJobRecord(record);
    };
    const persistWorkerTurnState = (): void => {
      assertTurnLease();
      const session = getSession(input.sessionId);
      if (!session) return;
      session.metadata = {
        ...(session.metadata || {}),
        runtime_worker_turn: {
          checkpoint_id: checkpoint.checkpoint_id,
          job_id: job.job_id,
          run_id: job.run_id,
          node_run_id: job.node_run_id,
          allowed_tools: prepared.allowedTools,
          unresolved_tool_call_ids: [...unresolvedToolCalls].sort(),
        },
      };
      saveSession(session);
    };
    const transitionInterruptedCheckpoint = (target: TaskCheckpointRecord, error: Error): TaskCheckpointRecord => {
      const code = typeof (error as Error & { code?: unknown }).code === "string"
        ? (error as Error & { code: string }).code
        : "runtime_worker_interrupted";
      const manuallyInterrupted = code === "runtime_worker_conversation_aborted";
      return transitionTaskCheckpoint(target, {
        status: "resumable",
        reason: manuallyInterrupted ? "manual_interrupt" : "provider_interrupted",
        detail: error.message,
        progressSummary: "Runtime Worker turn was interrupted before completion.",
        contextSummary: taskCheckpointContextSummary(getSession(input.sessionId) || prepared.session),
        nextAction: "Resume the interrupted Runtime Worker turn from its durable checkpoint.",
        errorCode: code,
        errorMessage: error.message,
      });
    };
    const checkpointFailure = (error: Error): void => {
      if (checkpointSettled || checkpoint.status !== "in_progress") return;
      assertTurnLease();
      checkpoint = transitionInterruptedCheckpoint(checkpoint, error);
      persistWorkerTurnState();
      checkpointSettled = true;
    };
    const checkpointCompleted = (assistantMessageId: string, output: string): void => {
      if (checkpointSettled || checkpoint.status !== "in_progress") return;
      assertTurnLease();
      checkpoint = transitionTaskCheckpoint(checkpoint, {
        status: "completed",
        reason: "turn_completed",
        detail: "The Runtime Worker conversation turn completed.",
        sourceAssistantMessageId: assistantMessageId,
        progressSummary: output,
        contextSummary: taskCheckpointContextSummary(getSession(input.sessionId) || prepared.session),
        nextAction: null,
      });
      persistWorkerTurnState();
      checkpointSettled = true;
    };
    const finish = (result: ConversationStreamTurnResult | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      resolveRetryBackoff?.();
      resolveRetryBackoff = null;
      if (error) {
        try {
          checkpointFailure(error);
        } catch (checkpointError) {
          rejectDone(checkpointError instanceof Error ? checkpointError : new Error(String(checkpointError)));
          return;
        }
        rejectDone(error);
      }
      else if (result) resolveDone(result);
      else rejectDone(new Error("Runtime Worker conversation turn completed without a result."));
    };
    const requestCancellation = (reason: string): void => {
      cancellationReason ||= reason;
      if (cancellationDelivered) return;
      // false means no active lease/control channel exists yet. dispatchJob's
      // late accepted result retries this request after the lease is available.
      try {
        cancellationDelivered = this.dispatcher.cancelJob(job.job_id, cancellationReason) === true;
      } catch {
        // A failed control transport does not keep the caller waiting after a
        // timeout or abort. A late accepted acknowledgement still retries it.
      }
    };
    const waitForRetryBackoff = async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        resolveRetryBackoff = resolve;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          resolveRetryBackoff = null;
          resolve();
        }, Math.min(300_000, Math.max(0, Number(envelope.retry_policy.backoff_seconds || 0) * 1000)));
      });
    };
    const cancelAndFinish = (reason: string, error: Error): void => {
      requestCancellation(reason);
      finish(null, error);
    };
    const ownerLossAbort = (reason: unknown): Error | null => {
      const code = typeof (reason as { code?: unknown } | null)?.code === "string"
        ? (reason as { code: string }).code
        : null;
      if (code !== "agent_dag_lease_lost" && code !== "agent_dag_authority_lost") return null;
      return Object.assign(new Error("Runtime Worker turn detached because its Agent DAG owner lost authority."), {
        code,
        recoverable: true,
      });
    };
    const onEvidence = async (evidence: WorkerEvidence): Promise<void> => {
      if (evidence.job_id !== job.job_id || settled) return;
      try {
        if (settled) return;
        if (evidence.kind === "model_text") {
          sawWorkerOutput ||= Boolean(textPayload(evidence));
          await callbacks.onDelta(textPayload(evidence));
        }
        else if (evidence.kind === "thinking") await callbacks.onReasoningDelta?.(textPayload(evidence));
        else if (evidence.kind === "tool_call") {
          const tool = toolPayload(evidence);
          unresolvedToolCalls.add(tool.id);
          const current = completedToolResults.get(tool.id);
          if (!current) completedToolResults.set(tool.id, {
            tool_call_id: tool.id,
            tool_name: tool.name,
            input: asRecord(evidence.inline_payload)?.input ?? asRecord(evidence.inline_payload)?.arguments ?? null,
            result: null,
            is_error: false,
          });
          persistWorkerTurnState();
          await callbacks.onToolProgress?.(toToolProgress(evidence, "running"));
        } else if (evidence.kind === "tool_result") {
          const payload = asRecord(evidence.inline_payload) || {};
          const resultId = toolPayload(evidence).id;
          const prior = completedToolResults.get(resultId);
          const tool = toolPayload(evidence, prior?.tool_name);
          completedToolResults.set(tool.id, {
            tool_call_id: tool.id,
            tool_name: tool.name || prior?.tool_name || evidence.summary,
            input: prior?.input ?? payload.input ?? payload.arguments ?? null,
            result: payload.result ?? payload.output ?? evidence.inline_payload,
            is_error: payload.is_error === true,
            ...(payload.requires_review === true ? { requires_review: true } : {}),
          });
          unresolvedToolCalls.delete(tool.id);
          persistWorkerTurnState();
          await callbacks.onToolProgress?.(toToolProgress(evidence, payload.is_error === true ? "failed" : "succeeded", tool));
        }
        else if (evidence.kind === "model_turn" && evidence.inline_payload && typeof evidence.inline_payload === "object" && (evidence.inline_payload as Record<string, unknown>).phase === "started") {
          await callbacks.onPhase?.({ phase: "responding", summary: "Runtime Worker started the Agent turn." });
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        finish(null, failure);
        // Re-throw so the Worker Hub can retry its durable evidence delivery.
        throw failure;
      }
    };
    const onEvent = async (event: WorkerEvent): Promise<void> => {
      if (event.job_id !== job.job_id || settled) return;
      if (event.kind === "worker.handoff") {
        handoff = event;
        sawWorkerOutput = true;
      } else if (event.kind === "worker.accepted") {
        updateJobStatus("accepted", null, event);
      } else if (event.kind === "worker.progress") {
        updateJobStatus("running", null, event);
      } else if (event.kind === "worker.waiting_human") {
        updateJobStatus("waiting_human", null, event);
      }
      if (event.kind === "worker.failed" || event.kind === "worker.cancelled") {
        updateJobStatus(event.kind === "worker.failed" ? "failed" : "cancelled", event.report.error?.message || null, event);
        finish(null, new Error(event.report.error?.message || `Runtime Worker ${event.kind}.`));
        return;
      }
      if (event.kind !== "worker.completed") return;
      updateJobStatus("completed", null, event);
      if (event.report.status !== "completed" || !sawWorkerOutput) {
        return finish(null, Object.assign(
          new Error("Runtime Worker completed without a verified conversation result."),
          { code: "runtime_worker_completion_contract_incomplete" },
        ));
      }
      const output = handoff ? outputFromHandoff(handoff) : event.report.progress.message;
      const session = getSession(input.sessionId);
      if (!session) return finish(null, new Error("Mission not found."));
      if (settled) return;
      assertTurnLease();
      const completionContract = workerCompletionContract({
        output,
        tools: completedToolResults.values(),
        unresolvedToolCallIds: unresolvedToolCalls,
        session,
        userRequest: prepared.completionContext.source_user_request,
        requiresWebEvidence: prepared.completionContext.requires_web_evidence === true ||
          prepared.completionContext.capability_projection.profile === "web_lookup",
      });
      const assistantMessage = createSessionMessage({
        session_id: input.sessionId,
        role: "orchestrator",
        kind: "text",
        content: {
          text: output,
          runtime_worker_job_id: job.job_id,
          completion_contract: completionContract,
        },
      });
      if (completionContract.status === "satisfied") {
        checkpointCompleted(assistantMessage.message_id, output);
      } else {
        checkpoint = transitionTaskCheckpoint(checkpoint, {
          status: "waiting_human",
          reason: "waiting_approval",
          detail: completionContract.reason,
          sourceAssistantMessageId: assistantMessage.message_id,
          progressSummary: output,
          contextSummary: taskCheckpointContextSummary(session),
          nextAction: "Review the Runtime Worker action evidence before continuing.",
          errorCode: "runtime_worker_completion_contract_incomplete",
          errorMessage: completionContract.reason,
        });
        persistWorkerTurnState();
        checkpointSettled = true;
      }
      finish({ session, assistantMessage });
    };
    if (input.signal?.aborted) {
      const detached = ownerLossAbort(input.signal.reason);
      if (detached) {
        finish(null, detached);
        return await done;
      }
      finish(null, Object.assign(new Error("Runtime Worker worker.cancelled."), { code: "runtime_worker_conversation_aborted" }));
      return await done;
    }
    const removeEvidence = this.dispatcher.addWorkerEvidenceListener(onEvidence);
    const removeEvent = this.dispatcher.addWorkerEventListener(onEvent);
    try {
      if (prepared.recovery.existingJob && getRuntimeJobRecord(job.run_id, job.job_id)?.status === "accepted") {
        await notifyRuntimeWorkerAccepted();
      }
      await callbacks.onStarted?.({
        userMessage: prepared.userMessage,
        providerConnectionId: envelope.provider_connection?.connection_id || null,
        model: envelope.provider_connection?.model || envelope.runtime_agent_ref || null,
        checkpointId: checkpoint.checkpoint_id,
      });
      const timeoutSeconds = Number(envelope.timeout_seconds) || 900;
      timeout = setTimeout(() => cancelAndFinish(
        "conversation_turn_timeout",
        Object.assign(new Error(`Runtime Worker conversation turn timed out after ${timeoutSeconds}s.`), { code: "runtime_worker_conversation_timeout" }),
      ), timeoutSeconds * 1000);
      if (input.signal) {
        abortListener = () => {
          const detached = ownerLossAbort(input.signal?.reason);
          if (detached) {
            finish(null, detached);
            return;
          }
          cancelAndFinish(
            "conversation_turn_aborted",
            Object.assign(new Error("Runtime Worker worker.cancelled."), { code: "runtime_worker_conversation_aborted" }),
          );
        };
        input.signal.addEventListener("abort", abortListener, { once: true });
        if (input.signal.aborted) abortListener();
      }
      if (!settled && (!prepared.recovery.existingJob || prepared.recovery.redriveExistingJob)) {
        const dispatchAttempt = async (): Promise<void> => {
          updateJobStatus("dispatching");
          const dispatch = await this.dispatcher.dispatchJob(job);
          updateJobStatus(dispatch.status === "accepted" ? "accepted" : dispatch.status === "rejected" ? "rejected" : "deferred");
          if (dispatch.status === "accepted") await notifyRuntimeWorkerAccepted();
          if (cancellationReason && dispatch.status === "accepted") requestCancellation(cancellationReason);
          if (settled) return;
          for (const event of dispatch.worker_events || []) await onEvent(event);
          if (settled || dispatch.status === "accepted") return;
          if ((dispatch.status === "rejected" || dispatch.status === "deferred") && job.attempt < envelope.retry_policy.max_attempts) {
            await waitForRetryBackoff();
            if (settled) return;
            envelope = {
              ...envelope,
              retry_policy: { ...envelope.retry_policy, attempt: job.attempt + 1 },
            };
            job = buildRuntimeWorkerJob(envelope, {
              targetKind: "docker-worker",
              dispatchSequence: job.dispatch_sequence + 1,
            });
            saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "created" }));
            persistWorkerTurnState();
            await dispatchAttempt();
            return;
          }
          finish(null, new Error(`Runtime Worker rejected conversation turn: ${dispatch.status}.`));
        };
        void dispatchAttempt().catch((error) => {
          if (!settled) finish(null, error instanceof Error ? error : new Error(String(error)));
        });
      }
      return await done;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      checkpointFailure(failure);
      throw failure;
    } finally {
      removeEvidence();
      removeEvent();
      if (timeout) clearTimeout(timeout);
      if (retryTimer) clearTimeout(retryTimer);
      if (input.signal && abortListener) input.signal.removeEventListener("abort", abortListener);
    }
  }
}
