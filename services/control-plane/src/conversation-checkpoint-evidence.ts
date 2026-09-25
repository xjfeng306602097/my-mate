import { getConversationAction } from "./conversation-action-store.js";
import type { ConversationActionRecord, TaskCheckpointRecord } from "./types.js";

/**
 * Restores durable DAG proposal evidence recorded by a completed provider turn.
 * Only successful proposal actions may be reused when resuming a checkpoint.
 */
export function checkpointSuccessfulDagProposalActions(
  sessionId: string,
  checkpoint: TaskCheckpointRecord | null,
): ConversationActionRecord[] {
  const successfulIds = new Set(checkpoint?.provider_state?.completion_contract.successful_action_ids || []);
  if (!successfulIds.size) return [];
  return [...successfulIds]
    .map((actionId) => getConversationAction(sessionId, actionId))
    .filter((action): action is ConversationActionRecord => Boolean(
      action && action.tool_name === "dag_propose" && action.status === "succeeded" && action.result,
    ));
}
