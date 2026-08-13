import { createHash } from "node:crypto";
import path from "node:path";
import { CONVERSATION_ACTIONS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  ConversationActionRecord,
  ConversationActionRiskLevel,
} from "./types.js";
import type { CapabilityExecutor } from "./capability-registry.js";
import {
  ensureDir,
  generateConversationActionId,
  nowIso,
  writeJsonAtomic,
} from "./utils.js";

function sessionDir(sessionId: string): string {
  return path.join(CONVERSATION_ACTIONS_DIR, encodeURIComponent(sessionId));
}

function actionPath(sessionId: string, actionId: string): string {
  return path.join(sessionDir(sessionId), `${encodeURIComponent(actionId)}.json`);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableValue(child)]),
  );
}

export function conversationActionArgumentsDigest(args: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(stableValue(args))).digest("hex");
}

export function saveConversationAction(action: ConversationActionRecord): ConversationActionRecord {
  ensureDir(sessionDir(action.session_id));
  writeJsonAtomic(actionPath(action.session_id, action.action_id), action);
  return action;
}

function normalizeConversationAction(action: ConversationActionRecord): ConversationActionRecord {
  return {
    ...action,
    turn_request_id: typeof action.turn_request_id === "string" && action.turn_request_id.trim()
      ? action.turn_request_id.trim()
      : null,
    idempotency_key: typeof action.idempotency_key === "string" && action.idempotency_key.trim()
      ? action.idempotency_key.trim()
      : null,
    approval_request: action.approval_request && action.approval_request.type === "capability.approve"
      ? action.approval_request
      : null,
  };
}

export function getConversationAction(sessionId: string, actionId: string): ConversationActionRecord | null {
  const storage = getJsonStorageBackend();
  const file = actionPath(sessionId, actionId);
  return storage.exists(file) ? normalizeConversationAction(storage.readJson<ConversationActionRecord>(file)) : null;
}

export function findConversationActionByIdempotencyKey(
  sessionId: string,
  toolName: string,
  idempotencyKey: string,
  excludeActionId?: string,
): ConversationActionRecord | null {
  const normalized = idempotencyKey.trim();
  if (!normalized) return null;
  return listConversationActions(sessionId)
    .reverse()
    .find((action) => action.action_id !== excludeActionId && action.tool_name === toolName && action.idempotency_key === normalized) || null;
}

export function findSucceededConversationActionByDigest(input: {
  sessionId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  allowedActionIds: Iterable<string>;
}): ConversationActionRecord | null {
  const allowed = new Set(input.allowedActionIds);
  if (!allowed.size) return null;
  const digest = conversationActionArgumentsDigest(input.arguments);
  return listConversationActions(input.sessionId)
    .reverse()
    .find((action) =>
      allowed.has(action.action_id) &&
      action.tool_name === input.toolName &&
      action.arguments_digest === digest &&
      action.status === "succeeded" &&
      action.result !== null
    ) || null;
}

export function createConversationAction(input: {
  workspaceId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  turnRequestId?: string | null;
  arguments: Record<string, unknown>;
  idempotencyKey?: string | null;
  riskLevel: ConversationActionRiskLevel;
  executor?: Exclude<CapabilityExecutor, "worker"> | "runtime-worker";
}): ConversationActionRecord {
  const timestamp = nowIso();
  return saveConversationAction({
    action_id: generateConversationActionId(),
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    tool_call_id: input.toolCallId,
    tool_name: input.toolName,
    turn_request_id: input.turnRequestId?.trim() || null,
    arguments: input.arguments,
    idempotency_key: input.idempotencyKey?.trim() || null,
    arguments_digest: conversationActionArgumentsDigest(input.arguments),
    risk_level: input.riskLevel,
    executor: input.executor || "control-plane",
    status: "running",
    approval_id: null,
    result: null,
    error_code: null,
    created_at: timestamp,
    started_at: timestamp,
    completed_at: null,
    updated_at: timestamp,
  });
}

export function completeConversationAction(input: {
  action: ConversationActionRecord;
  result: Record<string, unknown>;
  errorCode?: string | null;
}): ConversationActionRecord {
  const timestamp = nowIso();
  return saveConversationAction({
    ...input.action,
    status: input.errorCode ? "failed" : "succeeded",
    result: input.result,
    error_code: input.errorCode || null,
    completed_at: timestamp,
    updated_at: timestamp,
  });
}

export function markConversationActionPendingApproval(
  action: ConversationActionRecord,
  approvalRequest?: NonNullable<ConversationActionRecord["approval_request"]>,
): ConversationActionRecord {
  return saveConversationAction({
    ...action,
    status: "pending_approval",
    approval_id: action.approval_id || `conversation_${action.action_id}`,
    approval_request: approvalRequest || action.approval_request || null,
    updated_at: nowIso(),
  });
}

export function markConversationActionApproved(
  action: ConversationActionRecord,
): ConversationActionRecord {
  return saveConversationAction({
    ...action,
    status: "running",
    result: { approved: true, desktop_attested: true },
    updated_at: nowIso(),
  });
}

export function listConversationActions(sessionId: string): ConversationActionRecord[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(sessionDir(sessionId))
    .map((file) => normalizeConversationAction(storage.readJson<ConversationActionRecord>(file)))
    .sort((left, right) => left.created_at.localeCompare(right.created_at));
}
