import { createHash } from "node:crypto";
import { recordSessionLifecycleMarker } from "./lifecycle-tracing.js";
import path from "node:path";
import { CONVERSATION_ACTIONS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  ConversationActionRecord,
  ConversationActionRiskLevel,
  WorkspaceBindingRecord,
} from "./types.js";
import { getCapabilityRegistry, isCheckpointReusableReadOnlyTool, type CapabilityExecutor, type ToolExecutionPolicy } from "./capability-registry.js";
import {
  ensureDir,
  generateConversationActionId,
  nowIso,
  writeJsonAtomic,
} from "./utils.js";
import {
  listPrimaryConversationActions,
  listPrimaryConversationActionsByStatuses,
  readPrimaryConversationAction,
  writePrimaryConversationAction,
} from "./relational/conversation/primary-store.js";

// A running action is only retryable while this process still owns it. If a
// process restarts, the side effect may have happened before its receipt was
// persisted, so the durable record must be treated as unknown.
const activeConversationActionIds = new Set<string>();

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
  if (action.status !== "running" && action.status !== "pending_approval") activeConversationActionIds.delete(action.action_id);
  ensureDir(sessionDir(action.session_id));
  if (!writePrimaryConversationAction(action)) {
    const relational = readPrimaryConversationAction(action.session_id, action.action_id);
    if (relational !== undefined) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_ACTION_WRITE_FAILED");
  }
  writeJsonAtomic(actionPath(action.session_id, action.action_id), action);
  return action;
}

function normalizeConversationAction(action: ConversationActionRecord): ConversationActionRecord {
  const resultFailed = action.status === "succeeded" && (action.result?.ok === false || action.result?.isError === true);
  const normalizedStatus = action.status === "running" && !activeConversationActionIds.has(action.action_id)
    ? "unknown"
    : resultFailed ? "failed" : action.status;
  return {
    ...action,
    status: normalizedStatus,
    error_code: resultFailed ? action.error_code || String(action.result?.error_code || action.result?.code || "tool_result_failed") : action.error_code,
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
  const relational = readPrimaryConversationAction(sessionId, actionId);
  if (relational !== undefined) return relational ? normalizeConversationAction(relational) : null;
  const storage = getJsonStorageBackend();
  const file = actionPath(sessionId, actionId);
  return storage.exists(file) ? normalizeConversationAction(storage.readJson<ConversationActionRecord>(file)) : null;
}

export function listConversationActionsByStatuses(statuses: readonly string[]): ConversationActionRecord[] | undefined {
  const relational = listPrimaryConversationActionsByStatuses(statuses);
  if (relational === undefined) return undefined;
  return relational.map(normalizeConversationAction);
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
    .find((action) => action.action_id !== excludeActionId && !action.idempotency_source_action_id &&
      action.tool_name === toolName && action.idempotency_key === normalized) || null;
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
      action.result !== null && action.result.ok !== false && action.result.isError !== true &&
      (!action.recovery_policy || action.recovery_policy.side_effects === "none")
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
  executionPolicy?: ToolExecutionPolicy | null;
  checkpointReadOnly?: boolean;
  idempotencySourceActionId?: string | null;
}): ConversationActionRecord {
  const timestamp = nowIso();
  const policy = input.executionPolicy === undefined
    ? getCapabilityRegistry().toolExecutionPolicy(input.toolName, input.workspaceId)
    : input.executionPolicy;
  const checkpointReadOnly = input.checkpointReadOnly ?? isCheckpointReusableReadOnlyTool(input.toolName, input.workspaceId);
  const sideEffects = policy?.side_effects || (checkpointReadOnly ? "none" : "unknown");
  const action = saveConversationAction({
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
    recovery_policy: {
      side_effects: sideEffects,
      max_attempts: sideEffects === "none" ? policy?.max_attempts || 1 : 1,
      retryable_error_codes: sideEffects === "none" ? [...(policy?.retryable_error_codes || [])] : [],
      replay: checkpointReadOnly && sideEffects === "none"
        ? "checkpoint_read"
        : policy?.idempotency_required ? "idempotent_result" : "reconcile",
    },
    idempotency_source_action_id: input.idempotencySourceActionId || null,
    created_at: timestamp,
    started_at: timestamp,
    completed_at: null,
    updated_at: timestamp,
  });
  activeConversationActionIds.add(action.action_id);
  return action;
}

export function completeConversationAction(input: {
  action: ConversationActionRecord;
  result: Record<string, unknown>;
  errorCode?: string | null;
  failed?: boolean;
}): ConversationActionRecord {
  const timestamp = nowIso();
  const resultFailed = input.failed === true || input.result.ok === false || input.result.isError === true;
  const errorCode = input.errorCode || (resultFailed
    ? String(input.result.error_code || input.result.code || "tool_result_failed")
    : null);
  const completed = saveConversationAction({
    ...input.action,
    status: errorCode ? "failed" : "succeeded",
    result: input.result,
    error_code: errorCode,
    completed_at: timestamp,
    updated_at: timestamp,
  });
  activeConversationActionIds.delete(input.action.action_id);
  if (input.action.status === "pending_approval") recordSessionLifecycleMarker(completed.workspace_id, completed.session_id, "my_mate.approval.resolved", {
    "my_mate.action_id": completed.action_id, "my_mate.outcome": completed.status,
    "my_mate.wait_duration_ms": Math.max(0, Date.parse(timestamp) - Date.parse(input.action.updated_at)),
  });
  return completed;
}

export function markConversationActionPendingApproval(
  action: ConversationActionRecord,
  approvalRequest?: NonNullable<ConversationActionRecord["approval_request"]>,
): ConversationActionRecord {
  const pending = saveConversationAction({
    ...action,
    status: "pending_approval",
    approval_id: action.approval_id || `conversation_${action.action_id}`,
    approval_request: approvalRequest || action.approval_request || null,
    updated_at: nowIso(),
  });
  recordSessionLifecycleMarker(pending.workspace_id, pending.session_id, "my_mate.approval.opened", {
    "my_mate.action_id": pending.action_id, "my_mate.outcome": "pending_approval",
  });
  return pending;
}

export function claimPendingConversationAction(action: ConversationActionRecord): ConversationActionRecord | null {
  if (action.status !== "pending_approval" || action.result?.approved === true || activeConversationActionIds.has(action.action_id)) return null;
  activeConversationActionIds.add(action.action_id);
  return action;
}

export function markConversationActionApproved(
  action: ConversationActionRecord,
): ConversationActionRecord {
  const approved = saveConversationAction({
    ...action,
    status: "running",
    result: { approved: true, desktop_attested: true },
    updated_at: nowIso(),
  });
  recordSessionLifecycleMarker(approved.workspace_id, approved.session_id, "my_mate.approval.resolved", {
    "my_mate.action_id": approved.action_id, "my_mate.outcome": "approved",
    "my_mate.wait_duration_ms": Math.max(0, Date.parse(approved.updated_at) - Date.parse(action.updated_at)),
  });
  return approved;
}

export function authorizeArtifactActionForWorkspace(action: ConversationActionRecord, binding: WorkspaceBindingRecord): ConversationActionRecord {
  if (!["artifact_worker_run", "pdf_create", "document_create", "spreadsheet_create", "presentation_create"].includes(action.tool_name) ||
    binding.workspace_id !== action.workspace_id || binding.status !== "active" || binding.access !== "sandbox-write" ||
    binding.expires_at && Date.parse(binding.expires_at) <= Date.now()) {
    throw Object.assign(new Error("Artifact generation requires an active Task sandbox-write grant."), { code: "workspace_write_not_authorized" });
  }
  return saveConversationAction({ ...action, status: "running", workspace_authorization: { binding_id: binding.binding_id, owner_session_id: binding.session_id },
    result: { approved: true, authorization_source: "task_workspace",
    workspace_binding_id: binding.binding_id, workspace_owner_session_id: binding.session_id }, updated_at: nowIso() });
}

/** Resolve a recovered side-effect whose external outcome was unknown. */
export function reconcileConversationAction(input: {
  action: ConversationActionRecord;
  outcome: "succeeded" | "failed" | "retry";
  response?: Record<string, unknown>;
}): ConversationActionRecord {
  if (input.action.status !== "unknown") {
    throw Object.assign(new Error("Conversation Action is not awaiting reconciliation."), {
      code: "conversation_action_not_unknown",
    });
  }
  const response = input.response || {};
  return saveConversationAction({
    ...input.action,
    status: input.outcome === "succeeded" ? "succeeded" : "failed",
    result: {
      ...(input.action.result || {}),
      reconciliation: {
        outcome: input.outcome,
        response,
        reconciled_at: nowIso(),
      },
    },
    error_code: input.outcome === "succeeded" ? null : "conversation_action_reconciled_failed",
    retryable: input.outcome === "retry" || input.outcome === "failed",
    completed_at: nowIso(),
    updated_at: nowIso(),
  });
}

// Context snapshots use the Action store for authorized paging but are not tool executions.
// Keep them out of tool budgets, completion evidence, and public action timelines.
function isToolExecution(action: ConversationActionRecord): boolean {
  return action.tool_name !== "context_compaction" || action.result?.kind !== "conversation_loop_context_snapshot";
}

export function listConversationActions(sessionId: string): ConversationActionRecord[] {
  const relational = listPrimaryConversationActions(sessionId);
  if (relational !== undefined) return relational.map(normalizeConversationAction).filter(isToolExecution);
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(sessionDir(sessionId))
    .map((file) => normalizeConversationAction(storage.readJson<ConversationActionRecord>(file))).filter(isToolExecution)
    .sort((left, right) => left.created_at.localeCompare(right.created_at));
}

export function listRecentConversationActions(
  sessionId: string,
  limit = 100,
): ConversationActionRecord[] {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const relational = listPrimaryConversationActions(sessionId, boundedLimit);
  const storage = getJsonStorageBackend();
  const actions = (relational !== undefined ? relational : storage
    .listJsonFilesPage(sessionDir(sessionId), { descending: true, limit: boundedLimit })
    .map((file) => storage.readJson<ConversationActionRecord>(file)))
    .map(normalizeConversationAction);
  // A limited page containing internal snapshots is incomplete as a tool page.
  // Reuse the canonical filtered listing only for that case.
  if (actions.some((action) => !isToolExecution(action))) return listConversationActions(sessionId).slice(-boundedLimit);
  actions.sort((left, right) => left.created_at.localeCompare(right.created_at));
  return actions;
}
