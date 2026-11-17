import { getConversationAction } from "./conversation-action-store.js";
import { getDagProposal } from "./dag-proposal-store.js";
import type { ConversationActionRecord, TaskCheckpointRecord } from "./types.js";

export function isReviewableDagProposalAction(action: ConversationActionRecord): boolean {
  if (action.tool_name !== "dag_propose" || action.status !== "succeeded") return false;
  const proposalId = (action.result?.proposal as { proposal_id?: string } | undefined)?.proposal_id;
  const proposal = proposalId ? getDagProposal(action.session_id, proposalId) : null;
  return Boolean(proposal && ["review_ready", "confirmed"].includes(proposal.status));
}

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

export function checkpointSuccessfulWriteActions(sessionId: string, checkpoint: TaskCheckpointRecord | null): ConversationActionRecord[] {
  return [...new Set(checkpoint?.provider_state?.completion_contract.successful_action_ids || [])]
    .map((actionId) => getConversationAction(sessionId, actionId))
    .filter((action): action is ConversationActionRecord => Boolean(action && action.status === "succeeded" && action.result &&
      action.idempotency_key && ["text_file_create", "workspace_apply_operations", "workspace_run_command", "agent_provision"].includes(action.tool_name)));
}
