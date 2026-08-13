export interface PersistedConversationCompletionContract {
  status: "satisfied" | "incomplete" | "blocked";
  reason: string;
  successful_action_ids: string[];
  failed_action_ids: string[];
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
  contract: PersistedConversationCompletionContract,
  finishReason?: unknown,
): PersistedConversationCompletionContract {
  const successfulActionIds = persistedActionIds(contract.successful_action_ids);
  const failedActionIds = persistedActionIds(contract.failed_action_ids);
  const legacyProjectionOnlyFailure =
    contract.status === "incomplete" &&
    finishReason === "stop" &&
    successfulActionIds.length > 0 &&
    Array.isArray(contract.failed_action_ids) &&
    contract.failed_action_ids.length > 0 &&
    failedActionIds.length === 0 &&
    LEGACY_UNRESOLVED_ACTION_FAILURE.test(contract.reason);
  return {
    ...contract,
    ...(legacyProjectionOnlyFailure ? {
      status: "satisfied" as const,
      reason: "The Provider returned a terminal response and no persisted execution failure remains.",
    } : {}),
    successful_action_ids: successfulActionIds,
    failed_action_ids: failedActionIds,
  };
}
