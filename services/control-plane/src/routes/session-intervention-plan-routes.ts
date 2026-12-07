import type { MissionSpecSummary, MissionSnapshot, PlannerTemplateSelectionResponse, PlannerValidationResult, PlannerRegistryRecommendation, WorkspaceBindingAccess, WorkspaceBindingScope, WorkspaceBindingStatus, RunRouteSnapshot } from "../types.js";
import type { PersistedMissionRouteState, PersistedMissionRevisionLineage } from "../app-helpers/session-route-types.js";
import type { SessionInterventionKind, DagPatchGraphPreview, MissionSpecContract, CreateTemplateRequest, CreateDagProposalRequest, SupersedeDagProposalRequest, RunValidationMode } from "../types.js";
import type { RunAction, NodeAction } from "../control-actions.js";
import { isSupersedeDagProposalBody } from "../app-request-validators.js";
import { getSession, saveSession } from "../session-store.js";
import { getDagProposal, updateDagProposal } from "../dag-proposal-store.js";
import { assertTaskExecutionRouteAllowsOrchestration } from "../task-execution-route.js";
import { nowIso } from "../utils.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { isCreateSessionInterventionBody, isPlanSessionBody, isSessionDagDraftBody, isReviseSessionPlanBody, isConfirmSessionPlanBody, isCreateDagProposalBody, isUpdateDagProposalAssignmentsBody, normalizeDagProposalAssignment, isConfirmDagProposalBody, isRejectDagProposalBody } from "../app-request-validators.js";
import { getRun, saveRun } from "../run-store.js";
import type { SessionInterventionStatus, DagPatchOperationOutcome, DagPatchOperation, DagPatchTopologySnapshot, RunPlanRecord, WorkflowEdge, DagPatchRecord, SessionRecord, SessionMessageRecord, DagProposalRecord, AgentDagRecord } from "../types.js";
import { isPlainObject, slugify, generateNodeRunId } from "../utils.js";
import { createSessionIntervention } from "../session-intervention-store.js";
import { createDagPatch, getDagPatch, updateDagPatch } from "../dag-patch-store.js";
import { getRunPlan, saveRunPlan } from "../run-plan-store.js";
import { listNodeRuns, saveNodeRuns } from "../node-run-store.js";
import { getCompiledNode, unlockReadyNodeRuns, getMutableNodeRun } from "../node-scheduler.js";
import { createEmptyExecutionRef } from "../execution-ref.js";
import { appendRunEvent } from "../event-store.js";
import { applyRunAction, applyNodeAction } from "../control-actions.js";
import { getAgentDag } from "../agent-orchestration-store.js";
import { appendAgentDagEvent } from "../agent-dag-event-store.js";
import { listSessionAttachments, deleteSessionAttachment } from "../session-attachment-store.js";
import { listSessionInputAttachments } from "../conversation-artifact-sources.js";
import { registerProposalReviewRoutes } from "./proposal-review-routes.js";
import { listSessionDagProposals, refreshDagProposalCapabilityPlan } from "../dag-proposal-store.js";
import { upgradeLegacyDagProposal, evaluateExplicitDagIntentConformance, DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION, compileDagProposalToAgentDag, proposalSettledPaths } from "../orchestration-protocol.js";
import { getConversationCapabilityToolNames } from "../conversation-tools.js";
import { resolveSessionAgentBinding } from "../agent-runtime-store.js";
import { getActiveSessionWorkspaceBinding } from "../workspace-binding-store.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../task-checkpoint-store.js";
import { requestActor, proposalApprovalActor, sendDomainError } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface SessionInterventionPlanRoutesDependencies {
  captureDagPatchTopology: (runId: string | null) => DagPatchTopologySnapshot | null;
  inferInterventionKind: (content: string) => SessionInterventionKind;
  getSessionLinkedRunIds: (sessionId: string) => string[];
  resolveInterventionStatus: (kind: SessionInterventionKind) => SessionInterventionStatus;
  summarizeInterventionContent: (content: string) => string;
  buildDagPatchProposal: (input: { kind: SessionInterventionKind; runId: string | null; nodeRunId: string | null; summary: string; metadata?: Record<string, unknown>; }) => Omit<DagPatchRecord, "patch_id" | "session_id" | "run_id" | "intervention_id" | "requested_by" | "created_at" | "updated_at" | "applied_at" | "applied_by" | "rejected_at" | "rejected_by" | "operation_outcomes" | "application_errors" | "resumed_topology" | "graph_preview" | "metadata"> & { metadata: Record<string, unknown>; };
  buildDagPatchGraphPreview: (input: { runId: string | null; operations: DagPatchOperation[]; actualTopology?: DagPatchTopologySnapshot | null; previousPreview?: DagPatchGraphPreview | null; }) => DagPatchGraphPreview | null;
  buildInterventionIntent: (kind: SessionInterventionKind) => string;
  appendSessionMessage: (input: { sessionId: string; role: SessionMessageRecord["role"]; kind: SessionMessageRecord["kind"]; content: Record<string, unknown>; linkedRunId?: string | null; linkedNodeRunId?: string | null; createdAt?: string; }) => SessionMessageRecord;
  buildInterventionReceipt: (input: { kind: SessionInterventionKind; runId: string | null; summary: string; patchId?: string | null; applyReady?: boolean; }) => string;
  getSessionMetadataObject: (session: SessionRecord) => Record<string, unknown>;
  syncSessionWorkingState: (sessionId: string, session: SessionRecord) => void;
  buildSessionSummary: (sessionId: string) => { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null;
  buildSessionThreadMessages: (sessionId: string, options?: { persistedMessageLimit?: number; }) => SessionMessageRecord[];
  resolveMaxParallelNodes: (plan: RunPlanRecord) => number;
  notifyRuntimeRunAction: (runId: string, action: RunAction) => void;
  queueReadyNodes: (runId: string) => void;
  notifyRuntimeNodeAction: (runId: string, nodeRunId: string, action: NodeAction) => void;
  resolveRequestedParallelism: (value: unknown) => number | null;
  getLatestSessionGoal: (sessionId: string) => string | null;
  performSessionPlan: (input: { sessionId: string; session: SessionRecord; latestGoal: string; templateId?: string; draftMessageId?: string; inputs?: Record<string, unknown>; }) => Promise<{ ok: false; status: number; body: { code: string; message: string; }; templateId?: undefined; recommendation?: undefined; inputs?: undefined; priorPlanCount?: undefined; previousPlanCard?: undefined; sourcePlanConfig?: undefined; draftTemplate?: undefined; } | { ok: true; status: number; body: { session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; recommendation: PlannerTemplateSelectionResponse | null; candidate_plan: RunPlanRecord; validation: PlannerValidationResult; messages: SessionMessageRecord[]; }; planOptionsCard: SessionMessageRecord; }>;
  performSessionDagDraft: (input: { sessionId: string; session: SessionRecord; latestGoal: string; templateId?: string; inputs?: Record<string, unknown>; maxAgentNodes?: number; }) => Promise<{ session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; draft_template: CreateTemplateRequest & { template_id: string; }; template_recommendation: PlannerTemplateSelectionResponse | null; registry_recommendations: PlannerRegistryRecommendation[]; validation: PlannerValidationResult; planner_context: { planner_model: string; intent_tokens: string[]; source_template_id: string | null; draft_strategy: "template_variant" | "registry_synthesis"; human_confirmation_required: boolean; provider_id?: string; requested_provider_id?: string; requested_model?: string; orchestrator_agent_id?: string; orchestrator_system_prompt?: string; preferred_agent_ids?: string[]; prefer_domain_match?: boolean; default_max_agent_nodes?: number; require_review?: boolean; fallback_used?: boolean; fallback_reason?: string; }; proposal: DagProposalRecord; messages: SessionMessageRecord[]; draftMessage: SessionMessageRecord; }>;
  performSessionRevise: (input: { sessionId: string; session: SessionRecord; latestGoal: string; instructions: string; revision?: number; option?: "primary" | "alternative"; appendRequestMessage?: boolean; }) => Promise<{ ok: false; status: number; body: { code: string; message: string; session?: undefined; recommendation?: undefined; candidate_plan?: undefined; validation?: undefined; messages?: undefined; }; planOptionsCard?: undefined; } | { ok: true; status: number; body: { session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; recommendation: PlannerTemplateSelectionResponse | null; candidate_plan: RunPlanRecord; validation: PlannerValidationResult; messages: SessionMessageRecord[]; code?: undefined; message?: undefined; }; planOptionsCard: SessionMessageRecord; }>;
  getPlanningMessageByRevision: (sessionId: string, revision: number) => SessionMessageRecord | null;
  getSessionRouteStaleState: (sessionId: string, session: SessionRecord) => { planStale: boolean; staleReason: string | null; };
  extractPlanOptionExecutionConfig: (message: SessionMessageRecord | null) => { revision: number | null; option: "primary" | "alternative"; intent: string | null; template_id: string | null; execution_template_id: string | null; inputs: Record<string, unknown>; } | null;
  createDagProposalForSession: (input: { sessionId: string; session: SessionRecord; latestGoal: string; body: CreateDagProposalRequest | SupersedeDagProposalRequest; supersedesProposalId?: string | null; }) => Promise<{ ok: true; status: 201; proposal: DagProposalRecord; } | { ok: false; status: number; body: Record<string, unknown>; }>;
  captureAgentDagCoordinationContext: (session: SessionRecord) => void;
  performSessionRun: (input: { sessionId: string; session: SessionRecord; latestGoal: string; templateId?: string; inputs?: Record<string, unknown>; validationMode?: RunValidationMode; planRevision?: number; planOption?: "primary" | "alternative"; proposalId?: string; }) => Promise<{ ok: false; status: number; body: { code: string; message: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: true; status: number; body: { execution_kind: string; agent_dag_id: string; proposal_id: string; status: string; already_running: boolean; terminal: boolean; agent_dag: AgentDagRecord; session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; messages: SessionMessageRecord[]; code?: undefined; message?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage: SessionMessageRecord; } | { ok: false; status: number; body: { code: string; message: string; required_path: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; agent_dag_id: string; required_path: string; execution_kind?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; workspace_binding: { binding_id: string; session_id: string; workspace_id: string; display_name: string; access: WorkspaceBindingAccess; scope: WorkspaceBindingScope; status: WorkspaceBindingStatus; expires_at: string | null; updated_at: string; } | null; requested_access: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; validation?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: false; status: number; body: { code: string; message: string; validation: PlannerValidationResult; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; template_id?: undefined; }; runMessage?: undefined; } | { ok: true; status: number; body: { session: { session_id: string; title: string; status: "failed" | "draft" | "running" | "waiting_human" | "completed" | "cancelled" | "planning" | "ready_to_run"; created_by: string; created_at: string; updated_at: string; current_goal: string | null; current_plan_summary: string | null; latest_run_id: string | null; active_run_ids: string[]; last_orchestrator_message_id: string | null; confirmed_plan_revision: number | null; confirmed_plan_option: "primary" | "alternative" | null; confirmed_proposal_id: string | null; archived: boolean; archived_at: string | null; archived_by: string | null; hidden: boolean; hidden_at: string | null; hidden_by: string | null; metadata: { workspace_state: Record<string, unknown>; mission_route_state: PersistedMissionRouteState; mission_requested_outputs: string[]; mission_revision_lineage: PersistedMissionRevisionLineage; mission_spec_contract: MissionSpecContract; }; mission_spec: MissionSpecSummary; mission_spec_contract: MissionSpecContract; mission_snapshot: MissionSnapshot; working_goal: string | null; constraints_summary: string | null; open_question_count: number; pending_decision: string | null; latest_orchestrator_intent: string | null; workspace_state: Record<string, unknown>; message_count: number; } | null; messages: SessionMessageRecord[]; run_id: string; status: "failed" | "draft" | "running" | "waiting_human" | "paused" | "completed" | "cancelled" | "queued" | "blocked"; route: RunRouteSnapshot; validation: PlannerValidationResult; code?: undefined; message?: undefined; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; required_path?: undefined; workspace_binding?: undefined; requested_access?: undefined; template_id?: undefined; }; runMessage: SessionMessageRecord; } | { ok: false; status: number; body: { code: string; message: string; template_id: string; required_path: string; execution_kind?: undefined; agent_dag_id?: undefined; proposal_id?: undefined; status?: undefined; already_running?: undefined; terminal?: undefined; agent_dag?: undefined; session?: undefined; messages?: undefined; workspace_binding?: undefined; requested_access?: undefined; validation?: undefined; }; runMessage?: undefined; }>;
  clearSessionRouteStaleState: (session: SessionRecord) => Record<string, unknown>;
}

export function registerSessionInterventionPlanRoutes(app: Express, dependencies: SessionInterventionPlanRoutesDependencies): void {
  const {
    captureDagPatchTopology,
    inferInterventionKind,
    getSessionLinkedRunIds,
    resolveInterventionStatus,
    summarizeInterventionContent,
    buildDagPatchProposal,
    buildDagPatchGraphPreview,
    buildInterventionIntent,
    appendSessionMessage,
    buildInterventionReceipt,
    getSessionMetadataObject,
    syncSessionWorkingState,
    buildSessionSummary,
    buildSessionThreadMessages,
    resolveMaxParallelNodes,
    notifyRuntimeRunAction,
    queueReadyNodes,
    notifyRuntimeNodeAction,
    resolveRequestedParallelism,
    getLatestSessionGoal,
    performSessionPlan,
    performSessionDagDraft,
    performSessionRevise,
    getPlanningMessageByRevision,
    getSessionRouteStaleState,
    extractPlanOptionExecutionConfig,
    createDagProposalForSession,
    captureAgentDagCoordinationContext,
    performSessionRun,
    clearSessionRouteStaleState,
  } = dependencies;

  app.post("/api/sessions/:sessionId/interventions", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isCreateSessionInterventionBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "content is required; kind, target_run_id, target_node_run_id, and metadata must match the intervention schema when provided.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const content = req.body.content.trim();
    const kind = req.body.kind || inferInterventionKind(content);
    const linkedRunIds = getSessionLinkedRunIds(sessionId);
    const requestedRunId =
      typeof req.body.target_run_id === "string" && req.body.target_run_id.trim()
        ? req.body.target_run_id.trim()
        : null;
    const runId = requestedRunId || session.latest_run_id || linkedRunIds[linkedRunIds.length - 1] || null;
    if (requestedRunId && !getRun(requestedRunId)) {
      return res.status(404).json({
        code: "run_not_found",
        message: "Target run not found.",
      });
    }

    const targetRun = runId ? getRun(runId) : null;
    const activeRuntime =
      !!targetRun &&
      ["queued", "running", "waiting_human", "paused", "blocked"].includes(targetRun.status);
    const status: SessionInterventionStatus =
      activeRuntime ? resolveInterventionStatus(kind) : "queued_for_next_pass";
    const nodeRunId =
      typeof req.body.target_node_run_id === "string" && req.body.target_node_run_id.trim()
        ? req.body.target_node_run_id.trim()
        : null;
    const summary = summarizeInterventionContent(content);
    const requestMetadata = isPlainObject(req.body.metadata) ? req.body.metadata : {};
    const patchProposal = buildDagPatchProposal({
      kind,
      runId,
      nodeRunId,
      summary,
      metadata: requestMetadata,
    });
    const graphPreview = buildDagPatchGraphPreview({
      runId,
      operations: patchProposal.operations,
    });
    const patchPreview = {
      supported: patchProposal.status === "needs_confirmation",
      reason: patchProposal.reason,
      operations: patchProposal.operations.map((operation) => ({ ...operation })),
      graph_preview: graphPreview,
    };
    const intervention = createSessionIntervention({
      sessionId,
      runId,
      nodeRunId,
      requestedBy: session.created_by,
      kind,
      status,
      content,
      summary,
      interpretedIntent: buildInterventionIntent(kind),
      patchPreview,
      metadata: {
        ...requestMetadata,
        ...patchProposal.metadata,
      },
    });
    const dagPatch = createDagPatch({
      sessionId,
      runId,
      interventionId: intervention.intervention_id,
      requestedBy: session.created_by,
      status: patchProposal.status,
      reason: patchProposal.reason,
      summary: patchProposal.summary,
      operations: patchProposal.operations,
      requiresConfirmation: patchProposal.requires_confirmation,
      applySupported: patchProposal.apply_supported,
      unsupportedReason: patchProposal.unsupported_reason,
      graphPreview,
      metadata: {
        intervention_kind: kind,
        intervention_status: status,
        graph_preview: graphPreview,
        ...patchProposal.metadata,
      },
      createdAt: intervention.created_at,
    });
    const userMessage = appendSessionMessage({
      sessionId,
      role: "user",
      kind: "text",
      content: {
        text: content,
        intervention_id: intervention.intervention_id,
        target_run_id: runId,
        target_node_run_id: nodeRunId,
      },
      linkedRunId: runId,
      linkedNodeRunId: nodeRunId,
      createdAt: intervention.created_at,
    });
    const orchestratorMessage = appendSessionMessage({
      sessionId,
      role: "orchestrator",
      kind: "text",
      content: {
        text: buildInterventionReceipt({
          kind,
          runId,
          summary,
          patchId: dagPatch.status === "needs_confirmation" ? dagPatch.patch_id : null,
          applyReady: dagPatch.apply_supported,
        }),
        intervention_id: intervention.intervention_id,
        patch_id: dagPatch.patch_id,
        intervention_kind: kind,
        intervention_status: status,
        patch_supported: patchPreview.supported,
      },
      linkedRunId: runId,
      linkedNodeRunId: nodeRunId,
      createdAt: intervention.created_at,
    });

    session.metadata = {
      ...getSessionMetadataObject(session),
      latest_intervention_id: intervention.intervention_id,
      latest_intervention_kind: kind,
      latest_dag_patch_id: dagPatch.patch_id,
      latest_dag_patch_status: dagPatch.status,
      latest_orchestrator_intent: "runtime_intervention",
      pending_decision:
        dagPatch.status === "needs_confirmation"
          ? dagPatch.apply_supported
            ? "A DAG patch proposal is ready for review and can be applied with confirmation."
            : "A DAG patch proposal is ready for review; some operations are not yet wired to a live apply path."
          : kind === "guidance"
            ? "The runtime guidance is captured for the next orchestration pass."
            : "The runtime intervention is captured, but no safely applicable DAG patch was inferred.",
    };
    session.last_orchestrator_message_id = orchestratorMessage.message_id;
    session.updated_at = orchestratorMessage.created_at;
    syncSessionWorkingState(sessionId, session);
    saveSession(session);

    return res.status(201).json({
      session: buildSessionSummary(sessionId),
      intervention,
      messages: buildSessionThreadMessages(sessionId).filter(
        (message) =>
          message.message_id === userMessage.message_id ||
          message.message_id === orchestratorMessage.message_id ||
          message.content.intervention_id === intervention.intervention_id ||
          message.content.patch_id === dagPatch.patch_id,
      ),
    });
  });

  type PatchOperationOutcome = DagPatchOperationOutcome;

  function createPatchOperationOutcome(operation: {
    op: DagPatchOperation["op"];
    node_run_id?: string | null;
    node_id?: string | null;
    node_name?: string | null;
  }): PatchOperationOutcome {
    return {
      op: operation.op,
      node_run_id: operation.node_run_id || null,
      node_id: operation.node_id || null,
      node_name: operation.node_name || null,
      applied: false,
      error: null,
      details: {},
    };
  }

  function buildPatchedNodeBase(input: {
    runId: string;
    plan: RunPlanRecord;
    requestedStep: string;
    targetNodeId: string | null;
    targetNodeRunId: string | null;
  }) {
    const requestedStep = input.requestedStep.trim() || "Additional task step";
    const run = getRun(input.runId);
    const nodeRuns = listNodeRuns(input.runId);
    const templateBindingNode =
      input.targetNodeRunId
        ? getCompiledNode(input.plan, input.targetNodeRunId)
        : null;
    const fallbackNode =
      templateBindingNode ||
      input.plan.compiled_nodes.find((node) => node.type !== "end") ||
      input.plan.compiled_nodes[0] ||
      null;
    const endNode =
      input.plan.compiled_nodes.find((node) => node.type === "end") || null;
    const nodeIdBase = slugify(requestedStep).slice(0, 40) || "runtime-added-step";
    const uniqueSuffix = Math.random().toString(36).slice(2, 7);
    const nodeId = `${nodeIdBase}-${uniqueSuffix}`;
    const nodeRunId = generateNodeRunId(nodeId);
    const inboundNodeId =
      input.targetNodeId ||
      templateBindingNode?.node_id ||
      fallbackNode?.node_id ||
      null;

    const inheritedAllowedSkills = Array.isArray(fallbackNode?.allowed_skills)
      ? [...fallbackNode.allowed_skills]
      : [];
    const inheritedAllowedTools = Array.isArray(fallbackNode?.allowed_tools)
      ? [...fallbackNode.allowed_tools]
      : [];

    const compiledNode: RunPlanRecord["compiled_nodes"][number] = {
      node_run_id: nodeRunId,
      node_id: nodeId,
      name: requestedStep,
      type: "agent_task",
      agent_id: fallbackNode?.agent_binding_snapshot?.agent_id || fallbackNode?.agent_id || null,
      agent_version: fallbackNode?.agent_binding_snapshot?.agent_version || fallbackNode?.agent_version || null,
      agent_binding_snapshot: fallbackNode?.agent_binding_snapshot || null,
      runtime_agent_ref: fallbackNode?.runtime_agent_ref ?? null,
      agent_runtime: fallbackNode?.agent_runtime ?? null,
      harness_profile: fallbackNode?.harness_profile ?? null,
      allowed_skills: inheritedAllowedSkills,
      allowed_tools: inheritedAllowedTools,
      approval_kind: fallbackNode?.approval_kind || null,
      human_input_schema: fallbackNode?.human_input_schema || null,
      status: inboundNodeId ? "pending" : "ready",
      retry_policy: {
        max_attempts: fallbackNode?.retry_policy.max_attempts || 1,
        attempt: 0,
      },
      timeout_seconds: fallbackNode?.timeout_seconds || 900,
      parallelism_budget: fallbackNode?.parallelism_budget || 1,
      input_payload: {
        run_inputs: run?.inputs || {},
        node_config: {
          runtime_patch_requested_step: requestedStep,
          source_patch_target_node_id: inboundNodeId,
        },
      },
      output_contract:
        fallbackNode && isPlainObject(fallbackNode.output_contract)
          ? { ...fallbackNode.output_contract }
          : {},
      execution_ref: createEmptyExecutionRef(),
      registry_provenance:
        fallbackNode && isPlainObject(fallbackNode.registry_provenance)
          ? JSON.parse(JSON.stringify(fallbackNode.registry_provenance))
          : {
              agent_id_requested: null,
              agent_id_resolved: null,
              agent_status: null,
              agent_source: "none",
              runtime_agent_ref_source: "none",
              skill_bindings: [],
              tool_bindings: [],
            },
    };

    const nodeRun = {
      node_run_id: nodeRunId,
      run_id: input.runId,
      status: compiledNode.status,
      progress: {
        percent: 0,
        message: inboundNodeId ? "Waiting for dependencies" : "Ready for dispatch",
        updated_at: nowIso(),
      },
      attempt: 0,
      started_at: null,
      finished_at: null,
    };

    const insertedEdges: WorkflowEdge[] = [];
    const removedEdges: WorkflowEdge[] = [];

    if (inboundNodeId) {
      insertedEdges.push({
        from: inboundNodeId,
        to: nodeId,
        condition: null,
        label: "runtime_patch_injected",
      });
    }
    if (endNode) {
      const existingInboundToEnd = input.plan.edges.filter((edge) => edge.to === endNode.node_id);
      const edgeFromInboundToEnd =
        inboundNodeId
          ? existingInboundToEnd.find((edge) => edge.from === inboundNodeId) || null
          : null;
      if (edgeFromInboundToEnd) {
        removedEdges.push(edgeFromInboundToEnd);
      }
      insertedEdges.push({
        from: nodeId,
        to: endNode.node_id,
        condition: null,
        label: "runtime_patch_delivery",
      });
    }

    return { compiledNode, nodeRun, insertedEdges, removedEdges };
  }

  function applyAddNodeOperation(
    patch: DagPatchRecord,
    operation: DagPatchOperation,
  ): PatchOperationOutcome {
    const outcome = createPatchOperationOutcome(operation);
    if (!patch.run_id) {
      outcome.error = "missing_run_id";
      return outcome;
    }
    const plan = getRunPlan(patch.run_id);
    const run = getRun(patch.run_id);
    if (!plan || !run) {
      outcome.error = !run ? "run_not_found" : "run_plan_not_found";
      return outcome;
    }
    const requestedStep =
      isPlainObject(operation.value) && typeof operation.value.requested_step === "string"
        ? operation.value.requested_step
        : typeof operation.node_name === "string" && operation.node_name.trim()
          ? operation.node_name
          : "Additional task step";
    const nodeRuns = listNodeRuns(patch.run_id);
    const patched = buildPatchedNodeBase({
      runId: patch.run_id,
      plan,
      requestedStep,
      targetNodeId: operation.node_id || null,
      targetNodeRunId: operation.node_run_id || null,
    });

    if (plan.compiled_nodes.some((node) => node.node_id === patched.compiledNode.node_id)) {
      outcome.error = "duplicate_node_id";
      return outcome;
    }

    plan.compiled_nodes.push(patched.compiledNode);
    plan.edges = [
      ...plan.edges.filter(
        (edge) =>
          !patched.removedEdges.some(
            (removed) =>
              removed.from === edge.from &&
              removed.to === edge.to &&
              (removed.label || null) === (edge.label || null),
          ),
      ),
      ...patched.insertedEdges,
    ];
    nodeRuns.push(patched.nodeRun);
    const unlockedNodes = unlockReadyNodeRuns(plan, nodeRuns, nowIso());

    const insertedNodeRun = getMutableNodeRun(nodeRuns, patched.compiledNode.node_run_id);
    const nodeEventType = insertedNodeRun?.status === "ready" ? "node.ready" : "node.progress";
    const event = appendRunEvent({
      run_id: patch.run_id,
      node_run_id: patched.compiledNode.node_run_id,
      type: nodeEventType,
      actor_type: "operator",
      actor_id: "patch-apply",
      payload: {
        node_id: patched.compiledNode.node_id,
        node_name: patched.compiledNode.name,
        reason: "runtime_add_node_patch",
        inserted_after_node_id: operation.node_id || null,
        inserted_edges: patched.insertedEdges,
        removed_edges: patched.removedEdges,
        unlocked_node_run_ids: unlockedNodes.map((node) => node.node_run_id),
      },
      created_at: nowIso(),
    });

    run.updated_at = event.created_at;
    run.finished_at = null;
    run.last_event_id = event.event_id;
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      run.status = "running";
    }
    run.current_summary = `Inserted runtime step: ${patched.compiledNode.name}`;
    run.blocked_reason = null;
    if (run.status === "paused") {
      run.waiting_reason = "Runtime patch applied; resume when ready.";
    } else {
      run.waiting_reason = null;
    }
    if (plan.status === "completed" || plan.status === "failed" || plan.status === "cancelled") {
      plan.status = "running";
    }

    saveRun(run);
    saveRunPlan(plan);
    saveNodeRuns(patch.run_id, nodeRuns);
    outcome.applied = true;
    outcome.node_run_id = patched.compiledNode.node_run_id;
    outcome.node_id = patched.compiledNode.node_id;
    outcome.node_name = patched.compiledNode.name;
    outcome.details = {
      inserted_node_run_id: patched.compiledNode.node_run_id,
      inserted_node_id: patched.compiledNode.node_id,
      inserted_after_node_id: operation.node_id || null,
      inserted_edges: patched.insertedEdges,
      removed_edges: patched.removedEdges,
      unlocked_node_run_ids: unlockedNodes.map((node) => node.node_run_id),
      node_status: insertedNodeRun?.status || patched.compiledNode.status,
    };
    return outcome;
  }

  function applyResumeWithPatchOperation(
    patch: DagPatchRecord,
  ): PatchOperationOutcome {
    const outcome = createPatchOperationOutcome({ op: "resume_with_patch" });
    if (!patch.run_id) {
      outcome.error = "missing_run_id";
      return outcome;
    }
    const run = getRun(patch.run_id);
    if (!run) {
      outcome.error = "run_not_found";
      return outcome;
    }
    const previousStatus = run.status;
    const beforeTopology = captureDagPatchTopology(patch.run_id);
    if (run.status === "paused") {
      applyRunAction(patch.run_id, "resume", "patch-apply");
      notifyRuntimeRunAction(patch.run_id, "resume");
    } else if (
      run.status === "queued" ||
      run.status === "running" ||
      run.status === "waiting_human" ||
      run.status === "blocked"
    ) {
      queueReadyNodes(patch.run_id);
      outcome.applied = true;
      outcome.details = {
        previous_run_status: previousStatus,
        next_run_status: getRun(patch.run_id)?.status || previousStatus,
        topology_before: beforeTopology,
        topology_after: captureDagPatchTopology(patch.run_id),
      };
      return outcome;
    } else {
      outcome.error = `run_state_${run.status}`;
      return outcome;
    }
    queueReadyNodes(patch.run_id);
    outcome.applied = true;
    outcome.details = {
      previous_run_status: previousStatus,
      next_run_status: getRun(patch.run_id)?.status || "running",
      topology_before: beforeTopology,
      topology_after: captureDagPatchTopology(patch.run_id),
    };
    return outcome;
  }

  function executePatchOperation(
    patch: DagPatchRecord,
    operation: DagPatchOperation,
  ): PatchOperationOutcome {
    const outcome = createPatchOperationOutcome(operation);
    try {
      if (!operation.supported) {
        outcome.error = "operation_not_supported";
        return outcome;
      }
      if (operation.op === "pause_for_replan") {
        if (!patch.run_id) {
          outcome.error = "missing_run_id";
          return outcome;
        }
        const run = getRun(patch.run_id);
        if (!run) {
          outcome.error = "run_not_found";
          return outcome;
        }
        if (run.status !== "running") {
          outcome.error = `run_state_${run.status}`;
          outcome.applied = run.status === "paused";
          if (outcome.applied) {
            outcome.error = null;
            outcome.details = {
              previous_run_status: run.status,
              next_run_status: run.status,
            };
          }
          return outcome;
        }
        const previousStatus = run.status;
        applyRunAction(patch.run_id, "pause", "patch-apply");
        notifyRuntimeRunAction(patch.run_id, "pause");
        outcome.applied = true;
        outcome.details = {
          previous_run_status: previousStatus,
          next_run_status: getRun(patch.run_id)?.status || "paused",
        };
        return outcome;
      }
      if (operation.op === "skip_node") {
        if (!patch.run_id) {
          outcome.error = "missing_run_id";
          return outcome;
        }
        if (!operation.node_run_id) {
          outcome.error = "missing_node_run_id";
          return outcome;
        }
        const beforeTopology = captureDagPatchTopology(patch.run_id);
        const result = applyNodeAction(patch.run_id, operation.node_run_id, "skip", "patch-apply");
        notifyRuntimeNodeAction(patch.run_id, operation.node_run_id, "skip");
        queueReadyNodes(patch.run_id);
        outcome.applied = true;
        outcome.details = {
          skipped_node_run_id: result.node_run_id,
          node_status: result.status,
          topology_before: beforeTopology,
          topology_after: captureDagPatchTopology(patch.run_id),
        };
        return outcome;
      }
      if (operation.op === "change_parallelism") {
        if (!patch.run_id) {
          outcome.error = "missing_run_id";
          return outcome;
        }
        const plan = getRunPlan(patch.run_id);
        if (!plan) {
          outcome.error = "run_plan_not_found";
          return outcome;
        }
        const requestedParallelism = resolveRequestedParallelism(operation.value);
        if (!requestedParallelism) {
          outcome.error = "invalid_parallelism_value";
          return outcome;
        }
        const policySnapshot = isPlainObject(plan.policy_snapshot)
          ? { ...plan.policy_snapshot }
          : {};
        const previousParallelism = resolveMaxParallelNodes(plan);
        const beforeTopology = captureDagPatchTopology(patch.run_id);
        policySnapshot.max_parallel_nodes = requestedParallelism;
        plan.policy_snapshot = policySnapshot;
        saveRunPlan(plan);
        queueReadyNodes(patch.run_id);
        outcome.applied = true;
        outcome.details = {
          previous_parallelism: previousParallelism,
          next_parallelism: requestedParallelism,
          topology_before: beforeTopology,
          topology_after: captureDagPatchTopology(patch.run_id),
        };
        return outcome;
      }
      if (operation.op === "add_node") {
        return applyAddNodeOperation(patch, operation);
      }
      if (operation.op === "resume_with_patch") {
        return applyResumeWithPatchOperation(patch);
      }
      // record_guidance and any other op are accepted as no-op records
      if (operation.op === "record_guidance") {
        outcome.applied = true;
        outcome.details = {
          recorded: true,
        };
        return outcome;
      }
      outcome.error = "operation_not_implemented";
      return outcome;
    } catch (error) {
      outcome.error = error instanceof Error ? error.message : "unknown_error";
      return outcome;
    }
  }

  function applyDagPatchOperations(patch: DagPatchRecord): {
    operations: PatchOperationOutcome[];
    appliedCount: number;
    failedCount: number;
    applicationErrors: string[];
    resumedTopology: DagPatchTopologySnapshot | null;
  } {
    const outcomes: PatchOperationOutcome[] = [];
    let appliedCount = 0;
    let failedCount = 0;
    for (const operation of patch.operations) {
      const outcome = executePatchOperation(patch, operation);
      outcomes.push(outcome);
      if (outcome.applied) {
        appliedCount += 1;
      } else {
        failedCount += 1;
      }
    }
    const applicationErrors = outcomes
      .filter((outcome) => !outcome.applied)
      .map((outcome) => `${outcome.op}: ${outcome.error || "not_applied"}`);
    return {
      operations: outcomes,
      appliedCount,
      failedCount,
      applicationErrors,
      resumedTopology: captureDagPatchTopology(patch.run_id),
    };
  }

  function refreshSessionWorkspaceAfterPatch(
    sessionId: string,
    session: SessionRecord,
    patch: DagPatchRecord,
    decision: "applied" | "applied_with_errors" | "rejected",
    summary: string,
  ): SessionMessageRecord {
    session.metadata = {
      ...getSessionMetadataObject(session),
      latest_dag_patch_id: patch.patch_id,
      latest_dag_patch_status: patch.status,
      latest_orchestrator_intent: `patch_${decision}`,
      pending_decision:
        decision === "applied"
          ? null
          : decision === "applied_with_errors"
            ? "Some patch operations could not be applied; review the patch outcomes."
            : "Patch was rejected; the run continues unchanged.",
    };
    const orchestratorMessage = appendSessionMessage({
      sessionId,
      role: "orchestrator",
      kind: "text",
      content: {
        text: summary,
        patch_id: patch.patch_id,
        patch_status: patch.status,
        intervention_id: patch.intervention_id,
      },
      linkedRunId: patch.run_id || null,
    });
    session.last_orchestrator_message_id = orchestratorMessage.message_id;
    session.updated_at = orchestratorMessage.created_at;
    syncSessionWorkingState(sessionId, session);
    saveSession(session);
    return orchestratorMessage;
  }

  function isTerminalPatchStatus(status: DagPatchRecord["status"]): boolean {
    return (
      status === "applied" ||
      status === "applied_with_errors" ||
      status === "rejected" ||
      status === "unsupported"
    );
  }

  app.post("/api/sessions/:sessionId/patches/:patchId/confirm", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const patchId = getSingleParam(req.params.patchId);
    if (!sessionId || !patchId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and patchId are required.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    const patch = getDagPatch(sessionId, patchId);
    if (!patch) {
      return res.status(404).json({
        code: "not_found",
        message: "Patch not found.",
      });
    }
    if (isTerminalPatchStatus(patch.status)) {
      return res.status(409).json({
        code: "patch_already_resolved",
        message: `Patch is already ${patch.status} and cannot be confirmed again.`,
      });
    }
    if (!patch.apply_supported) {
      return res.status(409).json({
        code: "patch_not_apply_ready",
        message:
          patch.unsupported_reason ||
          "This patch contains operations that are not yet wired to a live apply path.",
      });
    }

    const result = applyDagPatchOperations(patch);
    const finalStatus: DagPatchRecord["status"] =
      result.failedCount === 0 ? "applied" : "applied_with_errors";
    const appliedAt = nowIso();
    const appliedBy = requestActor(req);
    const graphPreview = buildDagPatchGraphPreview({
      runId: patch.run_id,
      operations: patch.operations,
      previousPreview: patch.graph_preview || null,
      actualTopology: result.resumedTopology,
    });
    const updated = updateDagPatch(sessionId, patchId, (current) => ({
      ...current,
      status: finalStatus,
      applied_at: appliedAt,
      applied_by: appliedBy,
      operation_outcomes: result.operations,
      application_errors: result.applicationErrors,
      resumed_topology: result.resumedTopology,
      graph_preview: graphPreview,
      metadata: {
        ...current.metadata,
        applied_at: appliedAt,
        applied_by: appliedBy,
        operation_outcomes: result.operations,
        application_errors: result.applicationErrors,
        resumed_topology: result.resumedTopology,
        graph_preview: graphPreview,
      },
    }));
    if (!updated) {
      return res.status(500).json({
        code: "patch_update_failed",
        message: "Patch could not be persisted.",
      });
    }
    const sessionMetadata = getSessionMetadataObject(session);
    const dagId = typeof updated.metadata.agent_dag_id === "string"
      ? updated.metadata.agent_dag_id
      : typeof sessionMetadata.latest_agent_dag_id === "string"
        ? sessionMetadata.latest_agent_dag_id
        : updated.run_id;
    const agentDag = dagId ? getAgentDag(session.workspace_id || "default", dagId) : null;
    if (agentDag) {
      appendAgentDagEvent({
        workspaceId: agentDag.workspace_id,
        dagId: agentDag.dag_id,
        nodeId: agentDag.dag_id,
        stateRevision: agentDag.state_revision,
        type: "runtime.patch.applied",
        payload: {
          patch_id: updated.patch_id,
          status: updated.status,
          applied_by: updated.applied_by,
          applied_count: result.appliedCount,
          failed_count: result.failedCount,
          operation_types: updated.operations.map((operation) => operation.op),
        },
        idempotencyKey: `runtime.patch.applied:${updated.patch_id}`,
      });
    }
    const summaryText =
      result.failedCount === 0
        ? `Patch applied. ${result.appliedCount} operation(s) succeeded.`
        : `Patch partially applied. ${result.appliedCount} succeeded, ${result.failedCount} failed.`;
    refreshSessionWorkspaceAfterPatch(
      sessionId,
      session,
      updated,
      finalStatus === "applied" ? "applied" : "applied_with_errors",
      summaryText,
    );
    return res.status(200).json({
      session: buildSessionSummary(sessionId),
      patch: updated,
      operation_outcomes: result.operations,
    });
  });

  app.post("/api/sessions/:sessionId/patches/:patchId/reject", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const patchId = getSingleParam(req.params.patchId);
    if (!sessionId || !patchId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and patchId are required.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    const patch = getDagPatch(sessionId, patchId);
    if (!patch) {
      return res.status(404).json({
        code: "not_found",
        message: "Patch not found.",
      });
    }
    if (isTerminalPatchStatus(patch.status)) {
      return res.status(409).json({
        code: "patch_already_resolved",
        message: `Patch is already ${patch.status} and cannot be rejected again.`,
      });
    }
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "User rejected the patch proposal.";
    const rejectedAt = nowIso();
    const rejectedBy = requestActor(req);
    const updated = updateDagPatch(sessionId, patchId, (current) => ({
      ...current,
      status: "rejected",
      reason,
      rejected_at: rejectedAt,
      rejected_by: rejectedBy,
      metadata: {
        ...current.metadata,
        rejected_at: rejectedAt,
        rejected_by: rejectedBy,
        rejection_reason: reason,
      },
    }));
    if (!updated) {
      return res.status(500).json({
        code: "patch_update_failed",
        message: "Patch could not be persisted.",
      });
    }
    refreshSessionWorkspaceAfterPatch(
      sessionId,
      session,
      updated,
      "rejected",
      `Patch rejected. ${reason}`,
    );
    return res.status(200).json({
      session: buildSessionSummary(sessionId),
      patch: updated,
    });
  });

  app.post("/api/sessions/:sessionId/plan", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isPlanSessionBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "template_id must be a string and inputs must be an object when provided.",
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
        message: "Add a user task message before planning.",
      });
    }

    session.status = "planning";
    session.current_goal = latestGoal;
    session.updated_at = nowIso();
    saveSession(session);

    try {
      const result = await performSessionPlan({
        sessionId,
        session,
        latestGoal,
        templateId: req.body.template_id,
        draftMessageId: req.body.draft_message_id,
        inputs: isPlainObject(req.body.inputs) ? { ...req.body.inputs } : {},
      });
      if (!result.ok) {
        return res.status(result.status).json(result.body);
      }
      return res.status(result.status).json(result.body);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "template_not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Template must be published before it can be planned.",
        });
      }
      return res.status(400).json({
        code: "planning_failed",
        message: error instanceof Error ? error.message : "Session planning failed.",
      });
    }
  });

  app.post("/api/sessions/:sessionId/dag-draft", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isSessionDagDraftBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "template_id must be a string, inputs must be an object, and max_agent_nodes must be numeric when provided.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    try {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(session, "drafting a DAG");
      if (routeCheck.upgraded_from_direct) saveSession(session);
    } catch (error) {
      return res.status(403).json({
        code: "single_agent_route_enforced",
        message: error instanceof Error ? error.message : "Main Agent only blocks DAG drafting.",
      });
    }

    const latestGoal = getLatestSessionGoal(sessionId) || session.current_goal;
    if (!latestGoal) {
      return res.status(409).json({
        code: "session_goal_missing",
        message: "Add a user task message before drafting a DAG.",
      });
    }

    try {
      const result = await performSessionDagDraft({
        sessionId,
        session,
        latestGoal,
        templateId: req.body.template_id,
        inputs: isPlainObject(req.body.inputs) ? { ...req.body.inputs } : {},
        maxAgentNodes: req.body.max_agent_nodes,
      });
      return res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "template_not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Template must be published before it can seed a DAG draft.",
        });
      }
      return res.status(400).json({
        code: "dag_draft_failed",
        message: error instanceof Error ? error.message : "Session DAG draft failed.",
      });
    }
  });

  app.post("/api/sessions/:sessionId/plan/revise", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isReviseSessionPlanBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "instructions is required and revision must be a positive integer when provided.",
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
        message: "Add a user task message before revising a plan.",
      });
    }

    session.status = "planning";
    session.updated_at = nowIso();
    saveSession(session);

    try {
      const result = await performSessionRevise({
        sessionId,
        session,
        latestGoal,
        instructions: req.body.instructions.trim(),
        revision: req.body.revision,
        option: req.body.option,
      });
      if (!result.ok) {
        return res.status(result.status).json(result.body);
      }
      return res.status(result.status).json(result.body);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "template_not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Template must be published before it can be planned.",
        });
      }
      return res.status(400).json({
        code: "planning_failed",
        message: error instanceof Error ? error.message : "Session plan revision failed.",
      });
    }
  });

  app.post("/api/sessions/:sessionId/plan/confirm", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isConfirmSessionPlanBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "revision must be a positive integer.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const planningMessage = getPlanningMessageByRevision(sessionId, req.body.revision);
    const { planStale, staleReason } = getSessionRouteStaleState(sessionId, session);
    if (planStale) {
      return res.status(409).json({
        code: "plan_stale",
        message:
          staleReason ||
          "The current route is stale because the task brief changed. Revise the route before confirming it.",
      });
    }
    const executionConfig = extractPlanOptionExecutionConfig(
      planningMessage && planningMessage.kind === "plan_options_card"
        ? {
            ...planningMessage,
            content: {
              ...planningMessage.content,
              selected_option: req.body.option === "alternative" ? "alternative" : "primary",
            },
          }
        : planningMessage,
    );
    if (!planningMessage || !executionConfig) {
      return res.status(404).json({
        code: "plan_revision_not_found",
        message: "Requested plan revision was not found.",
      });
    }

    session.confirmed_plan_revision = req.body.revision;
    session.confirmed_plan_option = req.body.option === "alternative" ? "alternative" : "primary";
    session.current_plan_summary =
      `Confirmed plan v${req.body.revision} (${session.confirmed_plan_option}) using ${executionConfig.template_id}.`;
    session.metadata = {
      ...getSessionMetadataObject(session),
      ...clearSessionRouteStaleState(session),
      pending_decision: "The execution source is locked. Run it when you are ready, or revise from this confirmed route.",
      latest_orchestrator_intent: "confirm_ready",
    };
    syncSessionWorkingState(sessionId, session);
    session.updated_at = nowIso();
    saveSession(session);

    const orchestratorMessage = appendSessionMessage({
      sessionId,
      role: "orchestrator",
      kind: "text",
      content: {
        text: `Confirmed plan v${req.body.revision} for execution.`,
        revision: req.body.revision,
        option: session.confirmed_plan_option,
        template_id: executionConfig.template_id,
      },
    });

    session.last_orchestrator_message_id = orchestratorMessage.message_id;
    session.updated_at = orchestratorMessage.created_at;
    syncSessionWorkingState(sessionId, session);
    saveSession(session);

    return res.json({
      session: buildSessionSummary(sessionId),
      revision: req.body.revision,
      option: session.confirmed_plan_option,
      message: orchestratorMessage,
    });
  });

  app.delete("/api/sessions/:sessionId/attachments/:attachmentId", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const attachmentId = getSingleParam(req.params.attachmentId);
    if (!sessionId || !attachmentId) {
      return res.status(400).json({ code: "invalid_request", message: "sessionId and attachmentId are required." });
    }
    const session = getSession(sessionId);
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const requestedAttachment = listSessionAttachments(sessionId).find(
      (item) => item.attachment_id === attachmentId,
    );
    if (
      requestedAttachment?.kind === "generated_output" ||
      requestedAttachment?.metadata?.source === "conversation_generated_output"
    ) {
      return res.status(409).json({
        code: "generated_artifact_protected",
        message: "Generated artifacts cannot be removed through the input attachment API.",
      });
    }
    const attachment = deleteSessionAttachment(sessionId, attachmentId);
    if (!attachment) return res.status(404).json({ code: "not_found", message: "Attachment not found." });
    const attachments = listSessionInputAttachments(sessionId);
    session.updated_at = nowIso();
    session.metadata = {
      ...getSessionMetadataObject(session),
      attachment_count: attachments.length,
      latest_attachment_at: attachments.at(-1)?.created_at || null,
    };
    saveSession(session);
    return res.json({ attachment, items: attachments });
  });

  registerProposalReviewRoutes(app, {
    getSingleParam,
    isCreateDagProposalBody,
    isUpdateDagProposalAssignmentsBody,
    normalizeDagProposalAssignment,
    getLatestSessionGoal,
    createDagProposalForSession,
    appendOrchestratorMessage: ({ sessionId, content }) => {
      appendSessionMessage({ sessionId, role: "orchestrator", kind: "text", content });
    },
    buildSessionSummary,
  });

  async function confirmSessionDagProposal(input: {
    sessionId: string;
    proposalId: string;
    confirmedBy: string;
    start: boolean;
  }): Promise<
    | {
        ok: true;
        status: 200;
        body: Record<string, unknown>;
        proposal: DagProposalRecord;
        agentDag: AgentDagRecord;
        message: SessionMessageRecord;
      }
    | { ok: false; status: number; body: Record<string, unknown> }
  > {
    const session = getSession(input.sessionId);
    if (!session) {
      return { ok: false, status: 404, body: { code: "not_found", message: "Session not found." } };
    }
    try {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(session, "confirming a DAG proposal");
      if (routeCheck.upgraded_from_direct) saveSession(session);
    } catch (error) {
      return {
        ok: false,
        status: 403,
        body: {
          code: "single_agent_route_enforced",
          message: error instanceof Error ? error.message : "Main Agent only blocks DAG proposal confirmation.",
        },
      };
    }
    const { planStale, staleReason } = getSessionRouteStaleState(input.sessionId, session);
    if (planStale) {
      return {
        ok: false,
        status: 409,
        body: {
          code: "plan_stale",
          message: staleReason || "The current route is stale because the task brief changed. Revise the route before confirming it.",
        },
      };
    }
    const storedProposal = getDagProposal(input.sessionId, input.proposalId);
    if (!storedProposal) {
      return { ok: false, status: 404, body: { code: "proposal_not_found", message: "DAG proposal not found." } };
    }
    let currentProposal: DagProposalRecord;
    try {
      currentProposal = upgradeLegacyDagProposal(storedProposal);
    } catch (error) {
      return {
        ok: false,
        status: 409,
        body: {
          code: (error as { code?: string })?.code || "dag_proposal_upgrade_failed",
          message: error instanceof Error ? error.message : "DAG proposal upgrade failed.",
        },
      };
    }
    const latestActionableProposal = listSessionDagProposals(input.sessionId).find((candidate) =>
      candidate.status === "review_ready" || candidate.status === "draft"
    ) || null;
    if (
      (currentProposal.status === "review_ready" || currentProposal.status === "draft") &&
      latestActionableProposal &&
      latestActionableProposal.proposal_id !== currentProposal.proposal_id
    ) {
      return {
        ok: false,
        status: 409,
        body: {
          code: "proposal_not_current",
          message: `Proposal ${currentProposal.proposal_id} is no longer the current review target. Review ${latestActionableProposal.proposal_id} instead.`,
          proposal_id: currentProposal.proposal_id,
          current_proposal_id: latestActionableProposal.proposal_id,
        },
      };
    }
    if (!["draft", "review_ready"].includes(currentProposal.status)) {
      return {
        ok: false,
        status: 409,
        body: {
          code: "proposal_not_confirmable",
          message: `Proposal ${currentProposal.proposal_id} cannot be confirmed from status ${currentProposal.status}.`,
        },
      };
    }
    if (currentProposal.planner_context.fallback_used === true) {
      const message = `未使用所选模型：Planner 发生回退${currentProposal.planner_context.fallback_reason ? `（${currentProposal.planner_context.fallback_reason}）` : ""}。请恢复所选 Provider/Model 后重新生成 Proposal。`;
      currentProposal = updateDagProposal(input.sessionId, currentProposal.proposal_id, (current) => ({
        ...current,
        status: "draft",
        warnings: [...new Set([...current.warnings, message])],
        metadata: {
          ...current.metadata,
          last_confirmation_error: {
            code: "dag_planner_fallback_blocked",
            message,
            at: nowIso(),
          },
        },
      })) || currentProposal;
      return {
        ok: false,
        status: 409,
        body: {
          code: "dag_planner_fallback_blocked",
          message,
          requested_provider_connection_id: session.metadata?.conversation_provider_connection_id || null,
          requested_model: session.metadata?.conversation_model || null,
          planner_context: currentProposal.planner_context,
        },
      };
    }
    // A legacy DagDefinition may preserve a compact display objective. Its
    // task contract remains the Proposal's immutable Mission Spec.
    const proposalIntentObjective = currentProposal.mission_spec_contract?.objective?.trim()
      || session.current_goal?.trim()
      || currentProposal.dag_definition?.objective
      || currentProposal.summary;
    if (currentProposal.dag_definition) {
      const previousConformance = isPlainObject(currentProposal.metadata.intent_conformance)
        ? currentProposal.metadata.intent_conformance
        : null;
      const intentConformance = evaluateExplicitDagIntentConformance({
        objective: proposalIntentObjective,
        definition: currentProposal.dag_definition,
        settledPaths: proposalSettledPaths(currentProposal),
      });
      if (intentConformance.status === "failed") {
        const previousHistory = Array.isArray(currentProposal.metadata.intent_conformance_history)
          ? currentProposal.metadata.intent_conformance_history
          : [];
        const conformanceChanged = previousConformance?.status === "failed" &&
          JSON.stringify(previousConformance) !== JSON.stringify(intentConformance);
        currentProposal = updateDagProposal(input.sessionId, currentProposal.proposal_id, (current) => ({
          ...current,
          warnings: [...new Set([...current.warnings, ...intentConformance.gaps])],
          metadata: {
            ...current.metadata,
            intent_conformance: intentConformance,
            intent_conformance_evaluator_version: DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION,
            intent_conformance_evaluated_at: nowIso(),
            ...(conformanceChanged ? {
              intent_conformance_history: [
                ...previousHistory,
                { ...previousConformance, superseded_at: nowIso(), superseded_reason: "confirmation_revalidation_changed" },
              ].slice(-8),
            } : {}),
          },
        })) || currentProposal;
        return {
          ok: false,
          status: 409,
          body: {
            code: "dag_intent_conformance_failed",
            message: "The DAG proposal does not preserve the explicit node, Agent, dependency, or parallelism requirements from the user brief.",
            intent_conformance: intentConformance,
          },
        };
      }
      if (previousConformance?.status === "failed") {
        const previousGaps = Array.isArray(previousConformance.gaps)
          ? previousConformance.gaps.filter((item): item is string => typeof item === "string")
          : [];
        const previousHistory = Array.isArray(currentProposal.metadata.intent_conformance_history)
          ? currentProposal.metadata.intent_conformance_history
          : [];
        currentProposal = updateDagProposal(input.sessionId, currentProposal.proposal_id, (current) => ({
          ...current,
          // Keep the old result as audit context, but do not leave it as an
          // active warning after the authoritative confirmation recheck passes.
          warnings: current.warnings.filter((warning) => !previousGaps.includes(warning)),
          metadata: {
            ...current.metadata,
            intent_conformance: intentConformance,
            intent_conformance_evaluator_version: DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION,
            intent_conformance_evaluated_at: nowIso(),
            intent_conformance_history: [
              ...previousHistory,
              { ...previousConformance, superseded_at: nowIso(), superseded_reason: "confirmation_revalidation_passed" },
            ].slice(-8),
          },
        })) || currentProposal;
      }
    }
    const capabilityRefresh = refreshDagProposalCapabilityPlan({
      proposal: currentProposal,
      workspaceId: session.workspace_id || "default",
      availableToolNames: getConversationCapabilityToolNames(session.workspace_id || "default"),
    });
    currentProposal = capabilityRefresh.proposal;
    if (capabilityRefresh.plan && capabilityRefresh.plan.status !== "ready") {
      return {
        ok: false,
        status: 409,
        body: {
          code: "agent_capability_gap",
          message: "The DAG proposal has unresolved Agent capability gaps.",
          capability_plan: capabilityRefresh.plan,
        },
      };
    }
    const timestamp = nowIso();
    const definitionInitialState = isPlainObject(currentProposal.dag_definition?.initial_state)
      ? currentProposal.dag_definition.initial_state
      : {};
    const proposalInputs = isPlainObject(currentProposal.metadata.inputs)
      ? currentProposal.metadata.inputs
      : {};
    const existingPayload = isPlainObject(proposalInputs.payload)
      ? proposalInputs.payload
      : isPlainObject(definitionInitialState.payload)
        ? definitionInitialState.payload
        : {};
    const expectsReadyPayload = currentProposal.dag_definition?.nodes.some((node) =>
      node.condition?.path.replace(/^\$\.?/u, "") === "payload.status" &&
      node.condition.operator === "equals" &&
      node.condition.value === "ready"
    ) === true;
    const executionStatePatch: Record<string, unknown> = {
      _control: {
        confirmation: {
          status: "approved",
          proposal_id: currentProposal.proposal_id,
          confirmed_by: input.confirmedBy,
          confirmed_at: timestamp,
        },
      },
      ...(expectsReadyPayload
        ? {
            payload: {
              ...existingPayload,
              status: "ready",
              confirmed_proposal_id: currentProposal.proposal_id,
            },
          }
        : {}),
    };
    let compiledAgentDag: AgentDagRecord;
    try {
      const orchestratorBinding = resolveSessionAgentBinding(session);
      if (orchestratorBinding.agent_role !== "orchestrator") {
        return {
          ok: false,
          status: 409,
          body: { code: "agent_role_not_orchestrator", message: "The Session Agent must have role=orchestrator before confirming a multi-Agent DAG." },
        };
      }
      compiledAgentDag = compileDagProposalToAgentDag({
        workspaceId: session.workspace_id || "default",
        proposal: currentProposal,
        orchestratorBinding,
        workspaceBindingId: getActiveSessionWorkspaceBinding(input.sessionId)?.binding_id || null,
        createdBy: input.confirmedBy,
        intentObjective: proposalIntentObjective,
        availableToolNames: getConversationCapabilityToolNames(session.workspace_id || "default"),
        executionStatePatch,
      });
    } catch (error) {
      const code = (error as { code?: string })?.code || "dag_proposal_compile_failed";
      const message = error instanceof Error ? error.message : "DAG proposal compilation failed.";
      const failedProposal = updateDagProposal(input.sessionId, currentProposal.proposal_id, (current) => ({
        ...current,
        metadata: {
          ...current.metadata,
          last_confirmation_error: {
            stage: "compile",
            code,
            message,
            occurred_at: nowIso(),
          },
        },
      })) || currentProposal;
      return {
        ok: false,
        status: 409,
        body: {
          code,
          message,
          stage: "compile",
          proposal: failedProposal,
        },
      };
    }
    const proposal = updateDagProposal(input.sessionId, input.proposalId, (current) => {
      const { last_confirmation_error: _lastConfirmationError, ...metadata } = current.metadata;
      const costEstimate = isPlainObject(compiledAgentDag.state._control) && isPlainObject(compiledAgentDag.state._control.cost_estimate)
        ? compiledAgentDag.state._control.cost_estimate
        : null;
      const costComparison = isPlainObject(compiledAgentDag.state._control) && isPlainObject(compiledAgentDag.state._control.cost_comparison)
        ? compiledAgentDag.state._control.cost_comparison
        : null;
      return {
        ...current,
        metadata: {
          ...metadata,
          ...(costEstimate ? { cost_estimate: costEstimate } : {}),
          ...(costComparison ? { cost_comparison: costComparison } : {}),
        },
        protocol_version: 1,
        orchestration_decision: currentProposal.orchestration_decision,
        dag_definition: currentProposal.dag_definition,
        status: "confirmed",
        compiled_agent_dag_id: compiledAgentDag.dag_id,
        compiled_at: timestamp,
        confirmed_at: timestamp,
        confirmed_by: input.confirmedBy,
      };
    });
    if (!proposal) {
      return { ok: false, status: 404, body: { code: "proposal_not_found", message: "DAG proposal not found." } };
    }
    session.confirmed_proposal_id = proposal.proposal_id;
    session.confirmed_plan_revision = proposal.source_revision ?? session.confirmed_plan_revision;
    session.confirmed_plan_option = proposal.source_option ?? session.confirmed_plan_option;
    session.current_plan_summary = `Confirmed DAG proposal ${proposal.proposal_id}.`;
    session.metadata = {
      ...clearSessionRouteStaleState(session),
      pending_decision: "The DAG proposal is locked. Run it when you are ready, or supersede it with a revised proposal.",
      latest_orchestrator_intent: "confirm_ready",
      latest_proposal_id: proposal.proposal_id,
    };
    captureAgentDagCoordinationContext(session);
    syncSessionWorkingState(input.sessionId, session);
    session.updated_at = timestamp;
    saveSession(session);
    const message = appendSessionMessage({
      sessionId: input.sessionId,
      role: "orchestrator",
      kind: "text",
      content: {
        text: "Plan approved.",
        proposal_id: proposal.proposal_id,
      },
    });
    session.last_orchestrator_message_id = message.message_id;
    session.updated_at = message.created_at;
    syncSessionWorkingState(input.sessionId, session);
    saveSession(session);

    let execution: Record<string, unknown> | null = null;
    if (input.start) {
      const startSession = getSession(input.sessionId);
      if (!startSession) {
        return {
          ok: false,
          status: 404,
          body: {
            code: "not_found",
            message: "The proposal was confirmed, but its Session is no longer available for execution.",
            proposal,
            proposal_confirmed: true,
          },
        };
      }
      const started = await performSessionRun({
        sessionId: input.sessionId,
        session: startSession,
        latestGoal: startSession.current_goal || proposal.summary || compiledAgentDag.objective,
        proposalId: proposal.proposal_id,
      });
      if (!started.ok) {
        return {
          ok: false,
          status: started.status,
          body: { ...started.body, proposal, agent_dag: compiledAgentDag, proposal_confirmed: true },
        };
      }
      execution = started.body as Record<string, unknown>;
      const approvalCheckpoint = getLatestTaskCheckpoint(input.sessionId, startSession.workspace_id);
      const checkpointTargetsProposal = approvalCheckpoint && (
        approvalCheckpoint.progress_summary?.includes(proposal.proposal_id) ||
        approvalCheckpoint.next_action?.toLocaleLowerCase().includes("dag proposal")
      );
      if (
        approvalCheckpoint?.status === "waiting_human" &&
        approvalCheckpoint.reason === "waiting_approval" &&
        checkpointTargetsProposal
      ) {
        transitionTaskCheckpoint(approvalCheckpoint, {
          status: "completed",
          reason: "turn_completed",
          detail: `DAG proposal ${proposal.proposal_id} was confirmed and execution started.`,
          nextAction: null,
        });
      }
    }
    const agentDag = getAgentDag(session.workspace_id || "default", compiledAgentDag.dag_id) || compiledAgentDag;
    return {
      ok: true,
      status: 200,
      proposal,
      agentDag,
      message,
      body: {
        session: buildSessionSummary(input.sessionId),
        proposal,
        message,
        agent_dag: agentDag,
        execution,
      },
    };
  }

  app.post("/api/sessions/:sessionId/dag-proposals/:proposalId/confirm", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const proposalId = getSingleParam(req.params.proposalId);
    if (!sessionId || !proposalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and proposalId are required.",
      });
    }
    if (!isConfirmDagProposalBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "confirmed_by must be a string and start must be a boolean when provided.",
      });
    }
    try {
      const confirmed = await confirmSessionDagProposal({
        sessionId,
        proposalId,
        confirmedBy: proposalApprovalActor(),
        start: req.body.start === true,
      });
      return res.status(confirmed.status).json(confirmed.body);
    } catch (error) {
      return sendDomainError(res, error, { code: "dag_proposal_confirmation_failed", message: "The reviewed proposal could not be started.",
        httpStatus: 409, retryable: false, severity: "error", remediation: "Review the saved proposal and current task state before retrying.", domain: "orchestration" });
    }

  });

  app.post("/api/sessions/:sessionId/dag-proposals/:proposalId/reject", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const proposalId = getSingleParam(req.params.proposalId);
    if (!sessionId || !proposalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and proposalId are required.",
      });
    }
    if (!isRejectDagProposalBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "rejected_by and reason must be strings when provided.",
      });
    }
    if (!getSession(sessionId)) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    const existing = getDagProposal(sessionId, proposalId);
    if (!existing) {
      return res.status(404).json({
        code: "proposal_not_found",
        message: "DAG proposal not found.",
      });
    }
    if (!["draft", "review_ready"].includes(existing.status)) {
      return res.status(409).json({
        code: "proposal_not_rejectable",
        message: `Proposal ${existing.proposal_id} cannot be rejected from status ${existing.status}.`,
      });
    }
    const timestamp = nowIso();
    const proposal = updateDagProposal(sessionId, proposalId, (current) => ({
      ...current,
      status: "rejected",
      rejected_at: timestamp,
      rejected_by: proposalApprovalActor(),
      metadata: {
        ...current.metadata,
        rejection_reason:
          typeof req.body.reason === "string" && req.body.reason.trim() ? req.body.reason.trim() : null,
      },
    }));
    if (!proposal) {
      return res.status(404).json({
        code: "proposal_not_found",
        message: "DAG proposal not found.",
      });
    }
    return res.json({ proposal });
  });

  app.post("/api/sessions/:sessionId/dag-proposals/:proposalId/supersede", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const proposalId = getSingleParam(req.params.proposalId);
    if (!sessionId || !proposalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and proposalId are required.",
      });
    }
    if (!isSupersedeDagProposalBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "source_message_id, reason, template_id, and inputs must be valid when provided.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    const existing = getDagProposal(sessionId, proposalId);
    if (!existing) {
      return res.status(404).json({
        code: "proposal_not_found",
        message: "DAG proposal not found.",
      });
    }
    try {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(session, "superseding a DAG proposal");
      if (routeCheck.upgraded_from_direct) saveSession(session);
    } catch (error) {
      return res.status(403).json({
        code: "single_agent_route_enforced",
        message: error instanceof Error ? error.message : "Main Agent only blocks DAG proposal supersede.",
      });
    }
    const latestGoal = getLatestSessionGoal(sessionId) || session.current_goal;
    if (!latestGoal) {
      return res.status(409).json({
        code: "session_goal_missing",
        message: "Add a user task message before superseding a DAG proposal.",
      });
    }

    try {
      const result = await createDagProposalForSession({
        sessionId,
        session,
        latestGoal,
        body: req.body,
        supersedesProposalId: proposalId,
      });
      if (!result.ok) {
        return res.status(result.status).json(result.body);
      }
      const timestamp = nowIso();
      const previous = updateDagProposal(sessionId, proposalId, (current) => ({
        ...current,
        status: "superseded",
        superseded_at: timestamp,
        superseded_by_proposal_id: result.proposal.proposal_id,
        metadata: {
          ...current.metadata,
          supersede_reason:
            typeof req.body.reason === "string" && req.body.reason.trim() ? req.body.reason.trim() : null,
        },
      }));
      return res.status(201).json({
        session: buildSessionSummary(sessionId),
        proposal: result.proposal,
        superseded_proposal: previous,
      });
    } catch (error) {
      return res.status(400).json({
        code: "proposal_supersede_failed",
        message: error instanceof Error ? error.message : "DAG proposal supersede failed.",
      });
    }
  });
}
