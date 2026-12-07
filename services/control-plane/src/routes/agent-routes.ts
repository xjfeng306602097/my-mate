import { AgentDagRunner } from "../agent-dag-runner.js";
import type { SessionMessageRecord } from "../types.js";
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
import { getCapabilityRegistry } from "../capability-registry.js";
import { getConversationToolDefinitions, getConversationCapabilityToolNames } from "../conversation-tools.js";
import { listAgentDefinitions, getPublishedAgentVersion, evaluateAgentVersionReadiness, listModelDeployments, migrateLegacyAgentRegistry, repairAgentProviderBindings, getAgentDefinition, getAgentVersion, upsertAgentDefinition, disableAgentDefinition, createAgentBindingSnapshot, listAgentRuns, getAgentRun, listWorkflowAgentRuns } from "../agent-runtime-store.js";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";
import { listOrchestratorProfiles } from "../orchestrator-profile-store.js";
import { migrateWorkflowAgentBindings } from "../template-store.js";
import { listRunPlans } from "../run-plan-store.js";
import { getLegacyCompatibilityTelemetry, startLegacyCompatibilityObservation, markLegacyCompatibilityBackupRestoreRehearsal } from "../legacy-compatibility-telemetry.js";
import { appendAuditEvent } from "../audit-store.js";
import { nowIso, isPlainObject } from "../utils.js";
import { registerAgentRunQueryRoutes } from "./agent-run-query-routes.js";
import type { AgentRunRecord, AgentDagRecord, DagProposalRecord } from "../types.js";
import { paginateDescendingRecords } from "../storage-list-pagination.js";
import { listRecentSessionMessages, stripMessageReasoningContent } from "../session-message-store.js";
import { listRecentConversationActions } from "../conversation-action-store.js";
import { publicConversationAction } from "../conversation-action-presentation.js";
import { getAgentDag, listAgentResults, getAgentTask, ensureDefaultExecutionPolicy, listAgentTeams, upsertAgentTeam, listAgentDags, listAgentTasks, listAgentMessages, listAgentDagGates, getAgentDagGate, resolveAgentDagGate } from "../agent-orchestration-store.js";
import { listAgentRunEvents, subscribeAgentRunEvents } from "../agent-run-event-store.js";
import { getDagProposalById, getConfirmedProposalForAgentDag } from "../dag-proposal-store.js";
import { getSession, saveSession } from "../session-store.js";
import { assertTaskExecutionRouteAllowsOrchestration } from "../task-execution-route.js";
import { registerAgentDagQueryRoutes } from "./agent-dag-query-routes.js";
import { agentDagAggregationProjection } from "../agent-dag-delivery.js";
import { agentDagTimingProjection } from "../agent-dag-timing.js";
import { getAgentDagRunGridView } from "../agent-dag-grid-view.js";
import { listAgentDagEvents, subscribeAgentDagEvents } from "../agent-dag-event-store.js";
import { getNodeExecutionEvidenceView } from "../agent-dag-evidence-view.js";
import { listAgentDagStateEdits, createAgentDagStateEdit, getAgentDagStateEdit, applyAgentDagStateEdit, rejectAgentDagStateEdit, forkAgentDag, startPartialDeliveryRepair } from "../agent-dag-state-edit-store.js";
import { registerAgentDagCompatibilityRoutes } from "./agent-dag-compatibility-routes.js";
import { registerAgentEventStreamRoutes } from "./agent-event-stream-routes.js";
import { registerAgentDagStateEditRoutes } from "./agent-dag-state-edit-routes.js";
import { registerAgentDagRecoveryRoutes } from "./agent-dag-recovery-routes.js";
import { repairAgentDagTerminalEvent } from "../agent-dag-runner.js";
import { registerAgentDagGateRoutes } from "./agent-dag-gate-routes.js";
import { getActiveSessionWorkspaceBinding } from "../workspace-binding-store.js";
import { enqueueRejectedHumanReview, publicHumanReview } from "../human-review-service.js";
import { registerHumanLoopRoutes } from "./human-loop-routes.js";
import { registerAgentDagRunControlRoutes } from "./agent-dag-run-control-routes.js";
import { registerAgentDagTaskSteeringRoutes } from "./agent-dag-task-steering-routes.js";
import type { SubagentProvider } from "../subagent-provider.js";
import { rejectGovernanceProtectedMutation, requestActor, getSingleParam, sendDomainError } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export function listUnifiedAgentCapabilities(workspaceId: string) {
  const registered = getCapabilityRegistry().listCapabilities(workspaceId);
  const registeredIds = new Set(registered.map((capability) => capability.capability_id));
  const builtIn = getConversationToolDefinitions(workspaceId)
    .filter((tool) => !registeredIds.has(tool.name))
    .map((tool) => ({
      capability_id: tool.name,
      plugin_id: "control-plane.builtin",
      kind: "tool" as const,
      name: tool.name
        .split("_")
        .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
        .join(" "),
      description: tool.description,
      version: "1.0.0",
      risk_level: (["workspace_apply_operations", "workspace_run_command", "application_open", "schedule_create", "schedule_update", "schedule_delete", "schedule_run"].includes(tool.name) ? "T2" : "T1") as "T1" | "T2",
      permission_scopes: [],
      executor: (tool.name.startsWith("workspace_") ? "worker" : "control-plane") as "worker" | "control-plane",
      enabled: true,
      metadata: { builtin: true },
    }));
  return [...registered, ...builtIn];
}

export interface AgentRoutesDependencies {
  agentDagRunner: AgentDagRunner;
  synthesizeAgentDagOutcome: (workspaceId: string, dagId: string) => Promise<SessionMessageRecord | null>;
  invalidateSessionWorkspace: (sessionId: string) => void;
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
}

export function registerAgentRoutes(app: Express, dependencies: AgentRoutesDependencies): void {
  const {
    agentDagRunner,
    synthesizeAgentDagOutcome,
    invalidateSessionWorkspace,
    options,
  } = dependencies;

  const retiredOrchestratorProfileRoute = (_req: Request, res: Response) => res.status(410).json({
    code: "orchestrator_profile_retired",
    message: "OrchestratorProfile is retired. Configure a role=orchestrator Agent through /api/agents.",
  });
  app.all("/api/orchestrator-profiles", retiredOrchestratorProfileRoute);
  app.all("/api/orchestrator-profiles/:orchestratorId", retiredOrchestratorProfileRoute);


  const buildCanonicalAgentCatalog = (workspaceId: string) => {
    const items = listAgentDefinitions(workspaceId).filter((definition) => definition.metadata.task_scoped !== true);
    const versions = items
      .map((definition) => getPublishedAgentVersion(definition.agent_id, workspaceId))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const registeredTools = getConversationCapabilityToolNames(workspaceId);
    const readiness = versions.map((version) => ({
      agent_id: version.agent_id,
      agent_version: version.version,
      ...evaluateAgentVersionReadiness(version, { workspaceId, availableToolNames: registeredTools }),
    }));
    return {
      items,
      versions,
      deployments: listModelDeployments(workspaceId),
      capabilities: listUnifiedAgentCapabilities(workspaceId),
      readiness,
    };
  };

  app.get("/api/agent-catalog", (_req: Request, res: Response) => {
    return res.json(buildCanonicalAgentCatalog(getActiveWorkspaceId() || "default"));
  });

  // Versioned Native Agent registry.
  app.get("/api/agents", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    listOrchestratorProfiles();
    migrateLegacyAgentRegistry(workspaceId);
    const catalog = buildCanonicalAgentCatalog(workspaceId);
    const items = catalog.items;
    const workflowMigration = migrateWorkflowAgentBindings(workspaceId);
    const observedRunPlans = listRunPlans(workspaceId);
    const compatibilityTelemetry = getLegacyCompatibilityTelemetry(workspaceId);
    const removalChecks = {
      unresolved_workflow_nodes_cleared: workflowMigration.unresolved_nodes.length === 0,
      compatibility_fields_cleared: !workflowMigration.compatibility_fields_retained,
      observation_window_satisfied: compatibilityTelemetry.observation_window_satisfied,
      backup_restore_rehearsal_passed: Boolean(compatibilityTelemetry.backup_restore_rehearsal_at),
      openclaw_provider_retired: true,
    };
    const canonicalReady = removalChecks.unresolved_workflow_nodes_cleared &&
      removalChecks.compatibility_fields_cleared;
    const removalReady = Object.values(removalChecks).every(Boolean) && compatibilityTelemetry.removal_gate.ready;
    return res.json({
      ...catalog,
      workflow_migration: {
        ...workflowMigration,
        compatibility_mode: canonicalReady ? "canonical_v2" : "dual_read",
        removal_ready: removalReady,
        fallback_read_telemetry: {
          observed_run_plans: observedRunPlans.length,
          fallback_reads: compatibilityTelemetry.fallback_reads,
          last_fallback_read_at: compatibilityTelemetry.last_observed_at,
          days_since_last_read: compatibilityTelemetry.days_since_last_read,
          observation_window_days: compatibilityTelemetry.observation_window_days,
          agent_dag_only_observation_started_at: compatibilityTelemetry.agent_dag_only_observation_started_at,
          agent_dag_only_observation_days_elapsed: compatibilityTelemetry.agent_dag_only_observation_days_elapsed,
          agent_dag_only_observation_read_count: compatibilityTelemetry.agent_dag_only_observation_read_count,
          recent_events: compatibilityTelemetry.recent_events,
          source: "durable compatibility-telemetry records",
        },
        removal_gate: {
          ready: removalReady,
          checks: removalChecks,
          backup_restore_rehearsal_at: compatibilityTelemetry.backup_restore_rehearsal_at,
          compatibility_inventory: compatibilityTelemetry.compatibility_inventory,
          telemetry_gate: compatibilityTelemetry.removal_gate,
        },
      },
    });
  });

  app.post("/api/agents/workflow-migration/compatibility-observation/start", (req: Request, res: Response) => {
    if (rejectGovernanceProtectedMutation(res, "agent.upsert")) return;
    const workspaceId = getActiveWorkspaceId() || "default";
    const record = startLegacyCompatibilityObservation(workspaceId);
    appendAuditEvent({
      workspaceId,
      principalId: requestActor(req),
      action: "compatibility.observation_started",
      method: req.method,
      path: req.path,
      resourceType: "workflow_migration",
      resourceId: workspaceId,
      outcome: "allowed",
      statusCode: 201,
      metadata: { started_at: record.agent_dag_only_observation_started_at },
    });
    return res.status(201).json({
      workspace_id: workspaceId,
      agent_dag_only_observation_started_at: record.agent_dag_only_observation_started_at,
      agent_dag_only_observation_read_count: record.agent_dag_only_observation_reads,
    });
  });

  app.post("/api/agents/workflow-migration/backup-restore-rehearsal", (req: Request, res: Response) => {
    if (rejectGovernanceProtectedMutation(res, "agent.upsert")) return;
    const workspaceId = getActiveWorkspaceId() || "default";
    const evidenceRef = typeof req.body?.evidence_ref === "string" ? req.body.evidence_ref.trim() : "";
    if (!evidenceRef || evidenceRef.length > 2048) return res.status(400).json({ error: "A bounded backup/restore evidence_ref is required." });
    const record = markLegacyCompatibilityBackupRestoreRehearsal(workspaceId, nowIso(), evidenceRef);
    appendAuditEvent({
      workspaceId,
      principalId: requestActor(req),
      action: "compatibility.backup_restore_rehearsal",
      method: req.method,
      path: req.path,
      resourceType: "workflow_migration",
      resourceId: workspaceId,
      outcome: "allowed",
      statusCode: 201,
      metadata: { rehearsed_at: record.backup_restore_rehearsal_at, evidence_ref: evidenceRef },
    });
    return res.status(201).json({
      workspace_id: workspaceId,
      backup_restore_rehearsal_at: record.backup_restore_rehearsal_at,
      backup_restore_rehearsal_evidence_ref: evidenceRef,
    });
  });

  app.post("/api/agents/repair-model-bindings", (req: Request, res: Response) => {
    const sourceConnectionId = typeof req.body?.source_connection_id === "string" ? req.body.source_connection_id.trim() : "";
    const targetConnectionId = typeof req.body?.target_connection_id === "string" ? req.body.target_connection_id.trim() : "";
    const targetModel = typeof req.body?.target_model === "string" ? req.body.target_model.trim() : null;
    const agentIds = Array.isArray(req.body?.agent_ids)
      ? req.body.agent_ids.filter((value: unknown): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    if (!sourceConnectionId || !targetConnectionId) {
      return res.status(400).json({ code: "invalid_request", message: "source_connection_id and target_connection_id are required." });
    }
    if (rejectGovernanceProtectedMutation(res, "agent.upsert")) return;
    try {
      return res.json(repairAgentProviderBindings({
        workspaceId: getActiveWorkspaceId() || "default",
        sourceConnectionId,
        targetConnectionId,
        targetModel,
        agentIds,
        actorId: requestActor(req),
      }));
    } catch (error) {
      return res.status(400).json({
        code: (error as { code?: string })?.code || "agent_model_binding_repair_failed",
        message: error instanceof Error ? error.message : "Agent model binding repair failed.",
      });
    }
  });

  app.get("/api/agents/:agentId", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const agentId = getSingleParam(req.params.agentId);
    const definition = agentId ? getAgentDefinition(agentId, workspaceId) : null;
    if (!definition) return res.status(404).json({ code: "not_found", message: "Agent not found." });
    const version = Number(req.query.version || definition.published_version || definition.latest_version);
    const agentVersion = Number.isInteger(version) ? getAgentVersion(definition.agent_id, version, workspaceId) : null;
    return res.json({ definition, version: agentVersion });
  });

  app.post("/api/agents", (req: Request, res: Response) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return res.status(400).json({ code: "invalid_request", message: "name is required." });
    if (rejectGovernanceProtectedMutation(res, "agent.upsert")) return;
    try {
      const metadata = req.body?.metadata && typeof req.body.metadata === "object" && !Array.isArray(req.body.metadata) ? req.body.metadata : undefined;
      const result = upsertAgentDefinition({ workspaceId: getActiveWorkspaceId() || "default", agentId: req.body.agent_id, name, description: req.body.description, version: req.body.version, metadata, createdBy: requestActor(req) });
      return res.status(201).json(result);
    } catch (error) {
      return res.status(400).json({ code: "agent_upsert_failed", message: error instanceof Error ? error.message : "Agent upsert failed." });
    }
  });

  app.post("/api/agents/:agentId/disable", (req: Request, res: Response) => {
    const agentId = getSingleParam(req.params.agentId);
    if (!agentId) {
      return res.status(400).json({ code: "invalid_request", message: "agentId is required." });
    }
    if (rejectGovernanceProtectedMutation(res, "agent.disable")) return;
    try {
      return res.json(disableAgentDefinition(agentId, getActiveWorkspaceId() || "default"));
    } catch (error) {
      const code = (error as { code?: string })?.code;
      return res.status(code === "agent_not_found" ? 404 : 400).json({
        code: code || "agent_disable_failed",
        message: error instanceof Error ? error.message : "Agent disable failed.",
      });
    }
  });

  app.post("/api/agents/:agentId/bind", (req: Request, res: Response) => {
    try {
      const snapshot = createAgentBindingSnapshot({ workspaceId: getActiveWorkspaceId() || "default", agentId: getSingleParam(req.params.agentId), agentVersion: Number.isInteger(req.body?.version) ? req.body.version : null, bindingMode: req.body?.binding_mode === "follow_latest" ? "follow_latest" : "pinned", providerConnectionId: typeof req.body?.provider_connection_id === "string" ? req.body.provider_connection_id : null, model: typeof req.body?.model === "string" ? req.body.model : null, modelRequirement: req.body?.model_requirement, autonomyMode: req.body?.autonomy_mode });
      return res.status(201).json(snapshot);
    } catch (error) {
      return res.status(400).json({ code: (error as { code?: string })?.code || "agent_binding_failed", message: error instanceof Error ? error.message : "Agent binding failed." });
    }
  });

  registerAgentRunQueryRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    listAgentRunsByStatus: (workspaceId, status) => listAgentRuns(
      workspaceId,
      status as AgentRunRecord["status"] | undefined,
    ),
    paginateAgentRuns: (records, before, limit) => paginateDescendingRecords({
      records,
      sortValue: (run) => run.created_at,
      recordId: (run) => run.agent_run_id,
      before,
      limit,
    }),
    getAgentRun,
    listRecentSessionMessages,
    stripMessageReasoningContent,
    listRecentConversationActions,
    publicConversationAction,
    getAgentDag,
    listAgentResults,
    getAgentTask,
    listAgentRunEvents,
  });

  app.get("/api/agent-teams", (_req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const registeredTools = getConversationCapabilityToolNames(workspaceId);
    ensureDefaultExecutionPolicy(workspaceId, {
      isVersionReady: (version) => evaluateAgentVersionReadiness(version, { workspaceId, availableToolNames: registeredTools }).state === "ready",
    });
    return res.json({ items: listAgentTeams(workspaceId) });
  });

  function resolveAuthorizedAgentDag(workspaceId: string, requestedId: string): {
    dag: AgentDagRecord;
    proposal: DagProposalRecord | null;
  } {
    const requestedProposal = requestedId.startsWith("prop_") ? getDagProposalById(requestedId) : null;
    if (requestedProposal && (requestedProposal.status !== "confirmed" || !requestedProposal.compiled_agent_dag_id)) {
      throw Object.assign(new Error("Confirm the DagProposal before running it."), {
        code: "agent_dag_not_confirmed",
      });
    }
    const dagId = requestedProposal?.compiled_agent_dag_id || requestedId;
    const dag = dagId ? getAgentDag(workspaceId, dagId) : null;
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    const dagSession = dag.session_id ? getSession(dag.session_id) : null;
    if (dagSession) {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(dagSession, "running or resuming this Agent DAG");
      if (routeCheck.upgraded_from_direct) saveSession(dagSession);
    }
    const proposal = requestedProposal || getConfirmedProposalForAgentDag(dag.session_id, dag.dag_id);
    if (!proposal && !dag.idempotency_key.startsWith("delegate:") && !dag.idempotency_key.startsWith("fork:")) {
      throw Object.assign(
        new Error("This AgentDag was not compiled from a confirmed DagProposal."),
        { code: "agent_dag_proposal_required" },
      );
    }
    return { dag, proposal };
  }

  app.post("/api/agent-teams", (req: Request, res: Response) => {
    try {
      const team = upsertAgentTeam({ workspaceId: getActiveWorkspaceId() || "default", teamId: typeof req.body?.team_id === "string" ? req.body.team_id : undefined, name: String(req.body?.name || ""), description: typeof req.body?.description === "string" ? req.body.description : undefined, orchestratorMemberId: String(req.body?.orchestrator_member_id || ""), reviewerMemberIds: Array.isArray(req.body?.reviewer_member_ids) ? req.body.reviewer_member_ids : [], members: Array.isArray(req.body?.members) ? req.body.members : [], policy: isPlainObject(req.body?.policy) ? req.body.policy : {}, metadata: isPlainObject(req.body?.metadata) ? req.body.metadata : {} });
      return res.status(201).json(team);
    } catch (error) {
      return res.status(400).json({ code: (error as { code?: string })?.code || "agent_team_invalid", message: error instanceof Error ? error.message : "Agent Team is invalid." });
    }
  });

  registerAgentDagQueryRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    listAgentDags,
    paginateAgentDags: (records, before, limit) => paginateDescendingRecords({
      records,
      sortValue: (dag) => dag.updated_at,
      recordId: (dag) => dag.dag_id,
      before,
      limit,
    }),
    getAgentDag,
    listWorkflowAgentRuns,
    listAgentTasks,
    listAgentMessages,
    listAgentDagGates,
    agentDagAggregationProjection,
    agentDagTimingProjection,
    getAgentDagRunGridView,
    listAgentDagEvents,
    getNodeExecutionEvidenceView,
    listAgentDagStateEdits,
  });

  registerAgentDagCompatibilityRoutes(app);

  registerAgentEventStreamRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    getAgentRun,
    getAgentDag,
    listAgentRunEvents,
    subscribeAgentRunEvents,
    listAgentDagEvents,
    subscribeAgentDagEvents,
  });

  registerAgentDagStateEditRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    requestActor,
    createAgentDagStateEdit,
    getAgentDagStateEdit,
    applyAgentDagStateEdit,
    rejectAgentDagStateEdit,
    appendAuditEvent,
    runAgentDag: (input) => agentDagRunner.run(input),
    sendDomainError,
  });

  registerAgentDagRecoveryRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    requestActor,
    getAgentDag,
    getSession,
    assertTaskExecutionRouteAllowsOrchestration,
    saveSession,
    forkAgentDag,
    startPartialDeliveryRepair,
    runPartialDeliveryRepair: async (workspaceId, dagId) => {
      await agentDagRunner.run({ workspaceId, dagId });
      await synthesizeAgentDagOutcome(workspaceId, dagId);
    },
    appendAuditEvent,
    resolveAuthorizedAgentDag,
    repairAgentDagTerminalEvent,
    agentDagAggregationProjection,
    synthesizeAgentDagOutcome,
    sendDomainError,
  });

  registerAgentDagGateRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    requestActor,
    getAgentDagGate,
    getAgentDag,
    getSession,
    getActiveSessionWorkspaceBinding,
    resolveAgentDagGate,
    requestBusinessRevision: (gate, feedback) => {
      const dag = getAgentDag(gate.workspace_id, gate.dag_id);
      const context = getRequestAuthContext();
      if (!dag || !context) throw new Error("A trusted workflow review context is required.");
      const action = enqueueRejectedHumanReview(dag, gate, feedback, context);
      if (!action) return null;
      setImmediate(() => { void app.locals.recoverHumanLoop().catch((error: unknown) => console.error("Human review continuation deferred:", error)); });
      return publicHumanReview(dag, gate);
    },
    runAgentDag: (input) => agentDagRunner.run(input),
    synthesizeAgentDagOutcome,
    sendDomainError,
  });

  registerHumanLoopRoutes(app, {
    fetchImpl: options?.conversation?.fetchImpl,
    recover: sessionId => app.locals.recoverConversationCheckpoints(undefined, sessionId),
    runDag: async input => { await agentDagRunner.run(input); await synthesizeAgentDagOutcome(input.workspaceId, input.dagId); },
  });

  registerAgentDagRunControlRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    resolveAuthorizedAgentDag,
    listAgentDagGates,
    runAgentDag: (input) => agentDagRunner.run(input),
    cancelAgentDag: (input) => agentDagRunner.cancel(input),
    pauseAgentDag: (input) => agentDagRunner.pause(input),
    resumeAgentDag: (input) => agentDagRunner.resume(input),
    retryAgentDag: (input) => agentDagRunner.retry(input),
    synthesizeAgentDagOutcome,
    sendDomainError,
  });

  registerAgentDagTaskSteeringRoutes(app, {
    getActiveWorkspaceId,
    getSingleParam,
    getAgentDag,
    getAgentTask,
    getSubagentProvider: () => (app.locals.subagentProvider as SubagentProvider | undefined) || null,
    invalidateSessionWorkspace,
    sendDomainError,
  });
}
