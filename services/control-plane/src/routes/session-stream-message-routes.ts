import type { MissionSpecSummary, MissionSnapshot, TaskAttentionProjection, MissionProjection, SessionAttachmentRecord, AgentArtifactReference, TaskGuideStepProjection, SessionInterventionRecord, SupervisionAlertRecord, MissionUiPlan, PublicWorkspaceBinding, PublicTaskWorkspace } from "../types.js";
import type { PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "../app.js";
import type { EventEmitter } from "node:events";
import type { MissionSpecContract, RunRecord, MissionListItem, SessionRecord, SessionMessageRecord, MissionView, ArtifactRecord, AgentDagRecord, AgentDagGateRecord, AgentDelegationProjection, ConversationActionRecord, SessionWorkspaceChangeSetProjection, SessionWorkspaceFileProjection, ApprovalRecord, HumanInputRecord, DagPatchRecord, AutopilotControllerRecord, SessionWorkspaceDetailResponse } from "../types.js";
import { AgentDagSubagentProvider } from "../subagent-provider.js";
import { getSession } from "../session-store.js";
import { normalizeAgentTaskSteeringContext, queueSessionAgentInstruction } from "../agent-task-instruction-store.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { randomUUID } from "node:crypto";
import { listSessionMessages } from "../session-message-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { isCreateSessionMessageBody, validateConversationSelection } from "../app-helpers/conversation-helpers.js";
import { LatestOnlySseWriter, formatSseEvent } from "../latest-only-sse-writer.js";
import type { SessionWorkspaceStreamEvent } from "../types.js";
import { generateNodeRunId } from "../utils.js";
import type { Express, Request, Response } from "express";

export interface SessionStreamMessageRoutesDependencies {
  resolveSessionWorkspaceRun: (sessionId: string, requestedRunId: string | null, sessionOverride?: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; }) => RunRecord | null;
  buildSessionWorkspaceStreamSnapshot: (sessionId: string, selectedRunId?: string | null) => { mission: MissionListItem; session: SessionRecord; messages: SessionMessageRecord[]; latest_run: RunRecord | null; selected_run_id: string | null; workspace_state: Record<string, unknown>; next_actions: string[]; wait_state: TaskAttentionProjection; mission_projection: MissionProjection; mission_snapshot: MissionSnapshot | null; mission_spec: MissionSpecSummary | null; mission_spec_contract: MissionSpecContract | null; workspace_contract_version: number | null; mission_view: MissionView; attachments: SessionAttachmentRecord[]; artifacts: ArtifactRecord[]; agent_dag: AgentDagRecord | null; agent_dag_partial_repair: { paths: string[]; rerun_node_ids: string[] } | null; agent_dags: AgentDagRecord[]; agent_dag_gates: AgentDagGateRecord[]; agent_dag_artifacts: AgentArtifactReference[]; agent_delegations: AgentDelegationProjection[]; conversation_actions: ConversationActionRecord[]; task_guide: TaskGuideStepProjection[]; workspace_change_set: SessionWorkspaceChangeSetProjection | null; workspace_change_sets: SessionWorkspaceChangeSetProjection[]; workspace_files: SessionWorkspaceFileProjection[]; workspace_sandbox_files: { relative_path: string; size_bytes: number; updated_at: string; transaction_id: string; }[]; pending_approvals: ApprovalRecord[] | undefined; pending_human_inputs: HumanInputRecord[]; interventions: SessionInterventionRecord[]; dag_patches: DagPatchRecord[]; supervision_alerts: SupervisionAlertRecord[]; autopilot: AutopilotControllerRecord | null; ui_plan: MissionUiPlan | undefined; workspace_binding: PublicWorkspaceBinding | null; task_workspace: PublicTaskWorkspace | null; } | null;
  buildSessionWorkspaceStreamEvent: (input: { sessionId: string; type: SessionWorkspaceStreamEvent["type"]; data: Record<string, unknown>; }) => SessionWorkspaceStreamEvent;
  buildSessionWorkspaceStreamSignature: (snapshot: ReturnType<(sessionId: string, selectedRunId?: string | null) => { mission: MissionListItem; session: SessionRecord; messages: SessionMessageRecord[]; latest_run: RunRecord | null; selected_run_id: string | null; workspace_state: Record<string, unknown>; next_actions: string[]; wait_state: TaskAttentionProjection; mission_projection: MissionProjection; mission_snapshot: MissionSnapshot | null; mission_spec: MissionSpecSummary | null; mission_spec_contract: MissionSpecContract | null; workspace_contract_version: number | null; mission_view: MissionView; attachments: SessionAttachmentRecord[]; artifacts: ArtifactRecord[]; agent_dag: AgentDagRecord | null; agent_dag_partial_repair: { paths: string[]; rerun_node_ids: string[] } | null; agent_dags: AgentDagRecord[]; agent_dag_gates: AgentDagGateRecord[]; agent_dag_artifacts: AgentArtifactReference[]; agent_delegations: AgentDelegationProjection[]; conversation_actions: ConversationActionRecord[]; task_guide: TaskGuideStepProjection[]; workspace_change_set: SessionWorkspaceChangeSetProjection | null; workspace_change_sets: SessionWorkspaceChangeSetProjection[]; workspace_files: SessionWorkspaceFileProjection[]; workspace_sandbox_files: { relative_path: string; size_bytes: number; updated_at: string; transaction_id: string; }[]; pending_approvals: ApprovalRecord[] | undefined; pending_human_inputs: HumanInputRecord[]; interventions: SessionInterventionRecord[]; dag_patches: DagPatchRecord[]; supervision_alerts: SupervisionAlertRecord[]; autopilot: AutopilotControllerRecord | null; ui_plan: MissionUiPlan | undefined; workspace_binding: PublicWorkspaceBinding | null; task_workspace: PublicTaskWorkspace | null; } | null>) => string;
  sessionWorkspaceProjectionIsQuiescent: (workspace: Pick<SessionWorkspaceDetailResponse, "session" | "agent_dag" | "agent_dags" | "agent_delegations" | "agent_dag_gates" | "pending_approvals" | "pending_human_inputs">) => boolean;
  SESSION_WORKSPACE_STREAM_BACKSTOP_JITTER_MS: number;
  SESSION_WORKSPACE_STREAM_BACKSTOP_INTERVAL_MS: number;
  SESSION_WORKSPACE_STREAM_POLL_INTERVAL_MS: number;
  sessionWorkspaceInvalidations: EventEmitter;
  subagentProvider: AgentDagSubagentProvider;
  buildSessionThreadMessages: (sessionId: string, options?: { persistedMessageLimit?: number; }) => SessionMessageRecord[];
  streamSessionConversationTurn: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  buildSessionMessageTurnResponse: (input: { sessionId: string; userMessage: SessionMessageRecord; baselineMessageCount: number; }) => { session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; }; user_message: SessionMessageRecord; messages: SessionMessageRecord[]; };
}

export function registerSessionStreamMessageRoutes(app: Express, dependencies: SessionStreamMessageRoutesDependencies): void {
  const {
    resolveSessionWorkspaceRun,
    buildSessionWorkspaceStreamSnapshot,
    buildSessionWorkspaceStreamEvent,
    buildSessionWorkspaceStreamSignature,
    sessionWorkspaceProjectionIsQuiescent,
    SESSION_WORKSPACE_STREAM_BACKSTOP_JITTER_MS,
    SESSION_WORKSPACE_STREAM_BACKSTOP_INTERVAL_MS,
    SESSION_WORKSPACE_STREAM_POLL_INTERVAL_MS,
    sessionWorkspaceInvalidations,
    subagentProvider,
    buildSessionThreadMessages,
    streamSessionConversationTurn,
    buildSessionMessageTurnResponse,
  } = dependencies;

  app.get("/api/sessions/:sessionId/stream", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }

    if (!getSession(sessionId)) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const selectedRunId = getSingleParam(req.query.run_id);
    if (selectedRunId && !resolveSessionWorkspaceRun(sessionId, selectedRunId)) {
      return res.status(404).json({
        code: "run_not_found",
        message: "Requested run is not linked to the session.",
      });
    }

    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-cache, no-transform");
    res.setHeader("connection", "keep-alive");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders();

    const writer = new LatestOnlySseWriter(res);
    const writeEvent = (event: SessionWorkspaceStreamEvent): boolean =>
      writer.write(formatSseEvent(event.event_id, event.type, event));

    const snapshot = buildSessionWorkspaceStreamSnapshot(sessionId, selectedRunId || null);
    if (!snapshot) {
      writeEvent(
        buildSessionWorkspaceStreamEvent({
          sessionId,
          type: "heartbeat",
          data: { status: "unavailable" },
        }),
      );
      res.end();
      return;
    }

    let lastSignature = buildSessionWorkspaceStreamSignature(snapshot);
    let periodicBackstopEnabled = !sessionWorkspaceProjectionIsQuiescent(snapshot);
    let lastForcedRebuildAt = Date.now();
    const backstopJitterMs = SESSION_WORKSPACE_STREAM_BACKSTOP_JITTER_MS > 0
      ? [...sessionId].reduce(
          (total, character) =>
            (total + character.charCodeAt(0)) % SESSION_WORKSPACE_STREAM_BACKSTOP_JITTER_MS,
          0,
        )
      : 0;
    const FORCE_REBUILD_INTERVAL_MS = SESSION_WORKSPACE_STREAM_BACKSTOP_INTERVAL_MS + backstopJitterMs;
    writeEvent(
      buildSessionWorkspaceStreamEvent({
        sessionId,
        type: "snapshot",
        data: snapshot as unknown as Record<string, unknown>,
      }),
    );

    const heartbeat = setInterval(() => {
      if (writer.isBlocked) return;
      writeEvent(
        buildSessionWorkspaceStreamEvent({
          sessionId,
          type: "heartbeat",
          data: { status: "ok" },
        }),
      );
    }, 15000);

    const publishLatestWorkspaceInvalidation = (): boolean => writer.writeLatest(() => {
      const nextSnapshot = buildSessionWorkspaceStreamSnapshot(sessionId, selectedRunId || null);
      if (!nextSnapshot) return null;
      periodicBackstopEnabled = !sessionWorkspaceProjectionIsQuiescent(nextSnapshot);
      const nextSignature = buildSessionWorkspaceStreamSignature(nextSnapshot);
      if (nextSignature === lastSignature) return null;
      lastSignature = nextSignature;
      return formatSseEvent(
        generateNodeRunId("sess_evt"),
        "workspace.updated",
        buildSessionWorkspaceStreamEvent({
          sessionId,
          type: "workspace.updated",
          data: {
            invalidation: true,
            version: nextSignature,
            selected_run_id: selectedRunId || null,
          },
        }),
      );
    });

    const poller = setInterval(() => {
      if (!periodicBackstopEnabled) return;
      const now = Date.now();
      if (now - lastForcedRebuildAt < FORCE_REBUILD_INTERVAL_MS) return;
      lastForcedRebuildAt = now;
      publishLatestWorkspaceInvalidation();
    }, SESSION_WORKSPACE_STREAM_POLL_INTERVAL_MS);

    const onWorkspaceInvalidated = () => {
      lastForcedRebuildAt = Date.now();
      publishLatestWorkspaceInvalidation();
    };
    sessionWorkspaceInvalidations.on(sessionId, onWorkspaceInvalidated);

    req.on("close", () => {
      sessionWorkspaceInvalidations.off(sessionId, onWorkspaceInvalidated);
      clearInterval(heartbeat);
      clearInterval(poller);
      writer.close();
    });
  });

  app.post("/api/sessions/:sessionId/messages", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isCreateSessionMessageBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "content is required.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    if (session.metadata.subagent === true && typeof session.metadata.agent_dag_id === "string" && typeof session.metadata.agent_task_id === "string") {
      try {
        const body = req.body as unknown as Record<string, unknown>;
        const mode = body.mode === "interrupt_now" ? "interrupt_now" : "next_round";
        const context = normalizeAgentTaskSteeringContext(body.context);
        const handle = await queueSessionAgentInstruction({
          session,
          workspaceId: getActiveWorkspaceId() || "default",
          instruction: req.body.content.trim(),
          idempotencyKey: `human:${req.get("x-request-id") || randomUUID()}`,
          mode,
          ...(context ? { context } : {}),
        }, subagentProvider);
        sessionWorkspaceInvalidations.emit(session.session_id);
        if (typeof session.metadata.parent_session_id === "string") {
          sessionWorkspaceInvalidations.emit(session.metadata.parent_session_id);
        }
        return res.status(202).json({ accepted: true, kind: "subagent_instruction", ...handle });
      } catch (error) {
        return res.status(409).json({ code: (error as { code?: string }).code || "subagent_instruction_failed",
          message: error instanceof Error ? error.message : "The delegated task could not accept this instruction." });
      }
    }

    let unifiedBaselineMessageCount = 0;
    // A caller that disconnects before the turn finishes (including a Gateway
    // that observed its own client leave) must not keep a Provider turn running.
    const clientAbort = new AbortController();
    let clientGone = false;
    res.on("close", () => {
      if (res.writableFinished) return;
      clientGone = true;
      clientAbort.abort(Object.assign(new Error("The HTTP client disconnected before the turn finished."), {
        code: "client_disconnected",
      }));
    });
    try {

    // HTTP and WebSocket/SSE turns share the same protected executor. Keep
    // response serialization at the edge; checkpoint, retry, artifact,
    // completion-contract, and lease-fencing decisions belong to the common
    // turn coordinator below.
    const unifiedConversationSelection = validateConversationSelection(req.body);
    if (!unifiedConversationSelection.ok) {
      return res.status(unifiedConversationSelection.status).json({
        code: unifiedConversationSelection.code,
        message: unifiedConversationSelection.message,
      });
    }
    unifiedBaselineMessageCount = buildSessionThreadMessages(sessionId).length;
    const unifiedResult = await streamSessionConversationTurn({
      sessionId,
      content: req.body.content.trim(),
      providerConnectionId: unifiedConversationSelection.selection?.provider_connection_id,
      model: unifiedConversationSelection.selection?.model,
      targetArtifactId: typeof req.body.target_artifact_id === "string" ? req.body.target_artifact_id : undefined,
      turnRequestId: req.get("x-request-id") || undefined,
      signal: clientAbort.signal,
      onDelta: async () => {},
      onReasoningDelta: async () => {},
      onToolProgress: async () => {},
    });
    const unifiedUserMessage = [...listSessionMessages(sessionId)]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text");
    if (!unifiedUserMessage) throw new Error("UNIFIED_TURN_USER_MESSAGE_MISSING");
    // The common executor may finish with a resumable or waiting-human
    // checkpoint; the response remains 201 because the turn itself was
    // durably accepted and its precise state is present in the session.
    void unifiedResult;
    return res.status(201).json(buildSessionMessageTurnResponse({
      sessionId,
      userMessage: unifiedUserMessage,
      baselineMessageCount: unifiedBaselineMessageCount,
    }));

    } catch (error) {
      if (clientGone || res.headersSent) return;
      if ((error as { code?: unknown })?.code === "conversation_turn_in_progress") {
        return res.status(409).json({
          code: "conversation_turn_in_progress",
          message: "Another Conversation turn is already running for this Task.",
        });
      }
      if ((error as { code?: unknown })?.code === "conversation_interrupted") {
        const userMessage = [...listSessionMessages(sessionId)]
          .reverse()
          .find((message) => message.role === "user" && message.kind === "text");
        if (userMessage) {
          return res.status(201).json(buildSessionMessageTurnResponse({
            sessionId,
            userMessage,
            baselineMessageCount: unifiedBaselineMessageCount,
          }));
        }
      }
      throw error;
    }
  });
}
