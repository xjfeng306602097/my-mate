import type { MissionSpecSummary, MissionSnapshot, AgentDagRetryPlan, AgentArtifactReference } from "../types.js";
import type { SessionListFilters, PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";
import type { RuntimeWorkspaceChangeSet } from "../runtime/workspace-change-set.js";
import type { WorkflowLifecycleInvariantIssue } from "../workflow-lifecycle-audit.js";
import type { MissionListItem, MissionSpecContract, MissionDetailResponse, RuntimeSummary, AgentDagRecord, WorkflowRunSummary, AgentRunRecord, AgentDagGateRecord, AgentResultRecord, SessionMessageRecord, DagProposalRecord, SessionRecord } from "../types.js";
import type { MissionMaterializerSource } from "../mission-materializer.js";
import { listRuntimeWorkspaceChangeSets } from "../runtime/workspace-change-set.js";
import { listWorkflowAgentRuns } from "../agent-runtime-store.js";
import { getSession } from "../session-store.js";
import { getConversationEventRetentionStatus, getConversationEventTierMetrics } from "../conversation-event-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { archiveSession, unarchiveSession, hideSession, unhideSession, saveSession } from "../session-store.js";
import { archiveTaskWorkspace, restoreTaskWorkspace } from "../task-workspace-store.js";
import { closeAllBrowserPreviews } from "../browser-preview-store.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { sessionBulkArchiveRequestDigest, getSessionBulkArchiveOperation, beginSessionBulkArchiveOperation, type SessionBulkArchiveResult, saveSessionBulkArchiveProgress, completeSessionBulkArchiveOperation } from "../session-bulk-operation-store.js";
import { registerSessionLifecycleRoutes } from "./session-lifecycle-routes.js";
import { synchronizeAndMaterializeMission, getMissionMaterializerCheckpoint, verifyMissionMaterialization } from "../mission-materializer.js";
import { getLatestMissionSpecRevision, getLatestMissionDelta, getLatestInterviewDecision, getLatestMissionInterview, getLatestExecutionShapeDecision, getLatestAgentCapabilityPlan, listMissionSpecRevisions, listMissionDeltas, listInterviewDecisions, listMissionInterviews, listExecutionShapeDecisions, listAgentCapabilityPlans } from "../orchestration-fact-store.js";
import { registerWorkflowRunQueryRoutes } from "./workflow-run-query-routes.js";
import { listAgentDags, listAgentTasks, getAgentDag } from "../agent-orchestration-store.js";
import { paginateWorkflowRunRoots, projectTaskActivityEvents } from "../workflow-run-projection.js";
import { listRuntimeWorkspaceChangeSetsForSession } from "../runtime/workspace-change-set.js";
import { auditPersistedWorkflowLifecycle } from "../workflow-lifecycle-audit.js";
import { listAgentDagEvents } from "../agent-dag-event-store.js";
import { listTaskCheckpoints, getLatestTaskCheckpoint } from "../task-checkpoint-store.js";
import { isTaskExecutionRoutePreferenceInput, taskExecutionRouteLocked, setTaskExecutionRoutePreference } from "../task-execution-route.js";
import { getTemplate } from "../template-store.js";
import { appendConversationEvent } from "../conversation-event-store.js";
import { requestActor } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface MissionSessionRoutesDependencies {
  buildSessionListFilters: (query: Request["query"]) => SessionListFilters;
  listMissionItems: (filters?: SessionListFilters) => MissionListItem[];
  buildSessionSummary: (sessionId: string) => { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null;
  listTaskTreeSessionSummaries: (filters: SessionListFilters) => { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; updated_at: string; archived: boolean; archived_at: string | null; hidden: boolean; agent_dag_acceptance_pending: boolean; workspace_change_review_pending: boolean; mission_spec_contract: MissionSpecContract | null; metadata: { local_project_id: string; awaiting_user_reply: boolean; latest_agent_dag_status: unknown; }; awaiting_user_reply: boolean; workspace_state: { stage: string | null; run_status: string | null; next_recommended_action: string | null; }; }[];
  buildMissionDetailResponse: (sessionId: string, selectedRunId?: string | null, sessionOverride?: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; }, includeConversation?: boolean) => MissionDetailResponse | null;
  buildMissionMaterializerSource: (sessionId: string) => MissionMaterializerSource | null;
  buildRuntimeSummary: () => RuntimeSummary;
  workflowRunListSummaries: (rootDags: AgentDagRecord[], sessionDags: AgentDagRecord[], allSessionChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSets>) => WorkflowRunSummary[];
  workflowRunRoot: (sessionId: string, workflowRunId: string) => AgentDagRecord | null;
  workflowRunFacts: (rootDag: AgentDagRecord, sessionDags?: AgentDagRecord[], allSessionChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSets>, prefetched?: { dags?: AgentDagRecord[]; agentRunsByDagId?: ReadonlyMap<string, AgentRunRecord[]>; gatesByDagId?: ReadonlyMap<string, AgentDagGateRecord[]>; resultsByTaskId?: ReadonlyMap<string, AgentResultRecord[]>; aggregationSummary?: SessionMessageRecord | null; confirmedProposal?: DagProposalRecord | null; }) => { rootDag: AgentDagRecord; dags: AgentDagRecord[]; dagIds: Set<string>; agentRuns: AgentRunRecord[]; gates: AgentDagGateRecord[]; results: AgentResultRecord[]; changeSets: RuntimeWorkspaceChangeSet[]; proposal: DagProposalRecord | null; aggregation: { status: string; completion_barrier: WorkflowLifecycleInvariantIssue[]; terminal: boolean; can_retry: boolean; attempt_count: number; latest_run_id: string | null; error_code: string | null; error_message: string | null; completed_at: string | null; summary: string | null; summary_message_id: string | null; delivery: {} | null; coordination: { status: string; reason: string | null; }; }; retryPlan: AgentDagRetryPlan; summary: WorkflowRunSummary; };
  workflowRunAttemptsPage: (agentRuns: ReturnType<typeof listWorkflowAgentRuns>, before: string, requestedLimit: number) => { items: AgentRunRecord[]; has_more: boolean; next_before: string | null; };
  workflowRunOutputsPage: (facts: ReturnType<(rootDag: AgentDagRecord, sessionDags?: AgentDagRecord[], allSessionChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSets>, prefetched?: { dags?: AgentDagRecord[]; agentRunsByDagId?: ReadonlyMap<string, AgentRunRecord[]>; gatesByDagId?: ReadonlyMap<string, AgentDagGateRecord[]>; resultsByTaskId?: ReadonlyMap<string, AgentResultRecord[]>; aggregationSummary?: SessionMessageRecord | null; confirmedProposal?: DagProposalRecord | null; }) => { rootDag: AgentDagRecord; dags: AgentDagRecord[]; dagIds: Set<string>; agentRuns: AgentRunRecord[]; gates: AgentDagGateRecord[]; results: AgentResultRecord[]; changeSets: RuntimeWorkspaceChangeSet[]; proposal: DagProposalRecord | null; aggregation: { status: string; completion_barrier: WorkflowLifecycleInvariantIssue[]; terminal: boolean; can_retry: boolean; attempt_count: number; latest_run_id: string | null; error_code: string | null; error_message: string | null; completed_at: string | null; summary: string | null; summary_message_id: string | null; delivery: {} | null; coordination: { status: string; reason: string | null; }; }; retryPlan: AgentDagRetryPlan; summary: WorkflowRunSummary; }>, before: string, requestedLimit: number) => { items: ({ output_id: string; kind: "artifact"; status: "failed" | "completed" | "cancelled" | "blocked" | "partial"; created_at: string; logical_node_id: string | null; summary: string; artifact: AgentArtifactReference; } | { output_id: string; kind: "workspace_change_set"; status: "blocked" | "pending" | "rejected" | "applied" | "apply_failed"; created_at: string; logical_node_id: string | null; summary: string; change_set: { change_set_id: string; status: "blocked" | "pending" | "rejected" | "applied" | "apply_failed"; change_count: number; resolved_at: string | null; }; } | { output_id: string; kind: "result"; status: "failed" | "completed" | "cancelled" | "blocked" | "partial"; created_at: string; logical_node_id: string | null; summary: string; })[]; has_more: boolean; next_before: string | null; };
  syncSessionWorkingState: (sessionId: string, session: SessionRecord) => void;
  getDefaultSessionListFilters: () => SessionListFilters;
}

export function registerMissionSessionRoutes(app: Express, dependencies: MissionSessionRoutesDependencies): void {
  const {
    buildSessionListFilters,
    listMissionItems,
    buildSessionSummary,
    listTaskTreeSessionSummaries,
    buildMissionDetailResponse,
    buildMissionMaterializerSource,
    buildRuntimeSummary,
    workflowRunListSummaries,
    workflowRunRoot,
    workflowRunFacts,
    workflowRunAttemptsPage,
    workflowRunOutputsPage,
    syncSessionWorkingState,
    getDefaultSessionListFilters,
  } = dependencies;

  app.get("/api/missions", (req: Request, res: Response) => {
    const filters = buildSessionListFilters(req.query);
    return res.json({
      items: listMissionItems(filters),
      filters,
    });
  });

  function updateSessionVisibility(
    req: Request,
    res: Response,
    action: "archive" | "unarchive" | "hide" | "unhide",
  ) {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    const requestedBy = requestActor(req);
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : null;
    const updated =
      action === "archive"
        ? archiveSession(sessionId, requestedBy, reason)
        : action === "unarchive"
          ? unarchiveSession(sessionId, requestedBy)
          : action === "hide"
            ? hideSession(sessionId, requestedBy)
            : unhideSession(sessionId, requestedBy);
    if (!updated) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    if (action === "archive") {
      archiveTaskWorkspace(sessionId);
      closeAllBrowserPreviews(sessionId, "task_archived");
    }
    if (action === "unarchive") restoreTaskWorkspace(sessionId);
    const summary = buildSessionSummary(sessionId);
    return res.json({
      session: summary,
    });
  }

  app.post("/api/sessions/:sessionId/archive", (req: Request, res: Response) =>
    updateSessionVisibility(req, res, "archive"),
  );

  app.post("/api/sessions/bulk-archive", (req: Request, res: Response) => {
    const requestedSessionIds: unknown[] = Array.isArray(req.body?.session_ids)
      ? req.body.session_ids as unknown[]
      : [];
    const sessionIds: string[] = [...new Set<string>(requestedSessionIds
      .filter((value: unknown): value is string => typeof value === "string")
      .map((value: string) => value.trim())
      .filter(Boolean))];
    if (!sessionIds.length) {
      return res.status(400).json({
        code: "invalid_request",
        message: "session_ids must contain at least one Session ID.",
      });
    }
    if (sessionIds.length > 100) {
      return res.status(400).json({
        code: "bulk_archive_limit_exceeded",
        message: "A maximum of 100 Sessions can be archived at once.",
      });
    }

    const idempotencyKey = req.header("idempotency-key")?.trim() || "";
    if (!idempotencyKey || idempotencyKey.length > 160) {
      return res.status(400).json({
        code: "idempotency_key_required",
        message: "A bounded Idempotency-Key header is required for bulk archive.",
      });
    }
    const workspaceId = getActiveWorkspaceId() || "default";
    const requestDigest = sessionBulkArchiveRequestDigest(sessionIds);
    const existingOperation = getSessionBulkArchiveOperation(workspaceId, idempotencyKey);
    if (existingOperation && existingOperation.request_digest !== requestDigest) {
      return res.status(409).json({
        code: "idempotency_key_conflict",
        message: "Idempotency-Key is already bound to a different bulk archive request.",
      });
    }
    if (existingOperation?.status === "completed" && existingOperation.response) {
      return res.json({ ...existingOperation.response, idempotent_replay: true });
    }

    const requestedBy = requestActor(req);
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : null;
    let operation = existingOperation || beginSessionBulkArchiveOperation({
      workspaceId,
      idempotencyKey,
      sessionIds,
    });
    const resultBySessionId = new Map(operation.results.map((item) => [item.session_id, item]));
    for (const sessionId of sessionIds) {
      if (resultBySessionId.has(sessionId)) continue;
      let result: SessionBulkArchiveResult;
      try {
        const updated = archiveSession(sessionId, requestedBy, reason);
        if (!updated) {
          result = {
            session_id: sessionId,
            status: "failed" as const,
            code: "not_found",
            message: "Session not found.",
          };
        } else {
          archiveTaskWorkspace(sessionId);
          closeAllBrowserPreviews(sessionId, "task_archived");
          result = {
            session_id: sessionId,
            status: "archived" as const,
            title: updated.title,
            archived_at: updated.archived_at,
            archived_by: updated.archived_by,
            updated_at: updated.updated_at,
          };
        }
      } catch (error) {
        result = {
          session_id: sessionId,
          status: "failed" as const,
          code: "archive_failed",
          message: error instanceof Error ? error.message : "Session could not be archived.",
        };
      }
      operation = saveSessionBulkArchiveProgress(operation, result);
      resultBySessionId.set(sessionId, result);
    }
    const results = sessionIds.map((sessionId) => resultBySessionId.get(sessionId)!);
    const archivedCount = results.filter((item) => item.status === "archived").length;
    const response = {
      results,
      archived_count: archivedCount,
      failed_count: results.length - archivedCount,
      task_tree: listTaskTreeSessionSummaries({
        ...getDefaultSessionListFilters(),
        visibility: "all",
        includeArchived: true,
        includeHidden: true,
      }),
      idempotent_replay: false,
    };
    completeSessionBulkArchiveOperation(operation, response);
    return res.json(response);
  });

  app.post("/api/sessions/:sessionId/unarchive", (req: Request, res: Response) =>
    updateSessionVisibility(req, res, "unarchive"),
  );

  app.post("/api/sessions/:sessionId/hide", (req: Request, res: Response) =>
    updateSessionVisibility(req, res, "hide"),
  );

  app.post("/api/sessions/:sessionId/unhide", (req: Request, res: Response) =>
    updateSessionVisibility(req, res, "unhide"),
  );

  registerSessionLifecycleRoutes(app, { getSingleParam });

  app.get("/api/missions/:sessionId", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }

    const mission = buildMissionDetailResponse(sessionId);
    if (!mission) {
      return res.status(404).json({
        code: "not_found",
        message: "Mission not found.",
      });
    }

    return res.json(mission);
  });

  app.get("/api/missions/:sessionId/materializer", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    const source = buildMissionMaterializerSource(sessionId);
    if (!source) return res.status(404).json({ code: "not_found", message: "Mission not found." });
    const projection = synchronizeAndMaterializeMission(source);
    const checkpoint = getMissionMaterializerCheckpoint(sessionId);
    return res.json({
      session_id: sessionId,
      materializer_version: projection.materializer_version,
      last_sequence: projection.last_sequence,
      event_count: projection.event_count,
      checkpoint_sequence: checkpoint?.last_sequence || null,
      source_digest: projection.source_digest,
      projection_digest: projection.projection_digest,
      materialized_at: projection.materialized_at,
    });
  });

  app.get("/api/missions/:sessionId/orchestration-state", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId || !getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const includeHistory = getSingleParam(req.query.history) === "true";
    const current = {
      mission_revision: getLatestMissionSpecRevision(sessionId),
      mission_delta: getLatestMissionDelta(sessionId),
      interview_decision: getLatestInterviewDecision(sessionId),
      mission_interview: getLatestMissionInterview(sessionId),
      execution_shape_decision: getLatestExecutionShapeDecision(sessionId),
      agent_capability_plan: getLatestAgentCapabilityPlan(sessionId),
    };
    return res.json({
      session_id: sessionId,
      current,
      ...(includeHistory ? {
        history: {
          mission_revisions: listMissionSpecRevisions(sessionId),
          mission_deltas: listMissionDeltas(sessionId),
          interview_decisions: listInterviewDecisions(sessionId),
          mission_interviews: listMissionInterviews(sessionId),
          execution_shape_decisions: listExecutionShapeDecisions(sessionId),
          agent_capability_plans: listAgentCapabilityPlans(sessionId),
        },
      } : {}),
    });
  });

  app.post("/api/missions/:sessionId/materializer/rebuild", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    const source = buildMissionMaterializerSource(sessionId);
    if (!source) return res.status(404).json({ code: "not_found", message: "Mission not found." });
    const rebuilt = synchronizeAndMaterializeMission(source, { forceRebuild: true });
    return res.json({
      session_id: sessionId,
      materializer_version: rebuilt.materializer_version,
      rebuilt: true,
      last_sequence: rebuilt.last_sequence,
      event_count: rebuilt.event_count,
      checkpoint_sequence: rebuilt.checkpoint_sequence,
      source_digest: rebuilt.source_digest,
      projection_digest: rebuilt.projection_digest,
      materialized_at: rebuilt.materialized_at,
    });
  });

  app.post("/api/missions/:sessionId/materializer/verify", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    const source = buildMissionMaterializerSource(sessionId);
    if (!source) return res.status(404).json({ code: "not_found", message: "Mission not found." });
    return res.json(verifyMissionMaterialization(source));
  });

  app.get("/api/runtime/summary", (_req: Request, res: Response) => {
    return res.json(buildRuntimeSummary());
  });

  registerWorkflowRunQueryRoutes(app, {
    getSingleParam,
    getSession,
    listAgentDags,
    paginateWorkflowRunRoots,
    listSessionChangeSets: listRuntimeWorkspaceChangeSetsForSession,
    normalizeActivityChangeSets: (changeSets) => changeSets,
    workflowRunListSummaries,
    workflowRunRoot,
    workflowRunFacts,
    listAgentTasks,
    workflowRunAttemptsPage,
    workflowRunOutputsPage,
    auditPersistedWorkflowLifecycle,
    listAgentDagEvents,
    listTaskCheckpoints,
    projectTaskActivityEvents,
  });

  app.put("/api/sessions/:sessionId/execution-route", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Task not found." });
    if (!isTaskExecutionRoutePreferenceInput(req.body)) {
      return res.status(400).json({ code: "invalid_request", message: "A valid auto, direct, workflow, or template execution route is required." });
    }
    const dag = typeof session.metadata.latest_agent_dag_id === "string"
      ? getAgentDag(session.workspace_id || "default", session.metadata.latest_agent_dag_id) : null;
    if (taskExecutionRouteLocked(session, {
      dagStatus: dag?.status,
      checkpointStatus: getLatestTaskCheckpoint(session.session_id, session.workspace_id)?.status,
    })) {
      return res.status(409).json({
        code: "execution_route_locked",
        message: "The current execution or recovery route is pinned. Finish or resolve it before choosing a strategy for the next turn.",
      });
    }
    const requestedTemplateId = req.body.mode === "template" ? req.body.template_id?.trim() || "" : "";
    const template = requestedTemplateId ? getTemplate(requestedTemplateId) : null;
    if (req.body.mode === "template" && (!template || template.status !== "published")) {
      return res.status(409).json({ code: "workflow_unavailable", message: "Choose a published Workflow." });
    }
    const preference = setTaskExecutionRoutePreference(session, req.body, template);
    syncSessionWorkingState(session.session_id, session);
    saveSession(session);
    appendConversationEvent({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      type: "route.changed",
      payload: {
        mode: preference.mode,
        template_id: preference.template_id,
        template_version: preference.template_version,
        source: preference.source,
        reason: preference.reason,
      },
    });
    return res.json({ session: buildSessionSummary(session.session_id), execution_route: preference });
  });

  app.get("/api/sessions/:sessionId/conversation-events/retention", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    return res.json({
      status: getConversationEventRetentionStatus({
        workspaceId: session.workspace_id || "default",
        sessionId: session.session_id,
      }),
      metrics: getConversationEventTierMetrics(),
    });
  });
}
