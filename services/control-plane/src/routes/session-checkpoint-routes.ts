import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "../app.js";
import type { ConversationDesktopCapabilityRequest } from "../conversation-tools.js";
import { getSession } from "../session-store.js";
import { getTaskCheckpoint, getLatestTaskCheckpoint } from "../task-checkpoint-store.js";
import { getAgentDag } from "../agent-orchestration-store.js";
import { isPlainObject } from "../utils.js";
import { randomUUID } from "node:crypto";
import { acquireConversationTurnLease, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease } from "../conversation-turn-lease-store.js";
import { runtimeWorkerReviewAllowsResume } from "./runtime-worker-review-routes.js";
import { getRequestAuthContext, runWithRequestContext } from "../request-security.js";
import { appendConversationEvent } from "../conversation-event-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { conversationTurnTerminalStatus, conversationTurnTerminalMessage } from "../app-helpers/conversation-helpers.js";
import { listTaskCheckpoints } from "../task-checkpoint-store.js";
import { requestConversationTurnCancellation } from "../conversation-turn-lease-store.js";
import { registerRuntimeWorkerReviewRoutes } from "./runtime-worker-review-routes.js";
import type { Express, Request, Response } from "express";

export interface SessionCheckpointRoutesDependencies {
  invalidateSessionWorkspace: (sessionId: string) => void;
  streamSessionConversationTurn: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  getRecoveryDesktopCapabilityHandler: () => ((request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>) | null;
}

export function registerSessionCheckpointRoutes(app: Express, dependencies: SessionCheckpointRoutesDependencies): void {
  const {
    invalidateSessionWorkspace,
    streamSessionConversationTurn,
    getRecoveryDesktopCapabilityHandler,
  } = dependencies;

  app.get("/api/sessions/:sessionId/checkpoints", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId || !getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    return res.json({ items: listTaskCheckpoints(sessionId) });
  });

  app.post("/api/sessions/:sessionId/conversation/interrupt", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const body = isPlainObject(req.body) ? req.body : {};
    const requestId = typeof body.request_id === "string" ? body.request_id.trim() : null;
    const lease = requestConversationTurnCancellation({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      requestId,
      reason: typeof body.reason === "string" ? body.reason : "Task stopped by the user.",
    });
    if (!lease) {
      return res.status(409).json({
        code: "conversation_interrupt_not_active",
        message: "This Task no longer has the requested active response.",
      });
    }
    return res.status(202).json({
      ok: true,
      session_id: session.session_id,
      request_id: lease.request_id,
      cancel_requested_at: lease.cancel_requested_at,
    });
  });

  app.get("/api/sessions/:sessionId/checkpoints/latest", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId || !getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const checkpoint = getLatestTaskCheckpoint(sessionId);
    return checkpoint
      ? res.json(checkpoint)
      : res.status(404).json({ code: "not_found", message: "Task checkpoint not found." });
  });

  registerRuntimeWorkerReviewRoutes(app, invalidateSessionWorkspace);

  app.post("/api/sessions/:sessionId/checkpoints/:checkpointId/resume", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const checkpointId = getSingleParam(req.params.checkpointId);
    if (!sessionId || !checkpointId) {
      return res.status(404).json({ code: "not_found", message: "Task checkpoint not found." });
    }
    const session = getSession(sessionId);
    const checkpoint = session
      ? getTaskCheckpoint(sessionId, checkpointId, session.workspace_id)
      : null;
    if (!session || !checkpoint) {
      return res.status(404).json({ code: "not_found", message: "Task checkpoint not found." });
    }
    const ownerDag = session.metadata.subagent === true && typeof session.metadata.agent_dag_id === "string"
      ? getAgentDag(session.workspace_id || "default", session.metadata.agent_dag_id) : null;
    if (ownerDag) {
      return res.status(409).json({
        code: "agent_dag_recovery_owned",
        message: "Resume this delegated step through its workflow so that its Gate, permissions and execution lease remain authoritative.",
        dag_id: ownerDag.dag_id,
        session_id: ownerDag.session_id,
      });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const requestId = typeof body.request_id === "string" && body.request_id.trim()
      ? body.request_id.trim()
      : `checkpoint-resume:${randomUUID()}`;
    const lease = acquireConversationTurnLease({
      workspaceId: session.workspace_id || "default",
      sessionId,
      ownerId: `checkpoint-resume:${process.pid}:${requestId}`,
      requestId,
    });
    if (!lease) {
      const activeLease = getConversationTurnLease(session.workspace_id || "default", sessionId);
      if (
        isConversationTurnLeaseActive(activeLease) &&
        activeLease?.request_id === requestId &&
        activeLease.owner_id.startsWith("checkpoint-resume:")
      ) {
        return res.status(202).json({
          accepted: true,
          idempotent_replay: true,
          request_id: requestId,
          session_id: sessionId,
          checkpoint_id: checkpointId,
        });
      }
      return res.status(409).json({
        code: "conversation_turn_in_progress",
        message: "Another Conversation turn is already running for this Task.",
        active_request_id: activeLease?.request_id || null,
        lease_id: activeLease?.lease_id || null,
      });
    }
    const latest = getLatestTaskCheckpoint(sessionId, session.workspace_id);
    if (latest?.checkpoint_id !== checkpoint.checkpoint_id ||
      checkpoint.status !== "resumable" && !runtimeWorkerReviewAllowsResume(session, checkpoint)) {
      releaseConversationTurnLease(lease);
      return res.status(409).json({
        code: "task_checkpoint_not_resumable",
        message: "Only the latest resumable Task checkpoint can be resumed.",
      });
    }

    const requestContext = getRequestAuthContext();
    let phaseSequence = 0;
    const resumeEvent = (payload: Record<string, unknown>, idempotencyKey?: string) => {
      appendConversationEvent({
        workspaceId: session.workspace_id || "default",
        sessionId,
        type: String(payload.type || "conversation.recovery"),
        payload,
        idempotencyKey,
      });
    };
    resumeEvent({
      type: "conversation.phase",
      request_id: requestId,
      session_id: sessionId,
      phase: "accepted",
      summary: "Checkpoint resume accepted",
      recovery: true,
    }, `conversation.phase:${requestId}:accepted`);

    res.status(202).json({
      accepted: true,
      request_id: requestId,
      session_id: sessionId,
      checkpoint_id: checkpointId,
    });

    const resumeInBackground = async () => {
      try {
        const result = await streamSessionConversationTurn({
          sessionId,
          resumeLatestUser: true,
          automaticResume: false,
          providerConnectionId: typeof body.provider_connection_id === "string"
            ? body.provider_connection_id
            : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          turnLease: lease,
          turnRequestId: requestId,
          onStarted: ({ userMessage, providerConnectionId, model, checkpointId: activeCheckpointId }) => {
            resumeEvent({
              type: "conversation.started",
              request_id: requestId,
              session_id: sessionId,
              user_message: userMessage,
              provider_connection_id: providerConnectionId,
              model,
              checkpoint_id: activeCheckpointId,
              recovery: true,
            }, `conversation.started:${requestId}`);
          },
          onPhase: ({ phase, summary }) => {
            phaseSequence += 1;
            resumeEvent({
              type: "conversation.phase",
              request_id: requestId,
              session_id: sessionId,
              phase,
              summary,
              recovery: true,
            }, `conversation.phase:${requestId}:${phaseSequence}:${phase}`);
          },
          onDelta: (delta) => {
            resumeEvent({
              type: "conversation.delta",
              request_id: requestId,
              session_id: sessionId,
              delta,
              recovery: true,
            });
          },
          onToolProgress: (progress) => {
            resumeEvent({
              type: "conversation.tool",
              request_id: requestId,
              session_id: sessionId,
              action_id: progress.action_id,
              tool_name: progress.tool_name,
              risk_level: progress.risk_level,
              status: progress.status,
              summary: progress.summary,
              recovery: true,
            }, `conversation.tool:${progress.action_id}:${progress.status}`);
          },
          onDesktopCapability: getRecoveryDesktopCapabilityHandler()
            ? (request, signal) => getRecoveryDesktopCapabilityHandler()!(request, signal)
            : undefined,
        });
        const terminalStatus = conversationTurnTerminalStatus(result);
        const terminalType = `conversation.${terminalStatus}`;
        resumeEvent({
          type: terminalType,
          request_id: requestId,
          session_id: sessionId,
          assistant_message: result.assistantMessage,
          session: result.session,
          completion_contract: result.providerEvidence?.completion_contract ||
            result.assistantMessage.content?.completion_contract || null,
          checkpoint_id: getLatestTaskCheckpoint(sessionId, session.workspace_id)?.checkpoint_id || checkpointId,
          ...(terminalStatus === "completed" ? {} : {
            code: terminalStatus === "blocked" ? "conversation_blocked" : "conversation_incomplete",
            message: conversationTurnTerminalMessage(result, terminalStatus),
          }),
          recovery: true,
        }, `${terminalType}:${requestId}`);
      } catch (error) {
        const errorCode = error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code || "task_checkpoint_resume_failed")
          : "task_checkpoint_resume_failed";
        const interrupted = errorCode === "conversation_interrupted" ||
          errorCode === "conversation_manual_interrupt";
        resumeEvent({
          type: interrupted ? "conversation.interrupted" : "conversation.error",
          request_id: requestId,
          session_id: sessionId,
          checkpoint_id: getLatestTaskCheckpoint(sessionId, session.workspace_id)?.checkpoint_id || checkpointId,
          code: interrupted ? "conversation_interrupted" : errorCode,
          message: interrupted
            ? "Task stopped. Conversation history, completed work, and generated files are saved; continue when you are ready."
            : error instanceof Error ? error.message : "Task checkpoint resume failed.",
          recovery: true,
        }, `${interrupted ? "conversation.interrupted" : "conversation.error"}:${requestId}`);
      } finally {
        releaseConversationTurnLease(lease);
      }
    };

    setImmediate(() => {
      const background = requestContext
        ? runWithRequestContext(requestContext, resumeInBackground)
        : resumeInBackground();
      void background.catch((error) => {
        console.error(`Checkpoint resume background execution failed for ${sessionId}/${checkpointId}:`, error);
      });
    });
    return undefined;
  });
}
