import type { MissionSpecSummary, MissionSnapshot, WorkspaceBindingAccess, WorkspaceBindingScope, WorkspaceBindingStatus, PlannerValidationResult, RunRouteSnapshot } from "../types.js";
import type { PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";
import type { SessionRecord, RunValidationMode, AgentDagRecord, MissionSpecContract, SessionMessageRecord, MobileHomeResponse, MobileInboxItem, MobileWorkflowSummary, MobileWorkflowDetail, MobileRunDetail, MobileRunFollowUp, RunRouteSource } from "../types.js";
import type { ExecutionAdapter } from "../execution-adapter.js";
import type { RuntimeDispatcher } from "../runtime-dispatcher.js";
import type { AgentDagExecutionBoundary } from "../config.js";
import type { NodeProvisioner } from "../node-provisioner.js";
import { RuntimeEngine } from "../runtime/runtime-engine.js";
import type { DoctorServiceOptions } from "../diagnostics/doctor-service.js";
import type { SecurityOptions } from "../request-security.js";
import { executeConversationTool } from "../conversation-tools.js";
import { checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";
import type { RuntimeMemoryMonitor } from "../runtime-memory-monitor.js";
import type { WorkflowLifecycleAuditReport } from "../workflow-lifecycle-audit.js";
import type { RunAction, NodeAction } from "../control-actions.js";
import { applyNodeAction } from "../control-actions.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { isCreateRunFromSessionBody } from "../app-request-validators.js";
import { getSession } from "../session-store.js";
import { isPlainObject } from "../utils.js";
import { listRuns, getRun } from "../run-store.js";
import { getRunRouteOrLegacy } from "../run-route-store.js";
import type { ApprovalRecord, HumanInputRecord, MobileRunSummary, CreateRunRequest } from "../types.js";
import { listApprovals } from "../approval-store.js";
import { listHumanInputs } from "../human-input-store.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { buildSupervisionProjection } from "../runtime/supervision-projector.js";
import { createOrGetPipelineScorecard } from "../evaluation/scorecard-engine.js";
import { listScorecards, getScorecard } from "../evaluation/scorecard-store.js";
import { createOrGetEvaluation } from "../evaluation/evaluation-engine.js";
import { listEvaluations, getEvaluation } from "../evaluation/evaluation-store.js";
import type { TraceSpanKind } from "../evaluation/types.js";
import { buildTraceProjection } from "../evaluation/trace-projector.js";
import { createOrGetReplay } from "../evaluation/replay-engine.js";
import { getReplay } from "../evaluation/replay-store.js";
import { createOrGetReplayPlan } from "../evaluation/replay-plan-engine.js";
import { getReplayPlan } from "../evaluation/replay-plan-store.js";
import { createOrGetRerun } from "../evaluation/rerun-service.js";
import { listRunEvents } from "../event-store.js";
import { listArtifacts } from "../artifact-store.js";
import fs from "node:fs";
import { getRunPlan } from "../run-plan-store.js";
import { buildRuntimeGraphSummary } from "../runtime-graph.js";
import { listNodeRuns } from "../node-run-store.js";
import { listNodeHandoffRecords } from "../runtime/node-handoff-store.js";
import { buildRuntimeRunProjection } from "../runtime/runtime-run-projection.js";
import { buildRuntimeRecoveryView, scanRuntimeTimeouts, createOrGetFailureReplay } from "../runtime/runtime-recovery-service.js";
import { getExecutionReplay, executionReplayView } from "../runtime/execution-replay-store.js";
import { registerInternalOpsRoutes } from "./internal-ops-routes.js";
import { applyRunAction } from "../control-actions.js";
import { parseRunValidationMode, getPositiveNumberQueryParam, requestActor } from "../app-helpers/request-helpers.js";
import { runtimeArtifactDownloadUri, resolveRuntimeArtifactPath } from "../app-helpers/runtime-artifact-helpers.js";
import type { Express, Request, Response } from "express";

export interface RunRoutesDependencies {
  getLatestSessionGoal: (sessionId: string) => string | null;
  performSessionRun: (input: { sessionId: string; session: SessionRecord; latestGoal: string; templateId?: string; inputs?: Record<string, unknown>; validationMode?: RunValidationMode; planRevision?: number; planOption?: "primary" | "alternative"; proposalId?: string; }) => Promise<{ ok: false; status: number; body: { code: string; message: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: true; status: number; body: { execution_kind: string; agent_dag_id: string; proposal_id: string; status: string; already_running: boolean; terminal: boolean; agent_dag: AgentDagRecord; session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; messages: SessionMessageRecord[]; code?: undefined; message?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage: SessionMessageRecord; } | { ok: false; status: number; body: { code: string; message: string; required_path: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; agent_dag_id: string; required_path: string; execution_kind?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; workspace_binding: { binding_id: string; session_id: string; workspace_id: string; display_name: string; access: WorkspaceBindingAccess; scope: WorkspaceBindingScope; status: WorkspaceBindingStatus; expires_at: string | null; updated_at: string; } | null; requested_access: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; validation: PlannerValidationResult; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: true; status: number; body: { session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; messages: SessionMessageRecord[]; run_id: string; status: "failed" | "draft" | "running" | "waiting_human" | "paused" | "completed" | "cancelled" | "queued" | "blocked"; route: RunRouteSnapshot; validation: PlannerValidationResult; code?: undefined; message?: undefined; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; template_id?: undefined; }; runMessage: SessionMessageRecord; } | { ok: false; status: number; body: { code: string; message: string; template_id: string; required_path: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; }; runMessage?: undefined; }>;
  buildMobileRunSummary: (runId: string, pendingApprovalsByRun?: Map<string, ApprovalRecord[]>, pendingHumanInputsByRun?: Map<string, HumanInputRecord[]>) => MobileRunSummary | null;
  buildMobileHomeResponse: () => MobileHomeResponse;
  buildMobileInboxItems: (workspaceId?: string) => MobileInboxItem[];
  buildMobileWorkflowSummaries: () => MobileWorkflowSummary[];
  buildMobileWorkflowDetail: (workflowRunId: string, workspaceId?: string) => MobileWorkflowDetail | null;
  buildMobileRunDetail: (runId: string) => MobileRunDetail | null;
  buildMobileRunFollowUp: (runId: string) => MobileRunFollowUp | null;
  createRunAndPersist: (input: { intent: string; templateId: string; inputs: Record<string, unknown>; validationMode: RunValidationMode; proposalId?: string | null; routeSource?: RunRouteSource; workspaceBindingId?: string | null; workflowAuthorityKey?: string | null; enqueue?: boolean; }) => { ok: false; status: number; body: { code: string; message: string; validation?: undefined; run_id?: undefined; status?: undefined; route?: undefined; }; } | { ok: false; status: number; body: { code: string; message: string; validation: PlannerValidationResult; run_id?: undefined; status?: undefined; route?: undefined; }; } | { ok: true; status: number; body: { run_id: string; status: "failed" | "draft" | "running" | "waiting_human" | "paused" | "completed" | "cancelled" | "queued" | "blocked"; route: RunRouteSnapshot; validation: PlannerValidationResult; code?: undefined; message?: undefined; }; };
  getSessionIdsLinkedToRun: (runId: string) => string[];
  workflowAuthorityKeyForSession: (sessionId: string) => string;
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
  queueReadyNodes: (runId: string) => void;
  executionAdapter: ExecutionAdapter;
  runtimeEngine: RuntimeEngine;
  notifyRuntimeRunAction: (runId: string, action: RunAction) => void;
  notifyRuntimeNodeAction: (runId: string, nodeRunId: string, action: NodeAction) => void;
}

export function registerRunRoutes(app: Express, dependencies: RunRoutesDependencies): void {
  const {
    getLatestSessionGoal,
    performSessionRun,
    buildMobileRunSummary,
    buildMobileHomeResponse,
    buildMobileInboxItems,
    buildMobileWorkflowSummaries,
    buildMobileWorkflowDetail,
    buildMobileRunDetail,
    buildMobileRunFollowUp,
    createRunAndPersist,
    getSessionIdsLinkedToRun,
    workflowAuthorityKeyForSession,
    options,
    queueReadyNodes,
    executionAdapter,
    runtimeEngine,
    notifyRuntimeRunAction,
    notifyRuntimeNodeAction,
  } = dependencies;

  app.post("/api/sessions/:sessionId/runs", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isCreateRunFromSessionBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "template_id and proposal_id must be strings, inputs must be an object, and validation_mode must be valid.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const latestGoal = getLatestSessionGoal(sessionId) || session.current_goal;
    if (!latestGoal) {
      return res.status(409).json({
        code: "session_goal_missing",
        message: "Add a user task message before creating a run.",
      });
    }

    const result = await performSessionRun({
      sessionId,
      session,
      latestGoal,
      templateId: req.body.template_id,
      inputs: isPlainObject(req.body.inputs) ? { ...req.body.inputs } : {},
      validationMode: req.body.validation_mode,
      planRevision: req.body.plan_revision,
      planOption: req.body.plan_option,
      proposalId: req.body.proposal_id,
    });
    if (!result.ok) {
      return res.status(result.status).json(result.body);
    }
    return res.status(result.status).json(result.body);
  });

  app.get("/api/runs", (_req: Request, res: Response) => {
    const runs = listRuns().map((run) => ({
      run_id: run.run_id,
      template_id: run.template_id,
      status: run.status,
      current_summary: run.current_summary,
      proposal_id: run.proposal_id,
      route: getRunRouteOrLegacy(run.run_id),
    }));
    res.json({ items: runs });
  });

  app.get("/api/mobile/runs", (_req: Request, res: Response) => {
    const pendingApprovalsByRun = new Map<string, ApprovalRecord[]>();
    for (const approval of listApprovals("pending")) {
      const items = pendingApprovalsByRun.get(approval.run_id) || [];
      items.push(approval);
      pendingApprovalsByRun.set(approval.run_id, items);
    }
    const pendingHumanInputsByRun = new Map<string, HumanInputRecord[]>();
    for (const input of listHumanInputs("pending")) {
      const items = pendingHumanInputsByRun.get(input.run_id) || [];
      items.push(input);
      pendingHumanInputsByRun.set(input.run_id, items);
    }
    const items = listRuns()
      .map((run) => buildMobileRunSummary(run.run_id, pendingApprovalsByRun, pendingHumanInputsByRun))
      .filter((item): item is MobileRunSummary => !!item);
    return res.json({ items });
  });

  app.get("/api/mobile/home", (_req: Request, res: Response) => {
    return res.json(buildMobileHomeResponse());
  });

  app.get("/api/mobile/inbox", (_req: Request, res: Response) => {
    return res.json({
      items: buildMobileInboxItems(getActiveWorkspaceId() || "default"),
    });
  });

  app.get("/api/mobile/workflows", (_req: Request, res: Response) => {
    return res.json({ items: buildMobileWorkflowSummaries() });
  });

  app.get("/api/mobile/workflows/:workflowRunId", (req: Request, res: Response) => {
    const workflowRunId = getSingleParam(req.params.workflowRunId);
    if (!workflowRunId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "workflowRunId is required.",
      });
    }
    const detail = buildMobileWorkflowDetail(workflowRunId);
    if (!detail) {
      return res.status(404).json({
        code: "not_found",
        message: "Workflow not found.",
      });
    }
    return res.json(detail);
  });

  app.get("/api/mobile/runs/:runId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const detail = buildMobileRunDetail(runId);
    if (!detail) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json(detail);
  });

  app.get("/api/mobile/runs/:runId/follow-up", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const followUp = buildMobileRunFollowUp(runId);
    if (!followUp) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json(followUp);
  });

  app.post("/api/runs", (req: Request, res: Response) => {
    // Historical Run readers remain supported. Creation is retained only for
    // the isolated legacy test harness while parity fixtures are still kept.
    if (process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION !== "1") {
      return res.status(410).json({
        code: "direct_legacy_run_creation_retired",
        message: "New execution is AgentDag-only. Create a DagProposal for a Session and confirm it before running.",
        required_path: "MissionSpec -> OrchestrationDecision -> DagProposal -> AgentDag",
      });
    }
    const body = req.body as Partial<CreateRunRequest>;
    if (
      typeof body.intent !== "string" ||
      !body.intent.trim() ||
      typeof body.template_id !== "string" ||
      !body.template_id.trim() ||
      !isPlainObject(body.inputs)
    ) {
      return res.status(400).json({ code: "invalid_request", message: "intent, template_id, and inputs are required." });
    }
    const validationMode = parseRunValidationMode(body.validation_mode);
    if (!validationMode) {
      return res.status(400).json({ code: "invalid_request", message: "validation_mode must be one of: warn, strict, bypass." });
    }
    const result = createRunAndPersist({
      intent: body.intent.trim(),
      templateId: body.template_id.trim(),
      inputs: body.inputs,
      validationMode,
      proposalId: typeof body.proposal_id === "string" && body.proposal_id.trim() ? body.proposal_id.trim() : null,
      routeSource: {
        kind: typeof body.proposal_id === "string" && body.proposal_id.trim() ? "proposal" : "direct_template",
        proposal_id: typeof body.proposal_id === "string" && body.proposal_id.trim() ? body.proposal_id.trim() : null,
      },
    });
    return res.status(result.status).json(result.body);
  });

  app.get("/api/runs/:runId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json({
      run_id: run.run_id,
      template_id: run.template_id,
      template_version: run.template_version,
      workspace_id: run.workspace_id,
      requested_by: run.requested_by,
      intent: run.intent,
      status: run.status,
      current_summary: run.current_summary,
      waiting_reason: run.waiting_reason,
      blocked_reason: run.blocked_reason,
      created_at: run.created_at,
      updated_at: run.updated_at,
      started_at: run.started_at,
      finished_at: run.finished_at,
      last_event_id: run.last_event_id,
      inputs: run.inputs,
      workspace_binding_id: run.workspace_binding_id || null,
      proposal_id: run.proposal_id,
      source_run_id: run.source_run_id || null,
      rerun_reason: run.rerun_reason || null,
      rerun_idempotency_key: run.rerun_idempotency_key || null,
      route: getRunRouteOrLegacy(run.run_id),
    });
  });

  app.get("/api/runs/:runId/route", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }
    const route = getRunRouteOrLegacy(runId);
    if (!route) {
      return res.status(404).json({
        code: "not_found",
        message: "Run route not found.",
      });
    }
    return res.json(route);
  });

  app.get("/api/runs/:runId/supervise", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    const cursor = getSingleParam(req.query.cursor);
    const limit = getPositiveNumberQueryParam(req.query.limit) || 100;
    try {
      const projection = buildSupervisionProjection({ runId, cursor, limit });
      if (!projection) {
        return res.status(404).json({ code: "not_found", message: "Run not found." });
      }
      return res.json(projection);
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_CURSOR") {
        return res.status(400).json({ code: "invalid_cursor", message: "Supervision cursor is invalid." });
      }
      throw error;
    }
  });

  app.post("/api/runs/:runId/scorecards", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      (body.profile !== undefined &&
        (typeof body.profile !== "string" || !body.profile.trim())) ||
      (body.allow_incomplete !== undefined && typeof body.allow_incomplete !== "boolean")
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "profile must be a non-empty string and allow_incomplete must be boolean.",
      });
    }
    try {
      const outcome = createOrGetPipelineScorecard(runId, {
        profile: typeof body.profile === "string" ? body.profile.trim() : undefined,
        allowIncomplete: body.allow_incomplete === true,
      });
      return res.status(outcome.created ? 201 : 200).json(outcome.result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "RUN_EVIDENCE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Run evidence was not found." });
      }
      if (code === "RUN_NOT_TERMINAL" || code === "RUN_NOT_SETTLED") {
        return res.status(409).json({
          code: code === "RUN_NOT_TERMINAL" ? "run_not_terminal" : "run_not_settled",
          message:
            code === "RUN_NOT_TERMINAL"
              ? "Run must be terminal before creating a scorecard."
              : "Run runtime resources must settle before creating a scorecard.",
        });
      }
      if (code === "UNSUPPORTED_SCORECARD_PROFILE") {
        return res.status(400).json({
          code: "unsupported_scorecard_profile",
          message: "P0 supports only the pipeline-v1 scorecard profile.",
        });
      }
      throw error;
    }
  });

  app.get("/api/runs/:runId/scorecards", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    if (!getRun(runId)) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    return res.json({ items: listScorecards(runId) });
  });

  app.get("/api/runs/:runId/scorecards/:scorecardId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const scorecardId = getSingleParam(req.params.scorecardId);
    if (!runId || !scorecardId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId and scorecardId are required.",
      });
    }
    if (!getRun(runId)) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    const scorecard = getScorecard(runId, scorecardId);
    if (!scorecard) {
      return res.status(404).json({ code: "not_found", message: "Scorecard not found." });
    }
    return res.json(scorecard);
  });

  app.post("/api/runs/:runId/evaluations", async (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      (body.evaluator !== undefined && (typeof body.evaluator !== "string" || !body.evaluator.trim())) ||
      (body.allow_incomplete !== undefined && typeof body.allow_incomplete !== "boolean")
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "evaluator must be a non-empty string and allow_incomplete must be boolean.",
      });
    }
    try {
      const outcome = await createOrGetEvaluation(runId, {
        evaluatorId: typeof body.evaluator === "string" ? body.evaluator.trim() : "none",
        allowIncomplete: body.allow_incomplete === true,
      });
      const pending = ["queued", "running"].includes(outcome.result.status);
      return res.status(pending ? 202 : outcome.created ? 201 : 200).json(outcome.result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "RUN_EVIDENCE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Run evidence was not found." });
      }
      if (code === "RUN_NOT_TERMINAL" || code === "RUN_NOT_SETTLED") {
        return res.status(409).json({
          code: code === "RUN_NOT_TERMINAL" ? "run_not_terminal" : "run_not_settled",
          message: code === "RUN_NOT_TERMINAL"
            ? "Run must be terminal before evaluation."
            : "Run runtime resources must settle before evaluation.",
        });
      }
      if (code === "UNSUPPORTED_EVALUATOR") {
        return res.status(400).json({
          code: "unsupported_evaluator",
          message: "Evaluator must be none, deterministic-v1, or a registered model evaluator.",
        });
      }
      return res.status(500).json({
        code: "evaluation_failed",
        message: error instanceof Error ? error.message : "Evaluation failed.",
      });
    }
  });

  app.get("/api/runs/:runId/evaluations", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    if (!getRun(runId)) return res.status(404).json({ code: "not_found", message: "Run not found." });
    return res.json({ items: listEvaluations(runId) });
  });

  app.get("/api/runs/:runId/evaluations/:evaluationId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const evaluationId = getSingleParam(req.params.evaluationId);
    if (!runId || !evaluationId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and evaluationId are required." });
    }
    if (!getRun(runId)) return res.status(404).json({ code: "not_found", message: "Run not found." });
    const evaluation = getEvaluation(runId, evaluationId);
    if (!evaluation) return res.status(404).json({ code: "not_found", message: "Evaluation not found." });
    return res.json(evaluation);
  });

  app.get("/api/runs/:runId/trace", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    if (!getRun(runId)) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    const kind = getSingleParam(req.query.kind);
    const allowedKinds = new Set<TraceSpanKind>([
      "run", "node", "job", "model", "tool", "handoff", "artifact", "control",
    ]);
    if (kind && !allowedKinds.has(kind as TraceSpanKind)) {
      return res.status(400).json({ code: "invalid_request", message: "Unsupported trace span kind." });
    }
    try {
      return res.json(buildTraceProjection({
        runId,
        nodeRunId: getSingleParam(req.query.node_run_id),
        kind: kind as TraceSpanKind | null,
        cursor: getSingleParam(req.query.cursor),
        limit: getPositiveNumberQueryParam(req.query.limit) || 200,
      }));
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_TRACE_CURSOR") {
        return res.status(400).json({ code: "invalid_cursor", message: "Trace cursor is invalid." });
      }
      throw error;
    }
  });

  app.post("/api/runs/:runId/replays", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    try {
      const outcome = createOrGetReplay(runId);
      return res.status(outcome.created ? 201 : 200).json(outcome.result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_EVIDENCE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Run evidence was not found." });
      }
      throw error;
    }
  });

  app.get("/api/runs/:runId/replays/:replayId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const replayId = getSingleParam(req.params.replayId);
    if (!runId || !replayId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and replayId are required." });
    }
    const replay = getReplay(runId, replayId);
    return replay
      ? res.json(replay)
      : res.status(404).json({ code: "not_found", message: "Replay was not found." });
  });

  app.post("/api/runs/:runId/replay-plans", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      (body.scorecard_id !== undefined && typeof body.scorecard_id !== "string") ||
      (body.evaluation_id !== undefined && typeof body.evaluation_id !== "string")
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "scorecard_id and evaluation_id must be strings when provided.",
      });
    }
    try {
      const outcome = createOrGetReplayPlan(runId, {
        scorecardId: typeof body.scorecard_id === "string" ? body.scorecard_id.trim() : null,
        evaluationId: typeof body.evaluation_id === "string" ? body.evaluation_id.trim() : null,
      });
      return res.status(outcome.created ? 201 : 200).json(outcome.result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "RUN_EVIDENCE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Run evidence was not found." });
      }
      if (code === "SCORECARD_NOT_FOUND" || code === "EVALUATION_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: code === "SCORECARD_NOT_FOUND" ? "Scorecard was not found." : "Evaluation was not found.",
        });
      }
      throw error;
    }
  });

  app.get("/api/runs/:runId/replay-plans/:replayPlanId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const replayPlanId = getSingleParam(req.params.replayPlanId);
    if (!runId || !replayPlanId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and replayPlanId are required." });
    }
    const replayPlan = getReplayPlan(runId, replayPlanId);
    return replayPlan
      ? res.json(replayPlan)
      : res.status(404).json({ code: "not_found", message: "Replay plan was not found." });
  });

  app.post("/api/runs/:runId/reruns", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      typeof body.reason !== "string" ||
      !body.reason.trim() ||
      (body.input_overrides !== undefined && !isPlainObject(body.input_overrides))
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "reason is required and input_overrides must be an object when provided.",
      });
    }
    const idempotencyKey = req.header("idempotency-key")?.trim() || null;
    try {
      const outcome = createOrGetRerun({
        sourceRunId: runId,
        reason: body.reason.trim(),
        inputOverrides: isPlainObject(body.input_overrides) ? body.input_overrides : {},
        idempotencyKey,
        workflowAuthorityKey: (() => {
          const linkedSessionId = getSessionIdsLinkedToRun(runId)[0];
          return linkedSessionId ? workflowAuthorityKeyForSession(linkedSessionId) : null;
        })(),
      });
      if (outcome.created && outcome.readyNodeRunIds.length > 0) {
        if (options?.dispatcher) queueReadyNodes(outcome.run.run_id);
        else executionAdapter.enqueueRun(outcome.run.run_id);
      }
      return res.status(outcome.created ? 201 : 200).json({
        run_id: outcome.run.run_id,
        status: outcome.run.status,
        source_run_id: outcome.run.source_run_id,
        rerun_reason: outcome.run.rerun_reason,
        rerun_idempotency_key: outcome.run.rerun_idempotency_key,
        route: outcome.route,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "SOURCE_RUN_NOT_FOUND" || code === "RERUN_ROUTE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Source run was not found." });
      }
      if (code === "SOURCE_RUN_NOT_TERMINAL") {
        return res.status(409).json({ code: "source_run_not_terminal", message: "Source run must be terminal before rerun." });
      }
      if (code === "IDEMPOTENCY_KEY_CONFLICT") {
        return res.status(409).json({ code: "idempotency_key_conflict", message: "Idempotency-Key is already bound to another source run." });
      }
      if (code === "RERUN_WORKFLOW_BUSY") {
        return res.status(409).json({ code: "workflow_busy", message: "The workflow is already being executed by another scheduler." });
      }
      throw error;
    }
  });

  app.get("/api/runs/:runId/events", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json({
      items: listRunEvents(runId),
    });
  });

  app.get("/api/runs/:runId/artifacts", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json({
      items: listArtifacts(runId).map((artifact) => ({
        ...artifact,
        storage_uri: runtimeArtifactDownloadUri(runId, artifact.artifact_id),
      })),
    });
  });

  app.get("/api/runs/:runId/artifacts/:artifactId/download", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const artifactId = getSingleParam(req.params.artifactId);
    if (!runId || !artifactId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and artifactId are required." });
    }
    if (!getRun(runId)) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    const artifact = listArtifacts(runId).find((item) => item.artifact_id === artifactId);
    if (!artifact) {
      return res.status(404).json({ code: "not_found", message: "Artifact not found." });
    }
    const filePath = resolveRuntimeArtifactPath(runId, artifact);
    if (!filePath) {
      return res.status(404).json({ code: "artifact_file_unavailable", message: "Artifact file is no longer available in the Worker workspace." });
    }
    const fallbackName = artifact.name.replace(/[^a-z0-9._-]+/giu, "-") || "artifact.bin";
    res.setHeader("content-type", artifact.mime_type || "application/octet-stream");
    res.setHeader(
      "content-disposition",
      `attachment; filename="${fallbackName.replace(/[^\x20-\x7e]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
    );
    res.setHeader("cache-control", "private, no-store");
    return res.sendFile(filePath);
  });

  app.get("/api/runs/:runId/artifacts/:artifactId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const artifactId = getSingleParam(req.params.artifactId);
    if (!runId || !artifactId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and artifactId are required." });
    }
    if (!getRun(runId)) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    const artifact = listArtifacts(runId).find((item) => item.artifact_id === artifactId);
    if (!artifact) {
      return res.status(404).json({ code: "not_found", message: "Artifact not found." });
    }
    const filePath = resolveRuntimeArtifactPath(runId, artifact);
    if (!filePath) {
      return res.status(404).json({ code: "artifact_file_unavailable", message: "Artifact file is no longer available in the Worker workspace." });
    }
    const mimeType = artifact.mime_type.toLowerCase();
    const textPreview =
      mimeType.startsWith("text/") ||
      /(?:json|xml|yaml|toml|javascript|typescript|sql|svg)/u.test(mimeType);
    const content = textPreview && artifact.size_bytes <= 1024 * 1024
      ? fs.readFileSync(filePath, "utf8")
      : "";
    const previewKind = textPreview
      ? mimeType.includes("markdown") ? "markdown" : "text"
      : mimeType.startsWith("image/")
        ? "image"
        : mimeType === "application/pdf"
          ? "pdf"
          : "binary";
    return res.json({
      artifact: {
        ...artifact,
        storage_uri: runtimeArtifactDownloadUri(runId, artifact.artifact_id),
      },
      content,
      preview_kind: previewKind,
      download_uri: runtimeArtifactDownloadUri(runId, artifact.artifact_id),
      preview_uri: `${runtimeArtifactDownloadUri(runId, artifact.artifact_id)}?inline=1`,
      previous_artifact_id: null,
      versions: [{
        ...artifact,
        storage_uri: runtimeArtifactDownloadUri(runId, artifact.artifact_id),
      }],
    });
  });

  app.get("/api/runs/:runId/plan", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    const plan = getRunPlan(runId);
    if (!plan) {
      return res.status(404).json({
        code: "not_found",
        message: "Run plan not found.",
      });
    }

    return res.json(plan);
  });

  app.get("/api/runs/:runId/graph", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    const plan = getRunPlan(runId);
    if (!plan) {
      return res.status(404).json({
        code: "not_found",
        message: "Run plan not found.",
      });
    }

    return res.json(
      buildRuntimeGraphSummary({
        run,
        plan,
        nodeRuns: listNodeRuns(runId),
        handoffs: listNodeHandoffRecords(runId),
      }),
    );
  });

  app.get("/api/runs/:runId/runtime", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }
    const projection = buildRuntimeRunProjection(runId);
    if (!projection) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }
    return res.json(projection);
  });

  app.get("/api/runs/:runId/recovery", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    return res.json(buildRuntimeRecoveryView(runId));
  });

  app.post("/api/runs/:runId/recovery/scan", async (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) return res.status(400).json({ code: "invalid_request", message: "runId is required." });
    const outcome = await scanRuntimeTimeouts({
      engine: runtimeEngine,
      dispatcher: options?.dispatcher,
      provisioner: options?.provisioner,
      runId,
    });
    return res.json({ ...outcome, recovery: buildRuntimeRecoveryView(runId) });
  });

  app.post("/api/runs/:runId/nodes/:nodeRunId/recovery-replays", async (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const nodeRunId = getSingleParam(req.params.nodeRunId);
    if (!runId || !nodeRunId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and nodeRunId are required." });
    }
    const idempotencyKey = req.header("idempotency-key")?.trim();
    if (!idempotencyKey) {
      return res.status(400).json({ code: "idempotency_key_required", message: "Idempotency-Key is required." });
    }
    try {
      const outcome = await createOrGetFailureReplay({
        engine: runtimeEngine,
        runId,
        nodeRunId,
        idempotencyKey,
        requestedBy: requestActor(req, "operator"),
      });
      return res.status(outcome.created ? 201 : 200).json(outcome.result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "NODE_NOT_FOUND" || code === "FAILED_JOB_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: code === "NODE_NOT_FOUND" ? "Node was not found." : "Failed source job was not found." });
      }
      if (code === "NODE_NOT_FAILED" || code === "REPLAY_CONFLICT" || code === "IDEMPOTENCY_CONFLICT") {
        return res.status(409).json({
          code: code.toLowerCase(),
          message: code === "NODE_NOT_FAILED"
            ? "Failure replay requires a failed or cancelled node."
            : code === "IDEMPOTENCY_CONFLICT"
              ? "Idempotency-Key is already bound to another node replay."
              : "Failure replay is blocked while an execution or Runtime Worker lease is unsettled.",
        });
      }
      throw error;
    }
  });

  app.get("/api/runs/:runId/recovery-replays/:replayId", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const replayId = getSingleParam(req.params.replayId);
    if (!runId || !replayId) {
      return res.status(400).json({ code: "invalid_request", message: "runId and replayId are required." });
    }
    const replay = getExecutionReplay(runId, replayId);
    return replay
      ? res.json(executionReplayView(replay))
      : res.status(404).json({ code: "not_found", message: "Failure replay was not found." });
  });

  app.get("/api/runs/:runId/nodes", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    const run = getRun(runId);
    if (!run) {
      return res.status(404).json({
        code: "not_found",
        message: "Run not found.",
      });
    }

    return res.json({
      items: listNodeRuns(runId),
    });
  });

  registerInternalOpsRoutes(app, executionAdapter);

  app.post("/api/runs/:runId/actions/pause", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    try {
      const result = applyRunAction(runId, "pause");
      notifyRuntimeRunAction(runId, "pause");
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Run not found.",
        });
      }

      return res.status(409).json({
        code: "invalid_run_state",
        message: "Run cannot be paused in its current state.",
      });
    }
  });

  app.post("/api/runs/:runId/actions/resume", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    try {
      const result = applyRunAction(runId, "resume");
      notifyRuntimeRunAction(runId, "resume");
      queueReadyNodes(runId);
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Run not found.",
        });
      }

      return res.status(409).json({
        code: "invalid_run_state",
        message: "Run cannot be resumed in its current state.",
      });
    }
  });

  app.post("/api/runs/:runId/actions/cancel", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    if (!runId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId is required.",
      });
    }

    try {
      const result = applyRunAction(runId, "cancel");
      notifyRuntimeRunAction(runId, "cancel");
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Run not found.",
        });
      }

      return res.status(409).json({
        code: "invalid_run_state",
        message: "Run cannot be cancelled in its current state.",
      });
    }
  });

  app.post("/api/runs/:runId/nodes/:nodeRunId/actions/retry", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const nodeRunId = getSingleParam(req.params.nodeRunId);
    if (!runId || !nodeRunId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId and nodeRunId are required.",
      });
    }

    try {
      const result = applyNodeAction(runId, nodeRunId, "retry");
      notifyRuntimeNodeAction(runId, nodeRunId, "retry");
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Run not found.",
        });
      }
      if (error instanceof Error && error.message === "NODE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Node run not found.",
        });
      }

      return res.status(409).json({
        code: "invalid_node_state",
        message: "Node cannot be retried in its current state.",
      });
    }
  });

  app.post("/api/runs/:runId/nodes/:nodeRunId/actions/skip", (req: Request, res: Response) => {
    const runId = getSingleParam(req.params.runId);
    const nodeRunId = getSingleParam(req.params.nodeRunId);
    if (!runId || !nodeRunId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "runId and nodeRunId are required.",
      });
    }

    try {
      const result = applyNodeAction(runId, nodeRunId, "skip");
      notifyRuntimeNodeAction(runId, nodeRunId, "skip");
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "RUN_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Run not found.",
        });
      }
      if (error instanceof Error && error.message === "NODE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Node run not found.",
        });
      }

      return res.status(409).json({
        code: "invalid_node_state",
        message: "Node cannot be skipped in its current state.",
      });
    }
  });
}
