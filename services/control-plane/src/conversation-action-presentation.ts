import { createHash } from "node:crypto";
import { getSession, listSessions } from "./session-store.js";
import { listConversationActions, listConversationActionsByStatuses } from "./conversation-action-store.js";
import { getConversationCodingTransaction } from "./conversation-coding-workspace.js";
import { listPrimaryConversationCodingTransactionsWithUnknownOperations } from "./relational/conversation/primary-store.js";
import type { ApprovalRecord, SessionRecord, ConversationActionRecord } from "./types.js";

const CONVERSATION_ACTION_SECRET_KEY = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

export function publicConversationActionValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (typeof value === "string") {
    const safe = value
      .replace(/(https?:\/\/)[^\s/@]+@/giu, "$1[redacted]@")
      .replace(/\bBearer\s+[a-z0-9._~+\/-]+=*/giu, "Bearer [redacted]")
      .replace(/(\b(?:api[_-]?key|password|secret|(?:access[_-]?)?token|authorization|credential)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&;]+)/giu, "$1[redacted]")
      .replace(/(--(?:api[_-]?key|password|secret|(?:access[_-]?)?token|authorization|credential)\s+)("[^"]*"|'[^']*'|[^\s&;]+)/giu, "$1[redacted]");
    return safe.length > 12_000 ? `${safe.slice(0, 12_000)}\n[truncated]` : safe;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => publicConversationActionValue(item, depth + 1));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
    key,
    CONVERSATION_ACTION_SECRET_KEY.test(key) ? "[redacted]" : publicConversationActionValue(child, depth + 1),
  ]));
}

export function publicConversationAction(action: ConversationActionRecord): ConversationActionRecord {
  const { human_continuation: _continuation, human_review_job: _job, ...presentation } = action;
  return {
    ...presentation,
    ...(action.human_input ? { human_input: publicConversationActionValue(action.human_input) as ConversationActionRecord["human_input"] } : {}),
    arguments: publicConversationActionValue(action.arguments) as Record<string, unknown>,
    approval_request: action.approval_request
      ? { ...action.approval_request, arguments: publicConversationActionValue(action.approval_request.arguments) as Record<string, unknown> }
      : null,
    result: action.result ? publicConversationActionValue(action.result) as Record<string, unknown> : null,
  };
}

function mapPendingConversationApproval(session: SessionRecord, action: ConversationActionRecord): ApprovalRecord {
  return {
    approval_id: action.approval_id || `conversation_${action.action_id}`,
    run_id: session.latest_run_id || `session:${session.session_id}`,
    node_run_id: null,
    kind: action.tool_name === "workspace_run_command" && action.arguments.network === "public"
      ? "Public network access"
      : action.tool_name === "presentation_create"
        ? "Presentation generation"
        : action.tool_name === "document_create"
          ? "Document generation"
          : action.tool_name === "spreadsheet_create"
            ? "Spreadsheet generation"
            : action.tool_name === "pdf_create"
              ? "PDF generation"
              : "Conversation capability",
    status: "pending",
    summary: action.tool_name === "workspace_run_command" && action.arguments.network === "public"
      ? "Allow this task to use public network access for one sandbox command."
      : action.tool_name === "presentation_create"
        ? "Allow the Presentation Worker to render and validate this PPTX."
        : action.tool_name === "document_create"
          ? "Allow the Artifact Worker to render and validate this DOCX."
          : action.tool_name === "spreadsheet_create"
            ? "Allow the Artifact Worker to render and validate this XLSX."
            : action.tool_name === "pdf_create"
              ? "Allow the Artifact Worker to render and validate this PDF."
              : `Allow ${action.approval_request?.capability_id || action.tool_name} for this task.`,
    requested_at: action.updated_at,
    resolved_at: null,
    gate_id: null,
    source: "conversation_action",
    session_id: session.session_id,
    action_id: action.action_id,
    desktop_required: true,
    capability_id: action.approval_request?.capability_id || action.tool_name,
    executor: action.approval_request?.executor || "worker",
    risk_level: action.approval_request?.risk_level || action.risk_level,
    arguments: publicConversationActionValue(action.approval_request?.arguments || {}) as Record<string, unknown>,
  };
}

export function pendingConversationApprovals(sessionId?: string, workspaceId?: string): ApprovalRecord[] {
  if (!sessionId) {
    const relationalPending = listConversationActionsByStatuses(["pending_approval"]);
    if (relationalPending !== undefined) {
      const sessionCache = new Map<string, SessionRecord | null>();
      const getCachedSession = (id: string): SessionRecord | null => {
        if (!sessionCache.has(id)) sessionCache.set(id, getSession(id));
        return sessionCache.get(id) ?? null;
      };
      return relationalPending
        .filter((action) =>
          action.status === "pending_approval" &&
          action.approval_request?.type === "capability.approve" &&
          (!workspaceId || action.workspace_id === workspaceId),
        )
        .flatMap((action) => {
          const session = getCachedSession(action.session_id);
          if (!session || (workspaceId && (session.workspace_id || "default") !== workspaceId)) return [];
          return [mapPendingConversationApproval(session, action)];
        })
        .sort((left, right) => right.requested_at.localeCompare(left.requested_at));
    }
  }

  const sessions = (sessionId
    ? [getSession(sessionId)].filter((item): item is SessionRecord => item !== null)
    : listSessions())
    .filter((session) => !workspaceId || (session.workspace_id || "default") === workspaceId);
  return sessions.flatMap((session) => listConversationActions(session.session_id)
    .filter((action) =>
      action.status === "pending_approval" &&
      action.approval_request?.type === "capability.approve" &&
      (!workspaceId || action.workspace_id === workspaceId),
    )
    .map((action): ApprovalRecord => mapPendingConversationApproval(session, action)))
    .sort((left, right) => right.requested_at.localeCompare(left.requested_at));
}

function mapUnknownActionApproval(session: SessionRecord, action: ConversationActionRecord): ApprovalRecord {
  return {
    approval_id: `reconcile_conversation_${action.action_id}`,
    run_id: session.latest_run_id || `session:${session.session_id}`,
    node_run_id: null,
    kind: "Unknown Conversation Action outcome",
    status: "pending",
    summary: `Reconcile the unknown outcome of ${action.tool_name} before any idempotent retry.`,
    requested_at: action.updated_at,
    resolved_at: null,
    gate_id: null,
    source: "conversation_action",
    session_id: session.session_id,
    action_id: action.action_id,
    desktop_required: false,
    capability_id: action.tool_name,
    executor: action.executor === "runtime-worker" ? "worker" : action.executor === "mcp" ? "mcp" : null,
    risk_level: action.risk_level,
    arguments: publicConversationActionValue(action.arguments) as Record<string, unknown>,
    reconciliation_type: "conversation_action",
    idempotency_key: action.idempotency_key,
  };
}

export function pendingReconciliationApprovals(workspaceId: string): ApprovalRecord[] {
  const items: ApprovalRecord[] = [];
  const relationalActions = listConversationActionsByStatuses(["unknown", "running"]);
  const relationalTransactions = listPrimaryConversationCodingTransactionsWithUnknownOperations(workspaceId);
  if (relationalActions !== undefined && relationalTransactions !== undefined) {
    const sessionCache = new Map<string, SessionRecord | null>();
    const getCachedSession = (id: string): SessionRecord | null => {
      if (!sessionCache.has(id)) sessionCache.set(id, getSession(id));
      return sessionCache.get(id) ?? null;
    };
    for (const action of relationalActions) {
      if (action.status !== "unknown") continue;
      const session = getCachedSession(action.session_id);
      if (!session || (session.workspace_id || "default") !== workspaceId) continue;
      items.push(mapUnknownActionApproval(session, action));
    }
    for (const transaction of relationalTransactions) {
      const session = getCachedSession(transaction.session_id);
      if (!session || (session.workspace_id || "default") !== workspaceId) continue;
      for (const entry of transaction.operation_ledger || []) {
        if (entry.status !== "unknown") continue;
        const digest = createHash("sha256").update(`${session.session_id}:${entry.idempotency_key}`).digest("hex").slice(0, 24);
        items.push({
          approval_id: `reconcile_workspace_${digest}`,
          run_id: session.latest_run_id || `session:${session.session_id}`,
          node_run_id: null,
          kind: "Unknown Workspace operation outcome",
          status: "pending",
          summary: `Reconcile the unknown Workspace ${entry.kind} before retrying ${entry.idempotency_key}.`,
          requested_at: entry.created_at,
          resolved_at: null,
          gate_id: null,
          source: "conversation_action",
          session_id: session.session_id,
          action_id: null,
          desktop_required: false,
          capability_id: `workspace_${entry.kind}`,
          executor: null,
          risk_level: "T2",
          arguments: { idempotency_key: entry.idempotency_key, kind: entry.kind },
          reconciliation_type: "workspace_operation",
          transaction_id: transaction.transaction_id,
          idempotency_key: entry.idempotency_key,
        });
      }
    }
    return items.sort((left, right) => right.requested_at.localeCompare(left.requested_at));
  }
  for (const session of listSessions().filter((candidate) => (candidate.workspace_id || "default") === workspaceId)) {
    for (const action of listConversationActions(session.session_id).filter((candidate) => candidate.status === "unknown")) {
      items.push(mapUnknownActionApproval(session, action));
    }
    const transaction = getConversationCodingTransaction(session.session_id);
    if (!transaction) continue;
    for (const entry of transaction?.operation_ledger || []) {
      if (entry.status !== "unknown") continue;
      const digest = createHash("sha256").update(`${session.session_id}:${entry.idempotency_key}`).digest("hex").slice(0, 24);
      items.push({
        approval_id: `reconcile_workspace_${digest}`,
        run_id: session.latest_run_id || `session:${session.session_id}`,
        node_run_id: null,
        kind: "Unknown Workspace operation outcome",
        status: "pending",
        summary: `Reconcile the unknown Workspace ${entry.kind} before retrying ${entry.idempotency_key}.`,
        requested_at: entry.created_at,
        resolved_at: null,
        gate_id: null,
        source: "conversation_action",
        session_id: session.session_id,
        action_id: null,
        desktop_required: false,
        capability_id: `workspace_${entry.kind}`,
        executor: null,
        risk_level: "T2",
        arguments: { idempotency_key: entry.idempotency_key, kind: entry.kind },
        reconciliation_type: "workspace_operation",
        transaction_id: transaction.transaction_id,
        idempotency_key: entry.idempotency_key,
      });
    }
  }
  return items.sort((left, right) => right.requested_at.localeCompare(left.requested_at));
}
