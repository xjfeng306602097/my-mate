import { resolvedProposalValidationActionIds } from "./conversation-proposal-recovery.js";

export interface PersistedConversationCompletionContract {
  status: "satisfied" | "incomplete" | "blocked";
  reason: string;
  successful_action_ids: string[];
  failed_action_ids: string[];
  auto_resume_eligible?: boolean;
  awaiting_user_reply?: boolean;
  evidence_warnings?: string[];
}

const LEGACY_UNRESOLVED_ACTION_FAILURE =
  /^The Provider returned \d+ unresolved tool action failure\(s\);/u;

function persistedActionIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value): value is string =>
    typeof value === "string" && Boolean(value.trim()),
  ).map((value) => value.trim()))];
}

/**
 * Older Turns counted pre-Action capability projection rejections as failed
 * Actions and persisted empty IDs for them. Reconcile only that exact legacy
 * shape; real Provider interruptions and persisted execution failures remain
 * incomplete or blocked.
 */
export function normalizePersistedCompletionContract(
  contract: PersistedConversationCompletionContract | unknown,
  finishReason?: unknown,
  sessionId?: string,
): PersistedConversationCompletionContract {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return {
      status: "incomplete",
      reason: "This legacy checkpoint does not contain a persisted completion contract.",
      successful_action_ids: [],
      failed_action_ids: [],
    };
  }
  const persisted = contract as Partial<PersistedConversationCompletionContract>;
  const status = persisted.status === "satisfied" || persisted.status === "blocked" || persisted.status === "incomplete"
    ? persisted.status
    : "incomplete";
  const reason = typeof persisted.reason === "string" && persisted.reason.trim()
    ? persisted.reason
    : "This legacy checkpoint has an incomplete persisted completion contract.";
  const successfulActionIds = persistedActionIds(persisted.successful_action_ids);
  const failedActionIds = persistedActionIds(persisted.failed_action_ids);
  const resolvedProposalIds = (status === "blocked" || status === "incomplete" && LEGACY_UNRESOLVED_ACTION_FAILURE.test(reason)) && finishReason === "stop" && sessionId &&
    failedActionIds.length > 0
    ? resolvedProposalValidationActionIds(sessionId, failedActionIds, successfulActionIds) : new Set<string>();
  const proposalValidationRepaired = failedActionIds.length > 0 && resolvedProposalIds.size === failedActionIds.length;
  const legacyProjectionOnlyFailure =
    status === "incomplete" &&
    finishReason === "stop" &&
    successfulActionIds.length > 0 &&
    Array.isArray(persisted.failed_action_ids) &&
    persisted.failed_action_ids.length > 0 &&
    failedActionIds.length === 0 &&
    LEGACY_UNRESOLVED_ACTION_FAILURE.test(reason);
  return {
    status,
    reason,
    ...(legacyProjectionOnlyFailure || proposalValidationRepaired ? {
      status: "satisfied" as const,
      reason: "The Provider returned a terminal response and no persisted execution failure remains.",
    } : {}),
    successful_action_ids: successfulActionIds,
    failed_action_ids: failedActionIds.filter((actionId) => !resolvedProposalIds.has(actionId)),
    ...(Array.isArray(persisted.evidence_warnings) ? { evidence_warnings: persistedActionIds(persisted.evidence_warnings) } : {}),
    ...(status === "incomplete" && persisted.auto_resume_eligible === false ? { auto_resume_eligible: false } : {}),
    ...(status === "satisfied" && persisted.awaiting_user_reply === true ? { awaiting_user_reply: true } : {}),
  };
}
