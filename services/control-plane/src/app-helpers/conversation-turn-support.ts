

import { isOrchestrationSession } from '../conversation-turn-coordinator.js';

import { metadataStringList } from '../conversation-artifact-naming.js';

import { publicConversationActionValue } from "../conversation-action-presentation.js";

import { finalizeConversationCodingTransaction } from "../conversation-coding-workspace.js";

import { type ConversationTurnLease } from "../conversation-turn-lease-store.js";

import { listSessionDagProposals } from "../dag-proposal-store.js";

import { getConversationAction, listConversationActions } from "../conversation-action-store.js";

import { type ConversationProviderEvidence, type ConversationProviderExecutionBudget, type ProviderConversationMessage } from "../conversation-provider.js";
import { type ConversationCapabilityProjection, type ConversationCompletionContext } from "../conversation-capability-projection.js";

import type { ConversationDesktopCapabilityRequest, ConversationToolProgress } from "../conversation-tools.js";

import { isCheckpointReusableReadOnlyTool } from "../conversation-tools.js";

import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../task-checkpoint-store.js";

import { listSessions, saveSession } from "../session-store.js";

import { getTaskExecutionRoutePreference, isTaskExecutionRoutePreferenceInput } from "../task-execution-route.js";

import type { ConversationActionRecord, DagProposalRecord, LongTaskRuntimeState, TaskCheckpointRouteProfile, SessionRecord, SessionMessageRecord, WorkflowTemplateRecord } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";


export const WORKSPACE_MUTATION_TOOL_PATTERN = /(?:^|[-_.])(write|edit|patch|apply_patch|save|delete|remove|rename|move|shell|terminal|exec|command|bash|powershell|cmd|git)(?:$|[-_.])/i;

export function isInternalConversationRecoveryMessage(message: SessionMessageRecord): boolean {
  return message.role === "orchestrator" &&
    message.kind === "text" &&
    message.content.recovery_attempt === true &&
    message.content.publish_to_conversation === false;
}

export function templateRequestsWorkspaceMutation(template: WorkflowTemplateRecord): boolean {
  return template.nodes.some((node) => {
    const config = isPlainObject(node.config) ? node.config : {};
    const configuredTools = Array.isArray(config.allowed_tools)
      ? config.allowed_tools.filter((tool): tool is string => typeof tool === "string")
      : [];
    const snapshotTools = node.agent_binding_snapshot?.tool_policy.allowed_tools || [];
    const tools = [...new Set([...configuredTools, ...snapshotTools])];
    return tools.some((tool) => WORKSPACE_MUTATION_TOOL_PATTERN.test(tool));
  });
}

export const LEGACY_PROVIDER_CLARIFICATION_REASON =
  "The Provider needs additional user input before it can deliver the requested outcome.";

export const NORMALIZED_PROVIDER_CLARIFICATION_REASON =
  "The Provider completed a clarification response; no structured user action is pending.";

export const DEFERRED_SCHEDULE_REQUEST_PATTERN =
  /(?:\bin\s+\d+\s+(?:seconds?|minutes?|hours?|days?)\b|\d+\s*(?:\u79d2|\u5206\u949f|\u5c0f\u65f6|\u5929)\s*\u540e|\u7a0d\u540e|\u660e\u5929|\u540e\u5929|\u4e0b\u5468|\blater\b|\btomorrow\b|\bnext\s+(?:hour|day|week)\b)/iu;

export function isDeferredScheduleRequest(value: string): boolean {
  return DEFERRED_SCHEDULE_REQUEST_PATTERN.test(value);
}

export function isInternalScheduledConversation(session: SessionRecord): boolean {
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  return isOrchestrationSession(session) || metadata.schedule_invocation === true;
}

export function shouldCreateDeferredSchedule(session: SessionRecord, userText: string): boolean {
  return !isInternalScheduledConversation(session) && isDeferredScheduleRequest(userText);
}

export function deferredScheduleRunAt(value: string, now = new Date()): string | null {
  const chinese = /(?:^|\D)(\d+)\s*(\u79d2|\u5206\u949f|\u5c0f\u65f6|\u5929)\s*\u540e/iu.exec(value);
  const english = /\bin\s+(\d+)\s*(seconds?|minutes?|hours?|days?)\b/iu.exec(value);
  const amount = chinese ? Number(chinese[1]) : english ? Number(english[1]) : 0;
  const unit = chinese?.[2]?.toLocaleLowerCase() || english?.[2]?.toLocaleLowerCase() || "";
  if (amount > 0 && Number.isFinite(amount)) {
    const multiplier = /\u79d2|second/iu.test(unit)
      ? 1_000
      : /\u5206\u949f|minute/iu.test(unit)
        ? 60_000
        : /\u5c0f\u65f6|hour/iu.test(unit)
          ? 3_600_000
          : 86_400_000;
    const delayMs = Math.min(amount * multiplier, 366 * 24 * 60 * 60 * 1_000);
    return new Date(now.getTime() + delayMs).toISOString();
  }
  if (/(?:\u7a0d\u540e|\blater\b)/iu.test(value)) return new Date(now.getTime() + 5 * 60_000).toISOString();
  if (/\bnext\s+hour\b/iu.test(value)) return new Date(now.getTime() + 3_600_000).toISOString();
  if (/(?:\u660e\u5929|\btomorrow\b|\bnext\s+day\b)/iu.test(value)) return new Date(now.getTime() + 86_400_000).toISOString();
  if (/\u540e\u5929/iu.test(value)) return new Date(now.getTime() + 2 * 86_400_000).toISOString();
  if (/(?:\u4e0b\u5468|\bnext\s+week\b)/iu.test(value)) return new Date(now.getTime() + 7 * 86_400_000).toISOString();
  return null;
}

export function hasSuccessfulScheduleCreate(sessionId: string): boolean {
  return listConversationActions(sessionId).some((action) =>
    action.tool_name === "schedule_create" && action.status === "succeeded" &&
    action.result?.created === true,
  );
}

export function deterministicDeferredScheduleName(userText: string): string {
  const compact = userText
    .replace(/(?:\bin\s+\d+\s+(?:seconds?|minutes?|hours?|days?)\b|\d+\s*(?:\u79d2|\u5206\u949f|\u5c0f\u65f6|\u5929)\s*\u540e|\u7a0d\u540e|\u660e\u5929|\u540e\u5929|\u4e0b\u5468|\blater\b|\btomorrow\b|\bnext\s+(?:hour|day|week)\b)/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return `\u4e00\u6b21\u6027\u4efb\u52a1${compact ? `\uff1a${compact}` : ""}`.slice(0, 160);
}

export const FILE_MUTATION_ACTION_PATTERN =
  /(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|modify|update|edit|revise|rewrite|append|add|insert|delete|remove)[\s\S]{0,120}(?:\u6587\u4ef6|\u6587\u6863|\u7248\u672c|\u5185\u5bb9|\u76ee\u5f55|\u7d22\u5f15|\u4ea7\u51fa\u7269|file|document|artifact|content|table of contents|index|\.md\b|\.txt\b|\.json\b|\.csv\b|\.html?\b)|(?:\u6587\u4ef6|\u6587\u6863|\u7248\u672c|\u5185\u5bb9|\u76ee\u5f55|\u7d22\u5f15|\u4ea7\u51fa\u7269|file|document|artifact|content|table of contents|index|\.md\b|\.txt\b|\.json\b|\.csv\b|\.html?\b)[\s\S]{0,120}(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|modify|update|edit|revise|rewrite|append|add|insert|delete|remove)/iu;

export const FILE_TRANSLATION_REQUEST_PATTERN =
  /(?:\u7ffb\u8bd1|\u4e2d\u6587|\u82f1\u6587|\u82f1\u8bed|\u6cd5\u6587|\u6cd5\u8bed|\u5fb7\u6587|\u5fb7\u8bed|\u65e5\u6587|\u65e5\u8bed|\u97e9\u6587|\u97e9\u8bed|\u897f\u73ed\u7259\u6587|\u8461\u8404\u7259\u6587|\u4fc4\u6587|\u610f\u5927\u5229\u6587|translate|translation|chinese|english|french|german|japanese|korean|spanish|portuguese|russian|italian)/iu;

export type ConversationWorkspaceChangeSummary = {
  change_set_id: string;
  changes: Array<{
    relative_path: string;
    kind: "added" | "modified" | "deleted";
    added_lines: number;
    deleted_lines: number;
  }>;
};

export function summarizeConversationWorkspaceChangeSet(
  changeSet: NonNullable<ReturnType<typeof finalizeConversationCodingTransaction>>,
): ConversationWorkspaceChangeSummary {
  return {
    change_set_id: changeSet.change_set_id,
    changes: changeSet.changes.map((change) => ({
      relative_path: change.relative_path,
      kind: change.kind,
      added_lines: change.diff.lines.filter((line) => line.kind === "added").length,
      deleted_lines: change.diff.lines.filter((line) => line.kind === "deleted").length,
    })),
  };
}

export function checkpointReusableConversationActions(
  sessionId: string,
  checkpoint: import("../types.js").TaskCheckpointRecord | null,
): ConversationActionRecord[] {
  const successfulIds = new Set(checkpoint?.provider_state?.completion_contract.successful_action_ids || []);
  if (!successfulIds.size) return [];
  return [...successfulIds]
    .map((actionId) => getConversationAction(sessionId, actionId))
    .filter((action): action is ConversationActionRecord => Boolean(
      action &&
      action.status === "succeeded" &&
      action.result &&
      isCheckpointReusableReadOnlyTool(action.tool_name),
    ));
}

/**
 * A proposal whose compiled DAG has already reached a terminal state is
 * completed work, not an executable route. Filtering it out keeps a follow-up
 * turn from being re-routed into ask_run/ask_confirm and re-driving a finished
 * DAG. A missing DAG degrades to "actionable" (the pointer is dangling and a
 * reviewer still needs to reconcile the proposal).
 */
export function filterActionableDagProposals(
  proposals: DagProposalRecord[],
  dagStatus: (dagId: string) => string | null,
): DagProposalRecord[] {
  return proposals.filter((proposal) => {
    if (!proposal.compiled_agent_dag_id) return true;
    const status = dagStatus(proposal.compiled_agent_dag_id);
    return status === null || !["completed", "failed", "cancelled"].includes(status);
  });
}

export function checkpointResumeToolHistory(
  actions: ConversationActionRecord[],
  reasoningContent?: string,
): ProviderConversationMessage[] {
  const normalizedReasoning = reasoningContent?.trim() || "";
  // Several completed actions can belong to one interrupted Provider turn.
  // Keep one assistant/tool wire turn when its thinking trace is available;
  // attaching that trace to only the first synthetic assistant message makes
  // strict DeepSeek gateways reject the reconstructed chain.
  if (normalizedReasoning && actions.length > 1) {
    const toolCalls = actions.map((action) => ({
      id: `checkpoint_${action.action_id}`,
      name: action.tool_name,
      arguments: action.arguments,
    }));
    return [
      {
        role: "assistant",
        content: "",
        reasoningContent: normalizedReasoning,
        syntheticCheckpointReplay: true,
        toolCalls,
      },
      {
        role: "tool_results",
        results: actions.map((action, index) => ({
          tool_call_id: toolCalls[index]!.id,
          tool_name: action.tool_name,
          action_id: action.action_id,
          is_error: false,
          content: {
            ...(publicConversationActionValue(action.result) as Record<string, unknown>),
            checkpoint_evidence: true,
          },
        })),
      },
    ];
  }
  return actions.flatMap((action, index) => {
    const toolCallId = `checkpoint_${action.action_id}`;
    return [
      {
        role: "assistant" as const,
        content: "",
        // When the interrupted round preserved its thinking trace, the first
        // replay can be sent as the original assistant/tool-result pair. With
        // no trace, keep the safer evidence projection below.
        ...(normalizedReasoning && index === 0 ? { reasoningContent: normalizedReasoning } : {}),
        syntheticCheckpointReplay: true,
        toolCalls: [{ id: toolCallId, name: action.tool_name, arguments: action.arguments }],
      },
      {
        role: "tool_results" as const,
        results: [{
          tool_call_id: toolCallId,
          tool_name: action.tool_name,
          action_id: action.action_id,
          is_error: false,
          content: {
            ...(publicConversationActionValue(action.result) as Record<string, unknown>),
            checkpoint_evidence: true,
          },
        }],
      },
    ];
  });
}

/**
 * Repair the pre-fix state where a failed Artifact Worker left its requested
 * output in the delivery completion contract. That state was rendered as a
 * human gate asking for another file even though the Worker had already
 * failed and no retry could succeed without a new request.
 */
export function repairStaleArtifactWorkerFailureStates(): number {
  let repaired = 0;
  for (const session of listSessions()) {
    if (session.metadata?.latest_orchestrator_intent !== "artifact_worker_failed") continue;
    const missingNames = metadataStringList(session, "missing_artifact_names");
    const failedWorker = session.metadata?.requested_artifact_worker_status === "failed";
    if (!failedWorker || missingNames.length === 0) continue;
    const metadata = isPlainObject(session.metadata) ? session.metadata : {};
    session.metadata = {
      ...metadata,
      missing_artifact_names: [],
      pending_decision: "Fix the reported Artifact Worker error and send a new request.",
      latest_orchestrator_intent: "artifact_worker_failed",
    };
    session.status = "failed";
    session.updated_at = nowIso();
    saveSession(session);
    const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
    if (checkpoint && checkpoint.status !== "failed" && checkpoint.status !== "completed" && checkpoint.status !== "superseded") {
      transitionTaskCheckpoint(checkpoint, {
        status: "failed",
        reason: "unrecoverable_error",
        detail: "The Artifact Worker failed before producing a verified artifact.",
        progressSummary: "The Artifact Worker failed; no artifact remains pending.",
        nextAction: "Fix the reported Artifact Worker error and send a new request.",
        errorCode: typeof metadata.latest_artifact_worker_error_code === "string"
          ? metadata.latest_artifact_worker_error_code
          : "artifact_worker_failed",
        errorMessage: "The Artifact Worker failed before producing a verified artifact.",
      });
    }
    repaired += 1;
  }
  return repaired;
}

export interface ConversationStreamTurnInput {
  sessionId: string;
  content?: string;
  resumeLatestUser?: boolean;
  automaticResume?: boolean;
  providerConnectionId?: string;
  model?: string;
  allowedToolNames?: string[];
  skillActivation?: boolean;
  targetArtifactId?: string;
  /** Internal DAG retry: render this unchanged, persisted artifact without a new model round. */
  resumeArtifactActionId?: string;
  signal?: AbortSignal;
  /** Wall-clock task budget for bounded AgentDag nodes (countdown, soft-deadline finalization). */
  runtimeBudget?: import("../agent-runtime-budget.js").AgentRuntimeBudget;
  /** Reports the runtime-budget finalizing phase. */
  onRuntimePhase?: (event: { phase: "finalizing"; reason: "runtime_soft_deadline"; trigger: "between_rounds" | "in_flight_reasoning"; remaining_seconds: number }) => void | Promise<void>;
  accumulatedToolRounds?: number;
  /** Internal caller ceiling used by bounded AgentDag nodes. */
  maxToolRounds?: number;
  maxToolCalls?: number;
  /** Optional output ceiling used by bounded internal turns such as synthesis. */
  maxOutputTokens?: number;
  /** Runtime Worker transport retry policy, pinned for this turn. */
  runtimeWorkerRetryPolicy?: {
    maxAttempts?: number;
    backoffSeconds?: number;
  };
  /** Immutable routing facts used to evaluate a Worker turn and its recovery. */
  completionContext?: ConversationCompletionContext;
  /** Internal execution identity; callers should normally omit these fields. */
  turnLease?: ConversationTurnLease;
  turnOwnerId?: string;
  turnRequestId?: string;
  onStarted?: (input: {
    userMessage: SessionMessageRecord;
    providerConnectionId: string | null;
    model: string | null;
    checkpointId: string;
  }) => void | Promise<void>;
  onRuntimeWorkerAccepted?: (input: {
    checkpointId: string;
    jobId: string;
    runId: string;
    nodeRunId: string;
  }) => void | Promise<void>;
  onPhase?: (input: {
    phase: "accepted" | "understanding" | "planning" | "starting" | "responding" | "retrying";
    summary: string;
  }) => void | Promise<void>;
  onDelta: (text: string) => void | Promise<void>;
  onReasoningDelta?: (text: string) => void | Promise<void>;
  onToolProgress?: (progress: ConversationToolProgress) => void | Promise<void>;
  onDesktopCapability?: (request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>;
}

export interface ConversationStreamTurnResult {
  session: SessionRecord;
  assistantMessage: SessionMessageRecord;
  toolRoundsUsed?: number;
  providerEvidence?: ConversationProviderEvidence;
  checkpointStatus?: import("../types.js").TaskCheckpointRecord["status"];
  turnFailed?: boolean;
  terminalErrorCode?: string | null;
  terminalErrorMessage?: string | null;
}

export function dagProposalStateSignature(sessionId: string): string {
  return listSessionDagProposals(sessionId)
    .map((proposal) => `${proposal.proposal_id}:${proposal.status}:${proposal.updated_at}`)
    .sort()
    .join("|");
}

export function reusableCheckpointRouteProfile(input: {
  checkpoint: import("../types.js").TaskCheckpointRecord | null;
  session: SessionRecord;
}): TaskCheckpointRouteProfile | null {
  const snapshot = input.checkpoint?.route_profile || null;
  if (!snapshot || snapshot.source_user_message_id !== input.checkpoint?.source_user_message_id) return null;
  const routePreference = getTaskExecutionRoutePreference(input.session);
  // A Session without an explicit route preference resolves to the default
  // Auto route. Its presentation timestamp is generated on read, so it must
  // not invalidate a durable checkpoint profile between a failed response and
  // the user's manual Continue. Explicit preferences retain the timestamp
  // fence: a user route change must always force a fresh projection.
  const hasExplicitRoutePreference = isTaskExecutionRoutePreferenceInput(
    input.session.metadata?.task_execution_route,
  );
  if (hasExplicitRoutePreference && snapshot.route_preference_updated_at !== routePreference.updated_at) return null;
  if (snapshot.dag_proposal_state_signature !== dagProposalStateSignature(input.session.session_id)) return null;
  return structuredClone(snapshot);
}

export function restoreCheckpointCapabilityProjection(
  snapshot: Pick<TaskCheckpointRouteProfile, "capability_projection">,
  currentToolCeiling: Iterable<string>,
): ConversationCapabilityProjection {
  const ceiling = new Set(currentToolCeiling);
  const projection = structuredClone(snapshot.capability_projection) as ConversationCapabilityProjection;
  if (projection.allowed_tool_names !== null) {
    projection.allowed_tool_names = projection.allowed_tool_names.filter((name) => ceiling.has(name));
  }
  return projection;
}

export function conversationProviderExecutionBudget(runtime: LongTaskRuntimeState): ConversationProviderExecutionBudget {
  const remainingWallTimeMs = Math.max(0, runtime.max_wall_time_ms - runtime.elapsed_ms);
  return {
    monotonicDeadlineNs: process.hrtime.bigint() + BigInt(Math.floor(remainingWallTimeMs)) * 1_000_000n,
    remainingTotalTokens: Math.max(0, runtime.max_total_tokens - runtime.cumulative_total_tokens),
  };
}
