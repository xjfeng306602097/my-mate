// Bounded targeted micro-repair ("soft auto-heal") before escalating an
// incomplete DAG node to a Human Gate.
import type { ConversationStreamTurnResult } from "./app.js";
import type { AgentArtifactReference, AgentDagNode, AgentTaskRecord, ConversationActionRecord } from "./types.js";
import { controlledLoopConfig } from "./agent-dag-usage-loop.js";

/**
 * Only non-destructive read/lookup tools may qualify for automatic soft-heal
 * after a transient failure. Failed writes, shell commands, or external side
 * effects must never be silently retried here.
 */
export const SOFT_HEAL_SAFE_READ_ONLY_TOOLS = new Set([
  "web_fetch",
  "web_search",
]);

/**
 * Only transient network/server read errors may qualify for automatic soft-heal.
 * Deterministic boundaries (403 access denied, TLS untrusted, budget reached,
 * empty page, permission denied, missing required file, page out of range)
 * must stay untouched so existing recovery/human-gate contracts hold verbatim.
 */
export const SOFT_HEAL_TRANSIENT_ERROR_CODES = new Set([
  "web_request_timeout",
  "web_response_timeout",
  "web_request_failed",
  "web_fetch_server_error",
  "web_search_timeout",
]);

export const MAX_SOFT_HEAL_ATTEMPTS_PER_NODE = 1;

export interface SoftCompletionHealAssessment {
  eligible: boolean;
  reason: string;
  directive: string | null;
}

export interface SoftCompletionHealInput {
  node: AgentDagNode;
  task: AgentTaskRecord;
  summary: string;
  artifacts: readonly AgentArtifactReference[];
  actions: readonly ConversationActionRecord[];
  providerEvidence?: ConversationStreamTurnResult["providerEvidence"];
  assessment: {
    satisfied: boolean;
    blocked: boolean;
    failed: boolean;
    issues: readonly string[];
    missing_artifacts: readonly string[];
    missing_required_workspace_inputs?: readonly string[];
    artifact_authorization?: unknown;
    artifact_worker_unavailable?: unknown;
    web_tools_unavailable?: boolean;
    web_evidence_unusable?: boolean;
    recoverable_web_evidence_gap?: boolean;
    checkpoint_resume_required?: boolean;
    recovery_strategy?: string;
    recoverable_observations?: readonly unknown[];
  };
  workspaceRuntimeFailure: unknown;
  consumedToolRounds: number;
  remainingRuntimeSeconds: number;
}

/**
 * Determines whether a first-attempt incomplete (non-blocked) node with real
 * partial progress and strictly transient read-only network failures should
 * receive one focused micro-repair attempt instead of immediately interrupting
 * the user with a Human Gate.
 */
export function assessSoftCompletionHeal(input: SoftCompletionHealInput): SoftCompletionHealAssessment {
  const { node, task, assessment, providerEvidence, actions } = input;
  if (assessment.satisfied) return { eligible: false, reason: "already_satisfied", directive: null };
  if (assessment.failed) return { eligible: false, reason: "hard_failure", directive: null };
  if (assessment.blocked) return { eligible: false, reason: "explicitly_blocked", directive: null };
  if (controlledLoopConfig(node)) return { eligible: false, reason: "controlled_loop_governed", directive: null };

  // Respect explicit caller/test caps on completion attempts.
  const explicitCap = Number(node.metadata.max_completion_attempts ?? task.context.max_completion_attempts);
  if (Number.isInteger(explicitCap) && explicitCap <= 1) {
    return { eligible: false, reason: "explicit_single_attempt_cap", directive: null };
  }

  const priorSoftHeals = Math.max(0, Number(node.metadata.soft_heal_attempts || 0));
  if (priorSoftHeals >= MAX_SOFT_HEAL_ATTEMPTS_PER_NODE) {
    return { eligible: false, reason: "soft_heal_budget_exhausted", directive: null };
  }

  if (
    input.workspaceRuntimeFailure ||
    assessment.artifact_authorization ||
    assessment.artifact_worker_unavailable ||
    assessment.web_tools_unavailable ||
    assessment.checkpoint_resume_required ||
    (assessment.missing_required_workspace_inputs && assessment.missing_required_workspace_inputs.length > 0) ||
    (assessment.web_evidence_unusable && !assessment.recoverable_web_evidence_gap)
  ) {
    return { eligible: false, reason: "hard_blocker_present", directive: null };
  }

  if (
    providerEvidence?.finish_reason !== "stop" ||
    providerEvidence?.continuation_limit_reached ||
    providerEvidence?.tool_round_limit_reached ||
    providerEvidence?.budget_limit_reached ||
    providerEvidence?.budget_limit_reason ||
    providerEvidence?.repeated_tool_call_limit_reached
  ) {
    return { eligible: false, reason: "provider_or_budget_limit", directive: null };
  }

  if (input.consumedToolRounds >= task.budget.max_tool_rounds) {
    return { eligible: false, reason: "tool_budget_exhausted", directive: null };
  }
  if (input.remainingRuntimeSeconds < 30) {
    return { eligible: false, reason: "runtime_budget_too_low", directive: null };
  }

  // Never auto-heal if any unknown/running side-effecting action exists.
  const hasAmbiguousSideEffect = actions.some((action) =>
    (action.status === "running" || action.status === "unknown") && action.recovery_policy?.side_effects !== "none",
  );
  if (hasAmbiguousSideEffect) {
    return { eligible: false, reason: "ambiguous_side_effect_action", directive: null };
  }

  // Only soften cases where the unresolved failure was strictly a transient
  // non-destructive read failure (which previously forced canCorrectOutput=false).
  const failedActionIds = providerEvidence?.completion_contract?.failed_action_ids || [];
  if (!failedActionIds.length) {
    return { eligible: false, reason: "no_failed_actions_to_soft_heal", directive: null };
  }

  const actionsById = new Map(actions.map((action) => [action.action_id, action]));
  const failedActions = failedActionIds.map((id) => actionsById.get(id)).filter((item): item is ConversationActionRecord => Boolean(item));
  if (failedActions.length !== failedActionIds.length) {
    return { eligible: false, reason: "unrecognized_failed_action", directive: null };
  }
  const allReadOnly = failedActions.every((action) => SOFT_HEAL_SAFE_READ_ONLY_TOOLS.has(action.tool_name));
  if (!allReadOnly) {
    return { eligible: false, reason: "non_readonly_tool_failure", directive: null };
  }
  const allTransient = failedActions.every((action) =>
    typeof action.error_code === "string" && SOFT_HEAL_TRANSIENT_ERROR_CODES.has(action.error_code),
  );
  if (!allTransient) {
    return { eligible: false, reason: "non_transient_tool_failure", directive: null };
  }
  const objective = String(task.objective || "");
  if (failedActions.some((action) => typeof action.arguments?.url === "string" && action.arguments.url.length > 0 && objective.includes(action.arguments.url))) {
    return { eligible: false, reason: "required_url_failure", directive: null };
  }

  // Require real succeeded tool/artifact progress so we never burn tokens repairing an empty turn.
  const hasSucceededAction = actions.some((action) => action.status === "succeeded");
  const hasPartialProgress = hasSucceededAction || input.artifacts.length > 0;
  if (!hasPartialProgress) {
    return { eligible: false, reason: "no_partial_progress", directive: null };
  }

  const gapSummary = assessment.missing_artifacts.length
    ? `missing deliverables (${assessment.missing_artifacts.join(", ")})`
    : assessment.issues.slice(0, 2).join(" ");
  return {
    eligible: true,
    reason: "transient_readonly_failure_with_partial_progress",
    directive: `Targeted soft-heal micro-repair (${priorSoftHeals + 1}/${MAX_SOFT_HEAL_ATTEMPTS_PER_NODE}): earlier transient read-only lookup failure(s) are non-fatal because partial progress is already saved. Do NOT restart completed steps or retry previously failed URLs/hosts. Resolve only the remaining gap (${gapSummary || "completion contract criteria"}) in 1-3 focused tool calls and return the final answer immediately.`,
  };
}
