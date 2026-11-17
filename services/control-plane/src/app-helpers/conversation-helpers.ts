import type { ConversationStreamTurnResult } from "../app.js";
import type { Request } from "express";
import type { SessionMessageRecord, DeriveTemplateRequest, MemoryReviewTrigger, ApprovalRecord, CreateSessionRequest, CreateSessionMessageRequest } from "../types.js";
import { isPlainObject } from "../utils.js";
import { scheduleBackgroundMemoryReview } from "../memory-background-review.js";
import { pendingConversationApprovals } from "../conversation-action-presentation.js";
import { isTaskExecutionRoutePreferenceInput } from "../task-execution-route.js";
import { getProviderConnection, hasVerifiedProviderModel, providerModelVerification } from "../provider-connection-store.js";
import { classifyTurnOutcome, publicTerminalStatusFor } from "../conversation-turn-outcome.js";

export type ReviseDirective =
  | { kind: "add_review_node"; reason: string }
  | { kind: "add_preparation_node"; reason: string; target_index: number | null }
  | { kind: "flatten_parallelism"; reason: string }
  | { kind: "increase_parallelism"; reason: string }
  | { kind: "set_parallelism"; reason: string; target_index: number | null; parallelism: number }
  | { kind: "add_approval_gate"; reason: string; target_index: number | null }
  | { kind: "add_fanout_review_stage"; reason: string };

export function alternativePlanExists(message: SessionMessageRecord): boolean {
  return (
    message.kind === "plan_options_card" &&
    isPlainObject(message.content.alternative)
  );
}

export function isTemplateDeriveBody(value: unknown): value is DeriveTemplateRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("template_id" in value && typeof value.template_id !== "string") {
    return false;
  }
  if ("name" in value && typeof value.name !== "string") {
    return false;
  }
  if ("description" in value && typeof value.description !== "string") {
    return false;
  }
  if ("metadata" in value && !isPlainObject(value.metadata)) {
    return false;
  }
  return true;
}

export async function runBackgroundMemoryReviewFailOpen(
  sessionId: string,
  options: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    trigger?: MemoryReviewTrigger;
    triggerId?: string;
    sourceText?: string;
    sourceMessageId?: string;
  } = {},
): Promise<void> {
  try {
    scheduleBackgroundMemoryReview(sessionId, options);
  } catch {
    // Memory extraction must never invalidate an otherwise completed Conversation turn.
  }
}

export function getPendingConversationApproval(approvalId: string, workspaceId?: string): ApprovalRecord | null {
  return pendingConversationApprovals(undefined, workspaceId).find((approval) => approval.approval_id === approvalId) || null;
}

export function isCreateSessionBody(value: unknown): value is CreateSessionRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("title" in value && value.title !== undefined && typeof value.title !== "string") {
    return false;
  }
  if (
    "initial_message" in value &&
    value.initial_message !== undefined &&
    typeof value.initial_message !== "string"
  ) {
    return false;
  }
  if (
    "created_by" in value &&
    value.created_by !== undefined &&
    typeof value.created_by !== "string"
  ) {
    return false;
  }
  if (
    "provider_connection_id" in value &&
    value.provider_connection_id !== undefined &&
    typeof value.provider_connection_id !== "string"
  ) {
    return false;
  }
  if ("model" in value && value.model !== undefined && typeof value.model !== "string") {
    return false;
  }
  if ("agent_id" in value && value.agent_id !== undefined && typeof value.agent_id !== "string") {
    return false;
  }
  if ("agent_version" in value && value.agent_version !== undefined && (!Number.isInteger(value.agent_version) || Number(value.agent_version) < 1)) {
    return false;
  }
  if ("agent_binding_mode" in value && value.agent_binding_mode !== undefined && value.agent_binding_mode !== "pinned" && value.agent_binding_mode !== "follow_latest") {
    return false;
  }
  if ("execution_route" in value && value.execution_route !== undefined && !isTaskExecutionRoutePreferenceInput(value.execution_route)) {
    return false;
  }
  if (
    "defer_conversation_reply" in value &&
    value.defer_conversation_reply !== undefined &&
    typeof value.defer_conversation_reply !== "boolean"
  ) {
    return false;
  }
  if (
    "autonomy_mode" in value &&
    value.autonomy_mode !== undefined &&
    value.autonomy_mode !== "review_first" &&
    value.autonomy_mode !== "assisted" &&
    value.autonomy_mode !== "autopilot"
  ) {
    return false;
  }
  return true;
}

export function isCreateSessionMessageBody(value: unknown): value is CreateSessionMessageRequest {
  return (
    isPlainObject(value) &&
    typeof value.content === "string" &&
    !!value.content.trim() &&
    (!("provider_connection_id" in value) ||
      value.provider_connection_id === undefined ||
      typeof value.provider_connection_id === "string") &&
    (!("model" in value) || value.model === undefined || typeof value.model === "string") &&
    (!("target_artifact_id" in value) ||
      value.target_artifact_id === undefined ||
      typeof value.target_artifact_id === "string")
  );
}

export type ConversationSelectionValidation =
  | {
      ok: true;
      selection: {
        provider_connection_id: string;
        model: string;
      } | null;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

export function validateConversationSelection(input: {
  provider_connection_id?: string;
  model?: string;
}): ConversationSelectionValidation {
  const requestedConnectionId = input.provider_connection_id?.trim() || null;
  const requestedModel = input.model?.trim() || null;
  if (!requestedConnectionId && !requestedModel) return { ok: true, selection: null };
  if (!requestedConnectionId) {
    return {
      ok: false,
      status: 400,
      code: "provider_connection_required",
      message: "provider_connection_id is required when model is selected.",
    };
  }

  const connection = getProviderConnection(requestedConnectionId);
  if (!connection) {
    return {
      ok: false,
      status: 404,
      code: "provider_connection_not_found",
      message: "Selected Provider Connection was not found.",
    };
  }
  if (connection.status !== "active" || !hasVerifiedProviderModel(connection)) {
    return {
      ok: false,
      status: 409,
      code: "provider_connection_not_ready",
      message: "Selected Provider Connection must be active and verified.",
    };
  }
  const selectedModel = requestedModel || connection.default_model || connection.models[0] || null;
  if (!selectedModel || !connection.models.includes(selectedModel)) {
    return {
      ok: false,
      status: 400,
      code: "provider_model_not_available",
      message: "Selected model is not available on the Provider Connection.",
    };
  }
  if (providerModelVerification(connection, selectedModel)?.status !== "verified") {
    return {
      ok: false,
      status: 409,
      code: "provider_connection_not_ready",
      message: "Selected Provider Connection model must be verified.",
    };
  }
  return {
    ok: true,
    selection: {
      provider_connection_id: connection.connection_id,
      model: selectedModel,
    },
  };
}

export function conversationTurnTerminalStatus(
  result: ConversationStreamTurnResult,
): "completed" | "interrupted" | "blocked" {
  const assistantContract = result.assistantMessage.content?.completion_contract as { status?: unknown; reason?: unknown } | undefined;
  const outcome = classifyTurnOutcome({
    providerEvidencePresent: Boolean(result.providerEvidence),
    providerFinishReason: result.providerEvidence?.finish_reason ||
      (typeof result.assistantMessage.content?.finish_reason === "string"
        ? result.assistantMessage.content.finish_reason
        : null),
    completionContract: result.providerEvidence?.completion_contract || assistantContract || null,
  });
  return publicTerminalStatusFor(outcome);
}

export function conversationTurnTerminalMessage(
  result: ConversationStreamTurnResult,
  status: "interrupted" | "blocked",
): string {
  const contract = result.providerEvidence?.completion_contract ||
    result.assistantMessage.content?.completion_contract as { reason?: unknown } | undefined;
  const reason = typeof contract?.reason === "string" ? contract.reason.trim() : "";
  if (reason) return reason;
  return status === "blocked"
    ? "The response is blocked and needs user action before it can continue."
    : "The model response was interrupted. Completed progress was saved.";
}

export const PLANNING_CONTRACT_FAILURE_CODES = new Set([
  "conversation_required_tool_unsatisfied",
  "conversation_required_tool_not_allowed",
  "conversation_dag_proposal_required",
]);

export function isPlanningContractFailure(checkpoint: { status?: unknown; last_error_code?: unknown } | null | undefined): boolean {
  return checkpoint?.status === "failed" &&
    PLANNING_CONTRACT_FAILURE_CODES.has(String(checkpoint.last_error_code || ""));
}

/** A reply is still adding to this Change Set (docs/146 U-24). */
export const CHANGE_SET_UPDATING_RESPONSE = Object.freeze({
  code: "workspace_change_set_updating",
  message: "My Mate is still working on these files. Apply or reject them when this reply finishes.",
});
