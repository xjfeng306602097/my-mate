import type { MissionSpecSummary, MissionSnapshot } from "../types.js";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "../app.js";
import type { PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";
import type { UserScheduleRunner } from "../user-schedule-runner.js";
import type { SessionMessageRecord, SessionRecord, MissionSpecContract } from "../types.js";
import { evaluateOrchestrationPolicy } from "../orchestration-policy.js";
import { registerPlannerRoutes } from "./planner-routes.js";
import { resolvePlannerInvocationOptions } from "../planner-invocation-context.js";
import { createSession, getSession } from "../session-store.js";
import { listSessionMessages } from "../session-message-store.js";
import { registerScheduleRoutes } from "./schedule-routes.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { materializeAttentionNotifications } from "../notification-projector.js";
import { listNotifications, updateNotificationState } from "../notification-store.js";
import { isCreateSessionBody, validateConversationSelection } from "../app-helpers/conversation-helpers.js";
import { getSingleParam, requestActor } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface SessionCreateNotificationRoutesDependencies {
  appendSessionMessage: (input: { sessionId: string; role: SessionMessageRecord["role"]; kind: SessionMessageRecord["kind"]; content: Record<string, unknown>; linkedRunId?: string | null; linkedNodeRunId?: string | null; createdAt?: string; }) => SessionMessageRecord;
  interpretSessionMessage: (input: { sessionId: string; session: SessionRecord; userText: string; seededGoal: boolean; signal?: AbortSignal; }) => Promise<{ intent: ReturnType<(userText: string) => { intent: "capture_goal" | "clarify" | "ask_status" | "add_constraint" | "ask_draft" | "ask_plan" | "ask_revise" | "ask_confirm" | "ask_run"; directiveText: string | null; }>["intent"]; workingGoal: string | null; constraintsSummary: string | null; pendingDecision: string | null; openQuestions: string[]; primaryOpenQuestion: string | null; turnText: string; shouldAutoDraft: boolean; shouldAutoPlan: boolean; shouldAutoRevise: boolean; reviseInstructions: string | null; shouldMarkRouteStale: boolean; staleReason: string | null; constraintEffect: string | null; orchestrationDecision: ReturnType<typeof evaluateOrchestrationPolicy>; }>;
  streamSessionConversationTurn: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  buildSessionSummary: (sessionId: string) => { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null;
  buildSessionThreadMessages: (sessionId: string, options?: { persistedMessageLimit?: number; }) => SessionMessageRecord[];
  userScheduleRunner: UserScheduleRunner;
  getSessionMetadataObject: (session: SessionRecord) => Record<string, unknown>;
}

export function registerSessionCreateNotificationRoutes(app: Express, dependencies: SessionCreateNotificationRoutesDependencies): void {
  const {
    appendSessionMessage,
    interpretSessionMessage,
    streamSessionConversationTurn,
    buildSessionSummary,
    buildSessionThreadMessages,
    userScheduleRunner,
    getSessionMetadataObject,
  } = dependencies;

  registerPlannerRoutes(app, { resolveInvocationOptions: resolvePlannerInvocationOptions });

  app.post("/api/sessions", async (req: Request, res: Response) => {
    if (!isCreateSessionBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Session fields, Provider Connection id, and model must be strings when provided.",
      });
    }
    const conversationSelection = validateConversationSelection(req.body);
    if (!conversationSelection.ok) {
      return res.status(conversationSelection.status).json({
        code: conversationSelection.code,
        message: conversationSelection.message,
      });
    }
    if (conversationSelection.selection) {
      req.body.provider_connection_id = conversationSelection.selection.provider_connection_id;
      req.body.model = conversationSelection.selection.model;
    }

    const session = createSession(req.body);
    if (typeof req.body.initial_message === "string" && req.body.initial_message.trim()) {
      const initialUserText = req.body.initial_message.trim();
      appendSessionMessage({
        sessionId: session.session_id,
        role: "user",
        kind: "text",
        content: {
          text: initialUserText,
        },
        createdAt: session.created_at,
      });
      if (req.body.defer_conversation_reply === true) {
        return res.status(201).json({
          session,
          messages: listSessionMessages(session.session_id),
          conversation_deferred: true,
        });
      }
      const interpretation = await interpretSessionMessage({
        sessionId: session.session_id,
        session,
        userText: initialUserText,
        seededGoal: true,
      });
      session.current_goal = interpretation.workingGoal;
      session.metadata = {
        ...getSessionMetadataObject(session),
        working_goal: interpretation.workingGoal,
        constraints_summary: interpretation.constraintsSummary,
        open_questions: interpretation.openQuestions,
        pending_decision: interpretation.pendingDecision,
        orchestration_decision: interpretation.orchestrationDecision,
        latest_orchestrator_intent: interpretation.intent,
      };
      // The initial user message is already durable. Resume it through the
      // same fenced coordinator as HTTP, SSE, recovery, and DAG turns so the
      // persisted execution boundary cannot be selected by the entry route.
      await streamSessionConversationTurn({
        sessionId: session.session_id,
        resumeLatestUser: true,
        providerConnectionId: conversationSelection.selection?.provider_connection_id,
        model: conversationSelection.selection?.model,
        onDelta: async () => {},
        onReasoningDelta: async () => {},
        onToolProgress: async () => {},
      });
    }

    return res.status(201).json({
      session: buildSessionSummary(session.session_id),
      messages: buildSessionThreadMessages(session.session_id),
    });
  });

  registerScheduleRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    sessionExists: (sessionId) => !!getSession(sessionId),
    requestActor,
    userScheduleRunner,
  });

  app.get("/api/notifications", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    materializeAttentionNotifications(workspaceId);
    const status = req.query.status === "all" || req.query.status === "unread" ? req.query.status : "active";
    return res.json({ items: listNotifications(workspaceId, status) });
  });

  app.post("/api/notifications/:notificationId/:action", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const notificationId = getSingleParam(req.params.notificationId);
    const action = getSingleParam(req.params.action);
    if (action !== "read" && action !== "dismiss") {
      return res.status(400).json({ code: "invalid_notification_action", message: "Use read or dismiss." });
    }
    const notification = notificationId ? updateNotificationState(workspaceId, notificationId, action) : null;
    return notification
      ? res.json(notification)
      : res.status(404).json({ code: "notification_not_found", message: "Notification not found." });
  });
}
