import { randomUUID } from "node:crypto";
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
  TaskCheckpointReason,
  TaskCheckpointRecord,
  TaskCheckpointRouteProfile,
  TaskCheckpointStatus,
} from "./types.js";
import { nowIso } from "./utils.js";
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

function saveCheckpoint(checkpoint: TaskCheckpointRecord): TaskCheckpointRecord {
  const storage = getJsonStorageBackend();
  const normalized = {
    ...checkpoint,
    status: parseLifecycleStatus(TASK_CHECKPOINT_LIFECYCLE, checkpoint.status),
  };
  const target = checkpointPath(checkpoint.workspace_id, checkpoint.session_id, checkpoint.checkpoint_id);
  if (storage.exists(target)) {
    const previous = storage.readJson<TaskCheckpointRecord>(target);
    assertLifecycleTransition(
      TASK_CHECKPOINT_LIFECYCLE,
      parseLifecycleStatus(TASK_CHECKPOINT_LIFECYCLE, previous.status),
      normalized.status,
    );
  }
  assertSchemaValid(validateTaskCheckpoint, normalized, "TaskCheckpoint");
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
        ),
      }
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
      long_task_runtime: {
        ...runtime,
        cumulative_reported_input_tokens: reported,
        cumulative_estimated_input_tokens: estimated,
        input_token_accounting: runtime.input_token_accounting || (
          estimated > 0 ? reported > 0 ? "mixed" : "estimated" : reported > 0 ? "reported" : "unavailable"
        ),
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
    max_resume_attempts: Math.max(record.max_resume_attempts || 0, DEFAULT_MAX_RESUME_ATTEMPTS),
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
  const storage = getJsonStorageBackend();
  const file = checkpointPath(targetWorkspaceId, sessionId, checkpointId);
  if (!storage.exists(file)) return null;
  const record = normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(file));
  return record.workspace_id === targetWorkspaceId && record.session_id === sessionId ? record : null;
}

export function getLatestTaskCheckpoint(sessionId: string, workspaceId?: string): TaskCheckpointRecord | null {
  return listTaskCheckpoints(sessionId, workspaceId)[0] || null;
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
  return {
    checkpoint_count: checkpoints.length,
    elapsed_ms: runtimes.reduce((total, runtime) => total + runtime.elapsed_ms, 0),
    turn_attempts: runtimes.reduce((total, runtime) => total + runtime.turn_attempts, 0),
    resume_attempts: runtimes.reduce((total, runtime) => total + runtime.resume_attempts, 0),
    max_turn_attempts: latestRuntime.max_turn_attempts,
    max_total_tokens: latestRuntime.max_total_tokens,
    cumulative_input_tokens: runtimes.reduce((total, runtime) => total + runtime.cumulative_input_tokens, 0),
    cumulative_reported_input_tokens: runtimes.reduce((total, runtime) => total + (runtime.cumulative_reported_input_tokens || 0), 0),
    cumulative_estimated_input_tokens: runtimes.reduce((total, runtime) => total + (runtime.cumulative_estimated_input_tokens || 0), 0),
    cumulative_output_tokens: runtimes.reduce((total, runtime) => total + runtime.cumulative_output_tokens, 0),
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
    errorCode?: string | null;
    errorMessage?: string | null;
    longTaskRuntime?: LongTaskRuntimeState;
  },
): TaskCheckpointRecord {
  assertLifecycleTransition(TASK_CHECKPOINT_LIFECYCLE, checkpoint.status, input.status);
  const timestamp = nowIso();
  const version = checkpoint.version + 1;
  const provider = input.providerEvidence;
  const selectedRuntime = input.longTaskRuntime || checkpoint.long_task_runtime;
  const longTaskRuntime = input.status === "in_progress"
    ? selectedRuntime
    : pauseLongTaskRuntimeBudget({ ...checkpoint, long_task_runtime: selectedRuntime });
  return saveCheckpoint({
    ...checkpoint,
    status: input.status,
    reason: input.reason,
    version,
    source_assistant_message_id: input.sourceAssistantMessageId ?? checkpoint.source_assistant_message_id,
    progress_summary: input.progressSummary === undefined
      ? checkpoint.progress_summary
      : boundedText(input.progressSummary),
    context_summary: input.contextSummary === undefined
      ? checkpoint.context_summary
      : boundedText(input.contextSummary, 8_000),
    next_action: input.nextAction === undefined ? checkpoint.next_action : boundedText(input.nextAction, 1_000),
    provider_state: provider
      ? {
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
          completion_contract: structuredClone(provider.completion_contract),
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
    if (previous.long_task_runtime.exhausted) {
      throw Object.assign(new Error("The long-task execution budget is exhausted."), {
        code: "long_task_budget_exhausted",
        exhausted_reason: previous.long_task_runtime.exhausted_reason,
      });
    }
    return runJsonStorageTransaction(() => {
      const storage = getJsonStorageBackend();
      const sourcePath = checkpointPath(previous.workspace_id, previous.session_id, previous.checkpoint_id);
      if (!storage.exists(sourcePath)) throw new Error("TASK_CHECKPOINT_NOT_FOUND");
      const source = normalizeCheckpoint(storage.readJson<TaskCheckpointRecord>(sourcePath));
      if (source.status !== "resumable") throw new Error("TASK_CHECKPOINT_NOT_RESUMABLE");
      if (source.long_task_runtime.exhausted) {
        throw Object.assign(new Error("The long-task execution budget is exhausted."), {
          code: "long_task_budget_exhausted",
          exhausted_reason: source.long_task_runtime.exhausted_reason,
        });
      }
      if (source.resume_attempts >= source.max_resume_attempts) {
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
      const resumeAttempts = source.resume_attempts + 1;
      return saveCheckpoint({
        ...source,
        checkpoint_id: `taskcp_${randomUUID()}`,
        status: "in_progress",
        reason: resumeReason,
        version,
        resume_from_checkpoint_id: source.checkpoint_id,
        resume_attempts: resumeAttempts,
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
    resume_attempts: 0,
    max_resume_attempts: DEFAULT_MAX_RESUME_ATTEMPTS,
    auto_resume_eligible: mode !== "review_first",
    progress_summary: "Conversation turn started.",
    context_summary: taskCheckpointContextSummary(input.session),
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
): TaskCheckpointRecord {
  if (checkpoint.status !== "in_progress") {
    throw new Error("TASK_CHECKPOINT_ROUTE_PROFILE_NOT_IN_PROGRESS");
  }
  if (routeProfile.source_user_message_id !== checkpoint.source_user_message_id) {
    throw new Error("TASK_CHECKPOINT_ROUTE_PROFILE_SOURCE_MISMATCH");
  }
  return saveCheckpoint({
    ...checkpoint,
    route_profile: structuredClone(routeProfile),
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

export function markInterruptedCheckpointsForRecovery(): TaskCheckpointRecord[] {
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

export function taskCheckpointResumePrompt(checkpoint: TaskCheckpointRecord): string {
  return [
    "TASK_CHECKPOINT_RESUME: Continue the interrupted task from the persisted checkpoint.",
    "Do not restart completed work and do not claim success without evidence.",
    "Completed read-only tool calls from this checkpoint are supplied as tool-result history; use that evidence instead of calling the same tool again.",
    checkpoint.goal ? `Goal: ${checkpoint.goal}` : null,
    checkpoint.progress_summary ? `Progress so far: ${checkpoint.progress_summary}` : null,
    checkpoint.context_summary ? `Compacted task context: ${checkpoint.context_summary}` : null,
    checkpoint.next_action ? `Required next action: ${checkpoint.next_action}` : null,
  ].filter(Boolean).join("\n");
}
