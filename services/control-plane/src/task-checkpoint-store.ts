import { createHash, randomUUID } from "node:crypto";
import { humanInputContinuation } from "./human-input.js";
import path from "node:path";
import { TASK_CHECKPOINTS_DIR } from "./config.js";
import type { ConversationProviderEvidence } from "./conversation-provider.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import { pauseLongTaskRuntimeBudget } from "./long-task-budget-clock.js";
import { normalizePersistedCompletionContract } from "./conversation-completion-contract.js";
import type {
  AutopilotMode,
  LongTaskRuntimeState,
  SessionRecord,
  TaskCheckpointProviderState,
  TaskCheckpointContinuation,
  TaskCheckpointContinuationMode,
  TaskCheckpointContextSnapshot,
  TaskCheckpointReason,
  TaskCheckpointRecord,
  TaskCheckpointRouteProfile,
  TaskCheckpointStatus,
} from "./types.js";
import { nowIso } from "./utils.js";
import { getSession } from "./session-store.js";
import { listPrimaryTaskCheckpointsForRecovery, listPrimaryTaskCheckpoints, readPrimaryTaskCheckpoint, writePrimaryTaskCheckpoint } from "./relational/conversation/primary-store.js";
import {
  TASK_CHECKPOINT_LIFECYCLE,
  assertLifecycleTransition,
  parseLifecycleStatus,
} from "@my-mate/shared-types/domain-lifecycle";
import { assertSchemaValid, validateTaskCheckpoint } from "./validators.js";

const DEFAULT_MAX_RESUME_ATTEMPTS = 8;
const DEFAULT_LONG_TASK_MAX_WALL_TIME_MS = 2 * 60 * 60 * 1_000;
const DEFAULT_LONG_TASK_MAX_TURN_ATTEMPTS = 12;
const DEFAULT_LONG_TASK_MAX_TOTAL_TOKENS = 4_000_000;

function sessionDir(workspaceId: string, sessionId: string): string {
  return path.join(TASK_CHECKPOINTS_DIR, encodeURIComponent(workspaceId), encodeURIComponent(sessionId));
}

function checkpointPath(workspaceId: string, sessionId: string, checkpointId: string): string {
  return path.join(sessionDir(workspaceId, sessionId), `${encodeURIComponent(checkpointId)}.json`);
}

function sessionMode(session: SessionRecord): AutopilotMode {
  const mode = session.metadata?.autonomy_mode;
  return mode === "review_first" || mode === "autopilot" ? mode : "assisted";
}

function boundedText(value: string | null | undefined, maxLength = 2_000): string | null {
  const normalized = value?.trim() || "";
  if (!normalized) return null;
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength).trimEnd()}...` : normalized;
}

export function taskCheckpointContextSummary(session: SessionRecord): string | null {
  const rolling = typeof session.metadata?.conversation_context_summary === "string"
    ? session.metadata.conversation_context_summary.trim()
    : "";
  const snapshot = session.metadata?.conversation_loop_context_snapshot;
  const loop = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) &&
    typeof (snapshot as Record<string, unknown>).summary === "string"
    ? String((snapshot as Record<string, unknown>).summary).trim()
    : "";
  return boundedText([rolling, loop && loop !== rolling ? loop : null].filter(Boolean).join("\n\n"), 8_000);
}

function taskCheckpointContextSnapshot(session: SessionRecord): TaskCheckpointContextSnapshot {
  const summary = taskCheckpointContextSummary(session);
  const constraints = boundedText(
    typeof session.metadata?.constraints_summary === "string" ? session.metadata.constraints_summary : null,
    4_000,
  );
  return {
    schema_version: 1,
    summary,
    constraints,
    digest: createHash("sha256").update(JSON.stringify({ summary, constraints }), "utf8").digest("hex"),
  };
}

function normalizeContextSnapshot(record: TaskCheckpointRecord): TaskCheckpointContextSnapshot {
  const snapshot = record.context_snapshot;
  const summary = snapshot?.schema_version === 1 && (typeof snapshot.summary === "string" || snapshot.summary === null)
    ? snapshot.summary
    : record.context_summary;
  const constraints = snapshot?.schema_version === 1 && (typeof snapshot.constraints === "string" || snapshot.constraints === null)
    ? snapshot.constraints
    : null;
  const digest = createHash("sha256").update(JSON.stringify({ summary, constraints }), "utf8").digest("hex");
  if (snapshot?.schema_version === 1 && snapshot.digest !== digest) {
    throw new Error("TASK_CHECKPOINT_CONTEXT_SNAPSHOT_INVALID");
  }
  return { schema_version: 1, summary, constraints, digest };
}

function readStoredCheckpoint(workspaceId: string, sessionId: string, checkpointId: string): TaskCheckpointRecord | null {
  const primary = readPrimaryTaskCheckpoint(workspaceId, sessionId, checkpointId);
  if (primary !== undefined) return primary ? normalizeCheckpoint(primary) : null;
  const storage = getJsonStorageBackend();
  const file = checkpointPath(workspaceId, sessionId, checkpointId);
  if (!storage.exists(file)) return null;
  const record = normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(file));
  return record.workspace_id === workspaceId && record.session_id === sessionId ? record : null;
}

function saveCheckpoint(checkpoint: TaskCheckpointRecord): TaskCheckpointRecord {
  const storage = getJsonStorageBackend();
  let normalized: TaskCheckpointRecord = {
    ...checkpoint,
    status: parseLifecycleStatus(TASK_CHECKPOINT_LIFECYCLE, checkpoint.status),
    context_snapshot: normalizeContextSnapshot(checkpoint),
  };
  const target = checkpointPath(checkpoint.workspace_id, checkpoint.session_id, checkpoint.checkpoint_id);
  const previous = readStoredCheckpoint(checkpoint.workspace_id, checkpoint.session_id, checkpoint.checkpoint_id);
  if (previous) {
    assertLifecycleTransition(
      TASK_CHECKPOINT_LIFECYCLE,
      parseLifecycleStatus(TASK_CHECKPOINT_LIFECYCLE, previous.status),
      normalized.status,
    );
    if (previous.status !== "in_progress") {
      normalized = { ...normalized, context_snapshot: previous.context_snapshot || normalized.context_snapshot };
    }
  }
  assertSchemaValid(validateTaskCheckpoint, normalized, "TaskCheckpoint");
  const primary = readPrimaryTaskCheckpoint(normalized.workspace_id, normalized.session_id, normalized.checkpoint_id);
  if (primary !== undefined && !writePrimaryTaskCheckpoint(normalized)) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_WRITE_FAILED");
  storage.writeJson(target, normalized);
  return normalized;
}

function normalizeCheckpoint(record: TaskCheckpointRecord): TaskCheckpointRecord {
  const status = parseLifecycleStatus(TASK_CHECKPOINT_LIFECYCLE, record.status);
  const routeProfile = record.route_profile || null;
  const providerState = record.provider_state
    ? {
        ...record.provider_state,
        completion_contract: normalizePersistedCompletionContract(
          record.provider_state.completion_contract,
          record.provider_state.finish_reason,
          record.session_id,
        ),
      }
    : null;
  const continuationMode: TaskCheckpointContinuationMode = record.continuation_mode || (
    record.resume_from_checkpoint_id
      ? "synthetic_replay"
      : "native"
  );
  const continuationSource = record.continuation_source_checkpoint_id === undefined
    ? record.resume_from_checkpoint_id || null
    : record.continuation_source_checkpoint_id;
  const reusedActionIds = Array.isArray(record.reused_action_ids)
    ? [...new Set(record.reused_action_ids.filter((value): value is string => typeof value === "string" && value.length > 0))]
    : [];
  const providerMessageFormatVersion = typeof record.provider_message_format_version === "number"
    ? record.provider_message_format_version
    : null;
  if (record.long_task_runtime?.schema_version === 1) {
    const runtime = record.long_task_runtime;
    const reported = runtime.cumulative_reported_input_tokens ?? 0;
    const estimated = runtime.cumulative_estimated_input_tokens ?? Math.max(0, runtime.cumulative_input_tokens - reported);
    const normalized: TaskCheckpointRecord = {
      ...record,
      status,
      route_profile: routeProfile,
      provider_state: providerState,
      continuation_mode: continuationMode,
      reused_action_ids: reusedActionIds,
      continuation_source_checkpoint_id: continuationSource,
      provider_message_format_version: providerMessageFormatVersion,
      context_snapshot: normalizeContextSnapshot(record),
      long_task_runtime: {
        ...runtime,
        cumulative_reported_input_tokens: reported,
        cumulative_estimated_input_tokens: estimated,
        input_token_accounting: runtime.input_token_accounting || (
          estimated > 0 ? reported > 0 ? "mixed" : "estimated" : reported > 0 ? "reported" : "unavailable"
        ),
        output_token_accounting: runtime.output_token_accounting || "unavailable",
        cumulative_tool_rounds: runtime.cumulative_tool_rounds ?? 0,
        max_compaction_count: runtime.max_compaction_count ?? 0,
        last_accounted_provider_message_id: runtime.last_accounted_provider_message_id ?? null,
      },
    };
    assertSchemaValid(validateTaskCheckpoint, normalized, "TaskCheckpoint");
    return normalized;
  }
  const startedAt = record.created_at || nowIso();
  const elapsed = Math.max(0, Date.now() - Date.parse(startedAt));
  const normalized: TaskCheckpointRecord = {
    ...record,
    status,
    route_profile: routeProfile,
    provider_state: providerState,
    continuation_mode: continuationMode,
    reused_action_ids: reusedActionIds,
    continuation_source_checkpoint_id: continuationSource,
    provider_message_format_version: providerMessageFormatVersion,
    max_resume_attempts: Math.max(record.max_resume_attempts || 0, DEFAULT_MAX_RESUME_ATTEMPTS),
    context_snapshot: normalizeContextSnapshot(record),
    long_task_runtime: {
      schema_version: 1,
      started_at: startedAt,
      updated_at: record.updated_at || startedAt,
      elapsed_ms: Number.isFinite(elapsed) ? elapsed : 0,
      turn_attempts: Math.max(1, (record.resume_attempts || 0) + 1),
      resume_attempts: record.resume_attempts || 0,
      cumulative_input_tokens: 0,
      cumulative_reported_input_tokens: 0,
      cumulative_estimated_input_tokens: 0,
      input_token_accounting: "unavailable",
      cumulative_output_tokens: 0,
      output_token_accounting: "unavailable",
      cumulative_total_tokens: 0,
      cumulative_tool_rounds: 0,
      max_compaction_count: 0,
      last_accounted_provider_message_id: null,
      max_wall_time_ms: DEFAULT_LONG_TASK_MAX_WALL_TIME_MS,
      max_turn_attempts: DEFAULT_LONG_TASK_MAX_TURN_ATTEMPTS,
      max_total_tokens: DEFAULT_LONG_TASK_MAX_TOTAL_TOKENS,
      cost_status: "unavailable",
      cumulative_costs: {},
      exhausted: false,
      exhausted_reason: null,
    },
  };
  assertSchemaValid(validateTaskCheckpoint, normalized, "TaskCheckpoint");
  return normalized;
}

export function listTaskCheckpoints(sessionId: string, workspaceId?: string): TaskCheckpointRecord[] {
  const targetWorkspaceId = workspaceId || getActiveWorkspaceId() || "default";
  const primary = listPrimaryTaskCheckpoints(targetWorkspaceId, sessionId);
  if (primary !== undefined) return primary.map(normalizeCheckpoint);
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(sessionDir(targetWorkspaceId, sessionId))
    .map((file) => normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(file)))
    .filter((record) => record.workspace_id === targetWorkspaceId && record.session_id === sessionId)
    .sort((left, right) =>
      right.version - left.version ||
      right.updated_at.localeCompare(left.updated_at) ||
      right.checkpoint_id.localeCompare(left.checkpoint_id),
    );
}

export function getTaskCheckpoint(
  sessionId: string,
  checkpointId: string,
  workspaceId?: string,
): TaskCheckpointRecord | null {
  const targetWorkspaceId = workspaceId || getActiveWorkspaceId() || "default";
  const primary = readPrimaryTaskCheckpoint(targetWorkspaceId, sessionId, checkpointId);
  if (primary !== undefined) return primary ? normalizeCheckpoint(primary) : null;
  const storage = getJsonStorageBackend();
  const file = checkpointPath(targetWorkspaceId, sessionId, checkpointId);
  if (!storage.exists(file)) return null;
  const record = normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(file));
  return record.workspace_id === targetWorkspaceId && record.session_id === sessionId ? record : null;
}

export function getLatestTaskCheckpoint(sessionId: string, workspaceId?: string): TaskCheckpointRecord | null {
  return listTaskCheckpoints(sessionId, workspaceId)[0] || null;
}

function checkpointTransitionKey(transition: TaskCheckpointRecord["transitions"][number]): string {
  return [
    transition.version,
    transition.status,
    transition.reason,
    transition.created_at,
    transition.detail || "",
  ].join("\u0000");
}

function aggregateCheckpointTransitions(checkpoints: TaskCheckpointRecord[]) {
  const transitions = checkpoints
    .flatMap((checkpoint) => checkpoint.transitions || [])
    .sort((left, right) =>
      left.version - right.version ||
      left.created_at.localeCompare(right.created_at) ||
      left.reason.localeCompare(right.reason),
    );
  return [...new Map(transitions.map((transition) => [checkpointTransitionKey(transition), transition])).values()];
}

export function getTaskCheckpointSessionAggregate(sessionId: string, workspaceId?: string) {
  const checkpoints = listTaskCheckpoints(sessionId, workspaceId);
  if (!checkpoints.length) return null;
  const byId = new Map(checkpoints.map((checkpoint) => [checkpoint.checkpoint_id, checkpoint]));
  const rootId = (checkpoint: TaskCheckpointRecord): string => {
    const visited = new Set<string>();
    let current = checkpoint;
    while (current.resume_from_checkpoint_id && !visited.has(current.checkpoint_id)) {
      visited.add(current.checkpoint_id);
      const parent = byId.get(current.resume_from_checkpoint_id);
      if (!parent) break;
      current = parent;
    }
    return current.checkpoint_id;
  };
  // Runtime values are cumulative within a resume lineage. Count only the
  // newest child from each lineage, while preserving additive evidence across
  // unrelated user turns.
  const lineageHeads = new Map<string, TaskCheckpointRecord>();
  for (const checkpoint of checkpoints) {
    const root = rootId(checkpoint);
    const current = lineageHeads.get(root);
    if (!current || checkpoint.version > current.version) lineageHeads.set(root, checkpoint);
  }
  const runtimes = [...lineageHeads.values()].map((checkpoint) => checkpoint.long_task_runtime);
  const latestRuntime = checkpoints[0]!.long_task_runtime;
  const accountingKinds = new Set(runtimes.map((runtime) => runtime.input_token_accounting));
  const outputAccountingKinds = new Set(runtimes.map((runtime) => runtime.output_token_accounting || "unavailable"));
  const sumKnownUsage = (key: "cumulative_cache_read_tokens" | "cumulative_cache_write_tokens" | "cumulative_reasoning_tokens") =>
    runtimes.every((runtime) => typeof runtime[key] === "number" && Number.isFinite(runtime[key]))
      ? runtimes.reduce((total, runtime) => total + runtime[key]!, 0) : null;
  const lineageTransitions = aggregateCheckpointTransitions(checkpoints);
  return {
    checkpoint_count: checkpoints.length,
    // A checkpoint stores only the transitions local to that attempt. The
    // session aggregate is the durable audit view across resume children and
    // independent user turns; callers must use this field for lifecycle checks.
    lineage_transitions: lineageTransitions,
    elapsed_ms: runtimes.reduce((total, runtime) => total + runtime.elapsed_ms, 0),
    turn_attempts: runtimes.reduce((total, runtime) => total + runtime.turn_attempts, 0),
    resume_attempts: runtimes.reduce((total, runtime) => total + runtime.resume_attempts, 0),
    max_turn_attempts: latestRuntime.max_turn_attempts,
    max_total_tokens: latestRuntime.max_total_tokens,
    cumulative_input_tokens: runtimes.reduce((total, runtime) => total + runtime.cumulative_input_tokens, 0),
    cumulative_reported_input_tokens: runtimes.reduce((total, runtime) => total + (runtime.cumulative_reported_input_tokens || 0), 0),
    cumulative_estimated_input_tokens: runtimes.reduce((total, runtime) => total + (runtime.cumulative_estimated_input_tokens || 0), 0),
    cumulative_output_tokens: runtimes.reduce((total, runtime) => total + runtime.cumulative_output_tokens, 0),
    output_token_accounting: outputAccountingKinds.size === 1 ? [...outputAccountingKinds][0] : "mixed" as const,
    cumulative_cache_read_tokens: sumKnownUsage("cumulative_cache_read_tokens"),
    cumulative_cache_write_tokens: sumKnownUsage("cumulative_cache_write_tokens"),
    cumulative_reasoning_tokens: sumKnownUsage("cumulative_reasoning_tokens"),
    cumulative_total_tokens: runtimes.reduce((total, runtime) => total + runtime.cumulative_total_tokens, 0),
    input_token_accounting: accountingKinds.size === 1 ? [...accountingKinds][0] : "mixed",
    compaction_count: Math.max(
      ...runtimes.map((runtime) => runtime.max_compaction_count || 0),
      checkpoints.reduce((maximum, checkpoint) => Math.max(maximum, checkpoint.provider_state?.compaction_count || 0), 0),
    ),
    tool_rounds: runtimes.reduce((total, runtime) => total + (runtime.cumulative_tool_rounds || 0), 0),
  };
}

export function transitionTaskCheckpoint(
  checkpoint: TaskCheckpointRecord,
  input: {
    status: TaskCheckpointStatus;
    reason: TaskCheckpointReason;
    detail?: string | null;
    sourceAssistantMessageId?: string | null;
    progressSummary?: string | null;
    contextSummary?: string | null;
    nextAction?: string | null;
    providerEvidence?: ConversationProviderEvidence | null;
    completionContract?: TaskCheckpointProviderState["completion_contract"];
    errorCode?: string | null;
    errorMessage?: string | null;
    autoResumeEligible?: boolean;
    longTaskRuntime?: LongTaskRuntimeState;
  },
): TaskCheckpointRecord {
  assertLifecycleTransition(TASK_CHECKPOINT_LIFECYCLE, checkpoint.status, input.status);
  const timestamp = nowIso();
  const version = checkpoint.version + 1;
  const provider = input.providerEvidence;
  const completionContract = input.completionContract || provider?.completion_contract;
  const repeatedCompletionWithoutProgress = input.status === "resumable" &&
    input.reason === "completion_contract_incomplete" && checkpoint.reason === "automatic_resume" &&
    completionContract?.status === "incomplete" &&
    checkpoint.provider_state?.completion_contract.status === "incomplete" &&
    completionContract.reason === checkpoint.provider_state.completion_contract.reason &&
    provider?.finish_reason === "stop" && checkpoint.provider_state.finish_reason === "stop" &&
    provider.tool_rounds === 0 && checkpoint.provider_state.tool_rounds === 0 &&
    provider.action_ids.length === 0 && checkpoint.provider_state.action_ids.length === 0;
  const autoResumeEligible = input.autoResumeEligible ??
    (completionContract?.auto_resume_eligible === false || repeatedCompletionWithoutProgress
      ? false : checkpoint.auto_resume_eligible);
  const selectedRuntime = input.longTaskRuntime || checkpoint.long_task_runtime;
  const longTaskRuntime = input.status === "in_progress"
    ? selectedRuntime
    : pauseLongTaskRuntimeBudget({ ...checkpoint, long_task_runtime: selectedRuntime });
  // Capture the last durable compaction at the interruption boundary. Pinning
  // only the turn-start snapshot would discard work compacted during the turn.
  const liveSession = checkpoint.status === "in_progress" && input.status !== "in_progress"
    ? getSession(checkpoint.session_id)
    : null;
  const contextSnapshot = liveSession && liveSession.workspace_id === checkpoint.workspace_id
    ? taskCheckpointContextSnapshot(liveSession)
    : normalizeContextSnapshot(checkpoint);
  if (checkpoint.status === "in_progress" && input.contextSummary !== undefined) {
    contextSnapshot.summary = boundedText(input.contextSummary, 8_000);
    contextSnapshot.digest = createHash("sha256")
      .update(JSON.stringify({ summary: contextSnapshot.summary, constraints: contextSnapshot.constraints }), "utf8").digest("hex");
  }
  return saveCheckpoint({
    ...checkpoint,
    status: input.status,
    reason: input.reason,
    auto_resume_eligible: autoResumeEligible,
    version,
    context_snapshot: contextSnapshot,
    source_assistant_message_id: input.sourceAssistantMessageId ?? checkpoint.source_assistant_message_id,
    progress_summary: input.progressSummary === undefined
      ? checkpoint.progress_summary
      : boundedText(input.progressSummary),
    context_summary: input.contextSummary === undefined
      ? checkpoint.context_summary
      : boundedText(input.contextSummary, 8_000),
    next_action: repeatedCompletionWithoutProgress
      ? "Automatic retry stopped: two finished replies failed the same completion requirement without new tool evidence. Review the requirement or explicitly retry with new guidance."
      : input.nextAction === undefined ? checkpoint.next_action : boundedText(input.nextAction, 1_000),
    provider_state: provider
      ? {
          ...(provider.reasoning_content ? { reasoning_content: provider.reasoning_content } : {}),
          finish_reason: provider.finish_reason,
          continuation_rounds: provider.continuation_rounds,
          continuation_limit_reached: provider.continuation_limit_reached,
          context_compacted: provider.context_compacted,
          compaction_count: provider.compaction_count,
          in_loop_compaction_count: provider.in_loop_compaction_count,
          context_snapshot_id: provider.context_snapshot_id,
          context_pressure_peak_tokens: provider.context_pressure_peak_tokens,
          active_context_tokens: provider.active_context_tokens,
          pruned_tool_result_count: provider.pruned_tool_result_count,
          repeated_tool_call_limit_reached: provider.repeated_tool_call_limit_reached,
          tool_rounds: provider.tool_rounds,
          tool_round_limit_reached: provider.tool_round_limit_reached,
          action_ids: [...provider.action_ids],
          completion_contract: structuredClone(input.completionContract || provider.completion_contract),
        }
      : input.completionContract && checkpoint.provider_state
        ? {
            ...checkpoint.provider_state,
            completion_contract: structuredClone(input.completionContract),
          }
        : checkpoint.provider_state,
    long_task_runtime: longTaskRuntime,
    last_error_code: input.errorCode === undefined ? checkpoint.last_error_code : input.errorCode,
    last_error_message: input.errorMessage === undefined
      ? checkpoint.last_error_message
      : boundedText(input.errorMessage, 2_000),
    transitions: [
      ...checkpoint.transitions,
      {
        version,
        status: input.status,
        reason: input.reason,
        detail: boundedText(input.detail, 1_000),
        created_at: timestamp,
      },
    ].slice(-50),
    updated_at: timestamp,
    completed_at: input.status === "completed" || input.status === "failed" || input.status === "superseded"
      ? timestamp
      : null,
  });
}

/** Persist replay provenance without creating another lifecycle transition. */
export function updateTaskCheckpointContinuation(
  checkpoint: TaskCheckpointRecord,
  continuation: Partial<TaskCheckpointContinuation> & Pick<TaskCheckpointContinuation, "continuation_mode">,
): TaskCheckpointRecord {
  const sourceCheckpointId = continuation.source_checkpoint_id === undefined
    ? checkpoint.continuation_source_checkpoint_id
    : continuation.source_checkpoint_id;
  const reusedActionIds = continuation.reused_action_ids === undefined
    ? checkpoint.reused_action_ids
    : [...new Set(continuation.reused_action_ids.filter((value): value is string => typeof value === "string" && value.length > 0))];
  return saveCheckpoint({
    ...checkpoint,
    continuation_mode: continuation.continuation_mode,
    reused_action_ids: reusedActionIds,
    continuation_source_checkpoint_id: sourceCheckpointId,
    provider_message_format_version: continuation.provider_message_format_version === undefined
      ? checkpoint.provider_message_format_version
      : continuation.provider_message_format_version,
    updated_at: nowIso(),
  });
}

export function beginTaskCheckpoint(input: {
  session: SessionRecord;
  sourceUserMessageId: string;
  resumeFrom?: TaskCheckpointRecord | null;
  automaticResume?: boolean;
}): TaskCheckpointRecord {
  const workspaceId = input.session.workspace_id || "default";
  const mode = sessionMode(input.session);
  const previous = input.resumeFrom || null;
  if (previous) {
    const persistedSource = readStoredCheckpoint(previous.workspace_id, previous.session_id, previous.checkpoint_id);
    if (!persistedSource) throw new Error("TASK_CHECKPOINT_NOT_FOUND");
    return runJsonStorageTransaction(() => {
      const source = persistedSource;
      if (source.status !== "resumable") throw new Error("TASK_CHECKPOINT_NOT_RESUMABLE");
      if (source.long_task_runtime.exhausted) {
        throw Object.assign(new Error("The long-task execution budget is exhausted."), {
          code: "long_task_budget_exhausted",
          exhausted_reason: source.long_task_runtime.exhausted_reason,
        });
      }
      const humanResponse = source.reason === "waiting_input" && Boolean(humanInputContinuation(input.session));
      if (!humanResponse && source.resume_attempts >= source.max_resume_attempts) {
        return transitionTaskCheckpoint(source, {
          status: "failed",
          reason: "resume_limit",
          detail: "The bounded automatic resume budget was exhausted.",
          nextAction: "Review the checkpoint and explicitly retry with new guidance.",
        });
      }
      if (input.automaticResume && !source.auto_resume_eligible) {
        throw new Error("TASK_CHECKPOINT_AUTO_RESUME_FORBIDDEN");
      }
      const resumeReason: TaskCheckpointReason = input.automaticResume
        ? "automatic_resume"
        : "manual_resume";
      const superseded = transitionTaskCheckpoint(source, {
        status: "superseded",
        reason: resumeReason,
        detail: "A new checkpoint attempt was created from this resumable checkpoint.",
      });
      const timestamp = nowIso();
      const version = Math.max(
        superseded.version + 1,
        ...listTaskCheckpoints(source.session_id, source.workspace_id).map((item) => item.version + 1),
      );
      const resumeAttempts = source.resume_attempts + (humanResponse ? 0 : 1);
      return saveCheckpoint({
        ...source,
        checkpoint_id: `taskcp_${randomUUID()}`,
        status: "in_progress",
        reason: resumeReason,
        version,
        resume_from_checkpoint_id: source.checkpoint_id,
        continuation_mode: "native",
        reused_action_ids: [],
        continuation_source_checkpoint_id: source.checkpoint_id,
        provider_message_format_version: null,
        resume_attempts: resumeAttempts,
        // An explicit Continue starts a new attempt under the current Session
        // policy. A prior manual stop only blocks automatic recovery until the
        // user has made that choice; Review First remains opt-in.
        auto_resume_eligible: input.automaticResume
          ? source.auto_resume_eligible
          : mode !== "review_first",
        long_task_runtime: {
          ...superseded.long_task_runtime,
          updated_at: timestamp,
          turn_attempts: Math.max(superseded.long_task_runtime.turn_attempts, resumeAttempts + 1),
          resume_attempts: resumeAttempts,
        },
        last_error_code: null,
        last_error_message: null,
        transitions: [{
          version,
          status: "in_progress",
          reason: resumeReason,
          detail: `Resuming from checkpoint ${source.checkpoint_id}.`,
          created_at: timestamp,
        }],
        created_at: timestamp,
        updated_at: timestamp,
        completed_at: null,
      });
    });
  }

  const latest = getLatestTaskCheckpoint(input.session.session_id, workspaceId);
  let initialVersion = latest ? latest.version + 1 : 1;
  if (latest && (latest.status === "resumable" || latest.status === "in_progress")) {
    const superseded = transitionTaskCheckpoint(latest, {
      status: "superseded",
      reason: "new_user_turn",
      detail: "A new user turn replaced the previous continuation path.",
    });
    initialVersion = superseded.version + 1;
  }
  const timestamp = nowIso();
  const checkpoint: TaskCheckpointRecord = {
    schema_version: 1,
    checkpoint_id: `taskcp_${randomUUID()}`,
    workspace_id: workspaceId,
    session_id: input.session.session_id,
    autonomy_mode: mode,
    status: "in_progress",
    reason: "turn_started",
    version: initialVersion,
    goal: boundedText(input.session.current_goal, 4_000),
    source_user_message_id: input.sourceUserMessageId,
    source_assistant_message_id: null,
    resume_from_checkpoint_id: null,
    continuation_mode: "native",
    reused_action_ids: [],
    continuation_source_checkpoint_id: null,
    provider_message_format_version: null,
    resume_attempts: 0,
    max_resume_attempts: DEFAULT_MAX_RESUME_ATTEMPTS,
    auto_resume_eligible: mode !== "review_first",
    progress_summary: "Conversation turn started.",
    context_summary: taskCheckpointContextSummary(input.session),
    context_snapshot: taskCheckpointContextSnapshot(input.session),
    next_action: "Complete the current model turn.",
    provider_state: null,
    route_profile: null,
    long_task_runtime: {
      schema_version: 1,
      started_at: timestamp,
      updated_at: timestamp,
      elapsed_ms: 0,
      turn_attempts: 1,
      resume_attempts: 0,
      cumulative_input_tokens: 0,
      cumulative_reported_input_tokens: 0,
      cumulative_estimated_input_tokens: 0,
      input_token_accounting: "unavailable",
      cumulative_output_tokens: 0,
      output_token_accounting: "unavailable",
      cumulative_total_tokens: 0,
      cumulative_tool_rounds: 0,
      max_compaction_count: 0,
      last_accounted_provider_message_id: null,
      max_wall_time_ms: DEFAULT_LONG_TASK_MAX_WALL_TIME_MS,
      max_turn_attempts: DEFAULT_LONG_TASK_MAX_TURN_ATTEMPTS,
      max_total_tokens: DEFAULT_LONG_TASK_MAX_TOTAL_TOKENS,
      cost_status: "unavailable",
      cumulative_costs: {},
      exhausted: false,
      exhausted_reason: null,
    },
    last_error_code: null,
    last_error_message: null,
    transitions: [{
      version: initialVersion,
      status: "in_progress",
      reason: "turn_started",
      detail: "Checkpoint persisted before model execution.",
      created_at: timestamp,
    }],
    created_at: timestamp,
    updated_at: timestamp,
    completed_at: null,
  };
  return saveCheckpoint(checkpoint);
}

export function updateTaskCheckpointRouteProfile(
  checkpoint: TaskCheckpointRecord,
  routeProfile: TaskCheckpointRouteProfile,
  options: { authoritativeTaskContract?: boolean } = {},
): TaskCheckpointRecord {
  if (checkpoint.status !== "in_progress") {
    throw new Error("TASK_CHECKPOINT_ROUTE_PROFILE_NOT_IN_PROGRESS");
  }
  if (routeProfile.source_user_message_id !== checkpoint.source_user_message_id) {
    throw new Error("TASK_CHECKPOINT_ROUTE_PROFILE_SOURCE_MISMATCH");
  }
  return saveCheckpoint({
    ...checkpoint,
    route_profile: {
      ...structuredClone(routeProfile),
      // Routing may broaden on recovery; source-task evidence requirements
      // must survive every checkpoint attempt in the same lineage.
      requires_web_evidence: routeProfile.requires_web_evidence === true ||
        (!options.authoritativeTaskContract && checkpoint.route_profile?.source_user_message_id === checkpoint.source_user_message_id &&
          checkpoint.route_profile.requires_web_evidence === true
        ),
    },
    updated_at: nowIso(),
  });
}

export function updateTaskCheckpointLongTaskRuntime(
  checkpoint: TaskCheckpointRecord,
  runtime: LongTaskRuntimeState,
): TaskCheckpointRecord {
  const selectedRuntime = checkpoint.status === "in_progress"
    ? runtime
    : pauseLongTaskRuntimeBudget({ ...checkpoint, long_task_runtime: runtime });
  return saveCheckpoint({
    ...checkpoint,
    long_task_runtime: selectedRuntime,
    updated_at: nowIso(),
  });
}

export function markInterruptedCheckpointsForRecovery(startedBefore?: string): TaskCheckpointRecord[] {
  const relational = listPrimaryTaskCheckpointsForRecovery();
  if (relational !== undefined) {
    const grouped = new Map<string, TaskCheckpointRecord[]>();
    for (const checkpoint of relational.map(normalizeCheckpoint)) {
      const key = `${checkpoint.workspace_id}\u0000${checkpoint.session_id}`;
      const items = grouped.get(key) || [];
      items.push(checkpoint);
      grouped.set(key, items);
    }
    const recovered: TaskCheckpointRecord[] = [];
    for (const records of grouped.values()) {
      records.sort((left, right) => right.version - left.version || right.updated_at.localeCompare(left.updated_at));
      const latest = records[0]!;
      if (startedBefore && latest.updated_at >= startedBefore) continue;
      for (const orphan of records.slice(1).filter((record) => record.status === "in_progress" || record.status === "resumable" || record.status === "waiting_human")) {
        transitionTaskCheckpoint(orphan, { status: "superseded", reason: "server_restart", detail: `Startup recovery superseded an orphaned non-terminal checkpoint behind ${latest.checkpoint_id}.` });
      }
      if (latest.status === "resumable" || latest.status === "waiting_human") recovered.push(latest);
      else if (latest.status === "in_progress") recovered.push(transitionTaskCheckpoint(latest, { status: "resumable", reason: "server_restart", detail: "The Control Plane restarted before this turn reached a terminal checkpoint state.", nextAction: latest.auto_resume_eligible ? "Automatically resume the interrupted turn from persisted progress." : "Resume the interrupted turn after user authorization." }));
    }
    return recovered;
  }
  const storage = getJsonStorageBackend();
  const recovered: TaskCheckpointRecord[] = [];
  for (const workspaceDir of storage.listDirs(TASK_CHECKPOINTS_DIR)) {
    for (const checkpointSessionDir of storage.listDirs(workspaceDir)) {
      const records = storage.listJsonFiles(checkpointSessionDir)
        .map((file) => normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(file)))
        .sort((left, right) =>
          right.version - left.version || right.updated_at.localeCompare(left.updated_at),
        );
      if (!records.length) continue;
      const latest = records[0]!;
      if (startedBefore && latest.updated_at >= startedBefore) continue;
      for (const orphan of records.slice(1).filter((record) =>
        record.status === "in_progress" || record.status === "resumable" || record.status === "waiting_human"
      )) {
        transitionTaskCheckpoint(orphan, {
          status: "superseded",
          reason: "server_restart",
          detail: `Startup recovery superseded an orphaned non-terminal checkpoint behind ${latest.checkpoint_id}.`,
        });
      }
      if (latest.status === "resumable" || latest.status === "waiting_human") {
        recovered.push(latest);
      } else if (latest.status === "in_progress") {
        recovered.push(transitionTaskCheckpoint(latest, {
          status: "resumable",
          reason: "server_restart",
          detail: "The Control Plane restarted before this turn reached a terminal checkpoint state.",
          nextAction: latest.auto_resume_eligible
            ? "Automatically resume the interrupted turn from persisted progress."
            : "Resume the interrupted turn after user authorization.",
        }));
      }
    }
  }
  return recovered;
}

export function taskCheckpointResumePrompt(checkpoint: TaskCheckpointRecord, currentLimits?: { remainingToolRounds: number }): string {
  const context = normalizeContextSnapshot(checkpoint);
  return [
    "TASK_CHECKPOINT_RESUME: Continue the interrupted task from the persisted checkpoint.",
    "Do not restart completed work and do not claim success without evidence.",
    currentLimits && Number.isFinite(currentLimits.remainingToolRounds)
      ? `Authoritative current caller allocation: ${Math.max(0, Math.floor(currentLimits.remainingToolRounds))} tool rounds remain. This supersedes historical tool-allocation statements in the saved conversation, not the task contract, model route, permissions, or required evidence.`
      : null,
    "Completed read-only tool calls from this checkpoint are supplied as tool-result history; use that evidence instead of calling the same tool again.",
    "Successful file and command receipts are also supplied as evidence, not permission to repeat their side effects. Reuse the actual artifact and download URL. Only perform a new write when unfinished work requires a verified correction, never to recreate an already persisted file.",
    checkpoint.goal ? `Goal: ${checkpoint.goal}` : null,
    checkpoint.progress_summary ? `Progress so far: ${checkpoint.progress_summary}` : null,
    context.summary ? `Compacted task context: ${context.summary}` : null,
    context.constraints ? `Pinned constraints: ${context.constraints}` : null,
    checkpoint.next_action ? `Required next action: ${checkpoint.next_action}` : null,
  ].filter(Boolean).join("\n");
}
