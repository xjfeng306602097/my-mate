import { getApproval, listApprovals, saveApproval } from "../approval-store.js";
import { requestConversationTurnCancellation } from "../conversation-turn-lease-store.js";
import { runWithSystemWorkspaceContext } from "../request-security.js";
import { createSession, getSession, saveSession } from "../session-store.js";
import type { ApprovalRecord, SessionMessageRecord, SessionRecord } from "../types.js";
import { nowIso } from "../utils.js";
import type {
  ImApprovalCardPayload,
  ImApprovalDecision,
  ImBridgeCallbacks,
  ImDeliverableItem,
  ImDeliverableSummary,
  ImDispatchMessageResult,
  ImPendingApproval,
  ImPlatform,
  ImSessionStatusSnapshot,
} from "./im-types.js";

const TERMINAL_SESSION_STATUSES = new Set<SessionRecord["status"]>([
  "completed",
  "failed",
  "cancelled",
]);

export interface ImTurnPendingApproval {
  approval_id: string;
  session_id?: string | null;
  title?: string;
  kind?: string;
  tool_name?: string;
  capability_id?: string | null;
  risk_level?: string | null;
  summary: string;
  details?: Record<string, string>;
  requested_at?: string;
}

export interface ImTurnDeliverablesInput {
  session_id?: string;
  title?: string;
  status?: ImDeliverableSummary["status"];
  summary?: string;
  items?: ImDeliverableItem[];
  deliverables?: ImDeliverableItem[];
  completed_at?: string;
}

export interface ImRunSessionTurnInput {
  workspaceId: string;
  sessionId: string;
  content: string;
  platform: ImPlatform;
  externalUserId: string;
  chatId?: string;
  messageId?: string;
}

export interface ImRunSessionTurnResult {
  replyText: string;
  sessionId?: string;
  pendingApproval?: ImTurnPendingApproval | null;
  deliverables?: ImTurnDeliverablesInput | ImDeliverableItem[] | null;
}

export interface ImInterruptSessionResult {
  ok: boolean;
  interrupted?: boolean;
  message?: string;
}

export interface ImStreamSessionTurnFn {
  (input: {
    sessionId: string;
    content?: string;
    turnRequestId?: string;
    onDelta: (text: string) => void | Promise<void>;
    onReasoningDelta?: (text: string) => void | Promise<void>;
  }): Promise<{
    session: SessionRecord;
    assistantMessage: SessionMessageRecord;
  }>;
}

export interface ControlPlaneImWiringDeps {
  runSessionTurn?: (input: ImRunSessionTurnInput) => Promise<ImRunSessionTurnResult>;
  streamSessionConversationTurn?: ImStreamSessionTurnFn;
  interruptSession?: (
    sessionId: string,
    context?: { workspaceId: string; externalUserId: string },
  ) => Promise<ImInterruptSessionResult | boolean | void> | ImInterruptSessionResult | boolean | void;
  onApprovalResolved?: (
    record: ApprovalRecord,
    decision: ImApprovalDecision,
    context: {
      workspaceId: string;
      externalUserId: string;
      platform: ImPlatform;
      reason?: string;
    },
  ) => Promise<void> | void;
  now?: () => string;
}

function extractAssistantReplyText(message: SessionMessageRecord, streamedText: string): string {
  const content = message.content;
  if (content && typeof content === "object") {
    for (const key of ["text", "message", "summary", "answer"] as const) {
      const value = content[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return streamedText.trim();
}

function normalizeWorkspaceId(workspaceId?: string): string {
  const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
  return trimmed || "default";
}

function createPersistedImSession(input: {
  workspaceId: string;
  platform: ImPlatform;
  externalUserId: string;
  chatId?: string;
  title?: string;
  now: () => string;
}): SessionRecord {
  const cleanTitle = input.title?.trim() || `IM Task (${input.platform})`;
  const created = createSession({
    workspace_id: input.workspaceId,
    title: cleanTitle,
    created_by: `im:${input.platform}:${input.externalUserId}`,
  });
  const chatId = input.chatId?.trim();
  return saveSession({
    ...created,
    updated_at: input.now(),
    metadata: {
      ...created.metadata,
      source: "im",
      im_platform: input.platform,
      im_external_user_id: input.externalUserId,
      ...(chatId ? { im_chat_id: chatId } : {}),
    },
  });
}

function approvalMatchesSession(
  item: ApprovalRecord,
  sessionId: string,
  session: SessionRecord | null,
): boolean {
  if (item.session_id && item.session_id === sessionId) return true;
  if (!session) return false;
  if (session.latest_run_id && item.run_id === session.latest_run_id) return true;
  if (Array.isArray(session.active_run_ids) && session.active_run_ids.includes(item.run_id)) {
    return true;
  }
  return false;
}

function mapApprovalToImPending(
  item: ApprovalRecord,
  matchedSessionId?: string,
): ImPendingApproval {
  const resolvedSessionId = item.session_id || matchedSessionId || undefined;
  return {
    approval_id: item.approval_id,
    ...(resolvedSessionId ? { session_id: resolvedSessionId } : {}),
    title: item.kind || "Approval",
    ...(item.capability_id ? { tool_name: item.capability_id } : {}),
    ...(item.risk_level ? { risk_level: item.risk_level } : {}),
    summary: item.summary || item.approval_id,
    created_at: item.requested_at,
  };
}

function markSessionStoppedIfActive(
  session: SessionRecord,
  externalUserId: string,
  now: () => string,
): { transitioned: boolean; status: SessionRecord["status"] } {
  if (TERMINAL_SESSION_STATUSES.has(session.status)) {
    return { transitioned: false, status: session.status };
  }
  const timestamp = now();
  const saved = saveSession({
    ...session,
    status: "cancelled",
    updated_at: timestamp,
    metadata: {
      ...session.metadata,
      stopped_by_im_user_id: externalUserId,
      stopped_at: timestamp,
    },
  });
  return { transitioned: true, status: saved.status };
}

function buildApprovalCard(
  pending: ImTurnPendingApproval | null | undefined,
  sessionId: string,
  now: () => string,
): ImApprovalCardPayload | undefined {
  if (!pending || !pending.approval_id) return undefined;
  const toolName = pending.tool_name?.trim() || pending.capability_id?.trim() || undefined;
  const title = pending.title?.trim() || pending.kind?.trim() || toolName || "Approval required";
  const riskLevel = typeof pending.risk_level === "string" && pending.risk_level.trim()
    ? pending.risk_level.trim()
    : undefined;
  return {
    approval_id: pending.approval_id,
    session_id: pending.session_id?.trim() || sessionId,
    title,
    ...(toolName ? { tool_name: toolName } : {}),
    ...(riskLevel ? { risk_level: riskLevel } : {}),
    summary: pending.summary || title,
    ...(pending.details ? { details: pending.details } : {}),
    requested_at: pending.requested_at || now(),
  };
}

function buildDeliverableSummary(
  raw: ImTurnDeliverablesInput | ImDeliverableItem[] | null | undefined,
  context: {
    sessionId: string;
    sessionTitle: string;
    replyText: string;
    hasPendingApproval: boolean;
    now: () => string;
  },
): ImDeliverableSummary | undefined {
  if (!raw) return undefined;

  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined;
    return {
      session_id: context.sessionId,
      title: context.sessionTitle || "Task deliverables",
      status: context.hasPendingApproval ? "waiting_approval" : "completed",
      summary: context.replyText.trim() || `Generated ${raw.length} deliverable(s).`,
      deliverables: raw,
      completed_at: context.now(),
    };
  }

  const items = raw.deliverables ?? raw.items;
  const hasItems = Array.isArray(items) && items.length > 0;
  const title = raw.title?.trim() || "";
  const summary = raw.summary?.trim() || "";
  if (!hasItems && !title && !summary) return undefined;

  return {
    session_id: raw.session_id?.trim() || context.sessionId,
    title: title || context.sessionTitle || "Task deliverables",
    status: raw.status || (context.hasPendingApproval ? "waiting_approval" : "completed"),
    summary: summary || context.replyText.trim() || "Task deliverables ready.",
    ...(hasItems ? { deliverables: items } : {}),
    completed_at: raw.completed_at || context.now(),
  };
}

function isInterruptResultObject(value: unknown): value is ImInterruptSessionResult {
  return typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean";
}

export function createControlPlaneImCallbacks(
  deps: ControlPlaneImWiringDeps = {},
): Required<ImBridgeCallbacks> {
  const now = deps.now ?? nowIso;

  return {
    onCreateSession: async ({ workspace_id, platform, external_user_id, chat_id, title }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, () => {
        const saved = createPersistedImSession({
          workspaceId,
          platform,
          externalUserId: external_user_id,
          chatId: chat_id,
          title,
          now,
        });
        return {
          session_id: saved.session_id,
          title: saved.title,
        };
      });
    },

    onGetSessionStatus: async ({ workspace_id, session_id }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, (): ImSessionStatusSnapshot | null => {
        const session = getSession(session_id);
        if (!session) return null;
        const pendingApprovals = listApprovals("pending").filter((item) =>
          approvalMatchesSession(item, session.session_id, session),
        );
        const summary = session.current_plan_summary || session.current_goal || undefined;
        return {
          session_id: session.session_id,
          title: session.title,
          status: session.status,
          pending_approvals: pendingApprovals.length,
          ...(summary ? { summary } : {}),
          updated_at: session.updated_at,
        };
      });
    },

    onStopSession: async ({ workspace_id, session_id, external_user_id }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, async () => {
        const session = getSession(session_id);
        if (!session) {
          return {
            ok: false,
            message: `Session ${session_id} not found.`,
          };
        }

        if (deps.interruptSession) {
          const outcome = await deps.interruptSession(session_id, {
            workspaceId,
            externalUserId: external_user_id,
          });
          if (isInterruptResultObject(outcome)) {
            if (!outcome.ok) {
              return {
                ok: false,
                message: outcome.message || `Could not stop session ${session_id}.`,
              };
            }
            if (outcome.interrupted === false) {
              const stopped = markSessionStoppedIfActive(session, external_user_id, now);
              return {
                ok: true,
                message: outcome.message || (stopped.transitioned
                  ? `Session ${session_id} was idle and is now stopped.`
                  : `Session ${session_id} is already ${stopped.status}.`),
              };
            }
            return {
              ok: true,
              message: outcome.message || `Stopped session ${session_id}.`,
            };
          }
          if (outcome === false) {
            const stopped = markSessionStoppedIfActive(session, external_user_id, now);
            return {
              ok: true,
              message: stopped.transitioned
                ? `Session ${session_id} was idle and is now stopped.`
                : `Session ${session_id} is already ${stopped.status}.`,
            };
          }
          return {
            ok: true,
            message: `Stopped session ${session_id}.`,
          };
        }

        const cancelledLease = requestConversationTurnCancellation({
          workspaceId,
          sessionId: session_id,
          reason: `Stopped via IM by ${external_user_id}`,
        });
        if (cancelledLease) {
          return {
            ok: true,
            message: `Stop requested for active session ${session_id}.`,
          };
        }

        const stopped = markSessionStoppedIfActive(session, external_user_id, now);
        return {
          ok: true,
          message: stopped.transitioned
            ? `Stopped session ${session_id}.`
            : `Session ${session_id} is already ${stopped.status}.`,
        };
      });
    },

    onDispatchMessage: async ({
      workspace_id,
      platform,
      session_id,
      external_user_id,
      chat_id,
      text,
      message_id,
    }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, async (): Promise<ImDispatchMessageResult> => {
        let session = session_id ? getSession(session_id) : null;
        if (!session) {
          session = createPersistedImSession({
            workspaceId,
            platform,
            externalUserId: external_user_id,
            chatId: chat_id,
            now,
          });
        }

        let turn: ImRunSessionTurnResult;
        if (deps.runSessionTurn) {
          turn = await deps.runSessionTurn({
            workspaceId,
            sessionId: session.session_id,
            content: text,
            platform,
            externalUserId: external_user_id,
            ...(chat_id ? { chatId: chat_id } : {}),
            ...(message_id ? { messageId: message_id } : {}),
          });
        } else if (deps.streamSessionConversationTurn) {
          let streamedText = "";
          const streamed = await deps.streamSessionConversationTurn({
            sessionId: session.session_id,
            content: text,
            ...(message_id ? { turnRequestId: `im:${platform}:${message_id}` } : {}),
            onDelta: (chunk) => {
              streamedText += chunk;
            },
            onReasoningDelta: () => {},
          });
          const pendingApprovalRecord = listApprovals("pending").find((item) =>
            approvalMatchesSession(item, streamed.session.session_id, streamed.session),
          );
          turn = {
            replyText: extractAssistantReplyText(streamed.assistantMessage, streamedText),
            sessionId: streamed.session.session_id,
            ...(pendingApprovalRecord
              ? {
                  pendingApproval: {
                    approval_id: pendingApprovalRecord.approval_id,
                    session_id: streamed.session.session_id,
                    title: pendingApprovalRecord.kind || "Approval required",
                    capability_id: pendingApprovalRecord.capability_id,
                    risk_level: pendingApprovalRecord.risk_level,
                    summary: pendingApprovalRecord.summary || pendingApprovalRecord.approval_id,
                    requested_at: pendingApprovalRecord.requested_at,
                  },
                }
              : {}),
          };
        } else {
          return {
            reply_text: `Received message for session ${session.session_id}.`,
            session_id: session.session_id,
          };
        }

        const resolvedSessionId = turn.sessionId?.trim() || session.session_id;
        const approvalCard = buildApprovalCard(turn.pendingApproval, resolvedSessionId, now);
        const deliverableSummary = buildDeliverableSummary(turn.deliverables, {
          sessionId: resolvedSessionId,
          sessionTitle: session.title,
          replyText: turn.replyText || "",
          hasPendingApproval: Boolean(approvalCard),
          now,
        });
        const replyText = typeof turn.replyText === "string" && turn.replyText.trim()
          ? turn.replyText.trim()
          : approvalCard
            ? `Approval required: ${approvalCard.title}`
            : deliverableSummary
              ? deliverableSummary.summary
              : "";

        return {
          reply_text: replyText,
          session_id: resolvedSessionId,
          ...(approvalCard ? { approval_card: approvalCard } : {}),
          ...(deliverableSummary ? { deliverable_summary: deliverableSummary } : {}),
        };
      });
    },

    onListApprovals: async ({ workspace_id, session_id }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, () => {
        const pending = listApprovals("pending");
        if (!session_id) {
          return pending.map((item) => mapApprovalToImPending(item));
        }
        const session = getSession(session_id);
        return pending
          .filter((item) => approvalMatchesSession(item, session_id, session))
          .map((item) => mapApprovalToImPending(item, session_id));
      });
    },

    onResolveApproval: async ({
      workspace_id,
      approval_id,
      decision,
      external_user_id,
      platform,
      reason,
    }) => {
      const workspaceId = normalizeWorkspaceId(workspace_id);
      return runWithSystemWorkspaceContext(workspaceId, async () => {
        const item = getApproval(approval_id);
        if (!item) {
          return {
            ok: false,
            message: `Approval ${approval_id} not found.`,
          };
        }
        if (item.status !== "pending") {
          return {
            ok: false,
            status: item.status,
            message: `Approval ${approval_id} is already ${item.status}.`,
          };
        }

        const nextStatus: ApprovalRecord["status"] =
          decision === "approve" ? "approved" : "rejected";
        const updated = saveApproval({
          ...item,
          status: nextStatus,
          resolved_at: now(),
        });

        if (deps.onApprovalResolved) {
          await deps.onApprovalResolved(updated, decision, {
            workspaceId,
            externalUserId: external_user_id,
            platform,
            reason,
          });
        }

        const reasonSuffix = reason?.trim() ? ` (${reason.trim()})` : "";
        return {
          ok: true,
          status: nextStatus,
          message: `Approval ${approval_id} ${nextStatus} by ${external_user_id}${reasonSuffix}.`,
        };
      });
    },
  };
}
