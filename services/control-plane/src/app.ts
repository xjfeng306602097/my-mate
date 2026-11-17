
import { readSessionLifecycleTrace } from "./lifecycle-trace-store.js";
import { createConversationTurnCoordinator, isOrchestrationSession } from './conversation-turn-coordinator.js';

import { guardConversationArtifactClaims } from './conversation-artifact-contract.js';

import { registerDesktopProjectRoutes } from "./routes/desktop-project-routes.js";
import { registerDesktopBrowserRoutes } from "./routes/desktop-browser-routes.js";
import { registerDesktopControlRoutes } from "./routes/desktop-control-routes.js";

import { humanInputContinuation } from "./human-input.js";
import { registerHeadlessSessionRoutes } from "./routes/headless-session-routes.js";
import { registerDesktopConversationActionRoutes } from "./routes/desktop-conversation-action-routes.js";
import { registerDesktopRemoteSessionRoutes } from "./routes/desktop-remote-session-routes.js";
import { pendingReconciliationApprovals, publicConversationAction } from "./conversation-action-presentation.js";

import express from "express";

import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import type { NextFunction, Request, Response } from "express";
import { ROLE_PERMISSIONS } from "@my-mate/shared-types/identity";

import { getApproval } from "./approval-store.js";
import { recoverInterruptedRuntimeWorkspaceChangeSetApplies } from "./runtime/workspace-change-set.js";

import { createAgentDagCoordinator, needsAgentDagReconciliation } from "./agent-dag-coordination.js";
import { agentDagAggregationProjection, agentDagDeliveryPendingDecision, createAgentDagDelivery } from "./agent-dag-delivery.js";

import { appendConversationEvent } from "./conversation-event-store.js";

import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import { listSessionDagPatches } from "./dag-patch-store.js";

import { getExecutionAdapter } from "./execution-adapter-factory.js";
import { getHumanInput } from "./human-input-store.js";

import { registerSessionQueryRoutes } from "./routes/session-query-routes.js";
import { registerRegistryRoutes } from "./routes/registry-routes.js";
import { registerControlPlaneMetrics } from "./control-plane-metrics.js";

import { listSessionMessagePage, stripMessageReasoningContent } from "./session-message-store.js";
import { listConversationActions, listRecentConversationActions } from "./conversation-action-store.js";
import { closeBrowserPreviewsForBinding } from "./browser-preview-store.js";

import { listSessionInterventions } from "./session-intervention-store.js";

import { getStorageRevision } from "./storage-backend.js";
import { formatStorageQueryMetricsHeader, runInStorageQueryMetricsScope } from "./storage-query-metrics.js";

import type { ConversationDesktopCapabilityRequest } from "./conversation-tools.js";

import { configureAgentDagExecutionHandler, configureSubagentProvider } from "./conversation-tools.js";
import { AgentDagRunner, repairAgentDagTerminalEvent, supersededActiveAgentRuns } from "./agent-dag-runner.js";

import { RuntimeWorkerConversationTurnDispatcher } from "./runtime-worker-conversation-turn.js";

import { WorkerRuntimeDispatcher } from "./worker-runtime-dispatcher.js";
import { AgentDagSupervisor } from "./agent-dag-supervisor.js";
import { AgentDagSubagentProvider } from "./subagent-provider.js";

import { auditAllPersistedWorkflowLifecycles } from "./workflow-lifecycle-audit.js";

import { appendAuditEvent } from "./audit-store.js";

import { getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate, markInterruptedCheckpointsForRecovery, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import { AGENT_DAG_EXECUTION_BOUNDARY, resolveAgentDagExecutionBoundary, ALLOW_DEVELOPMENT_IDENTITY, DESKTOP_BRIDGE_TOKEN, INTERNAL_AUTH_SECRET } from "./config.js";
import { getActiveSessionWorkspaceBinding, publicWorkspaceBinding, registerWorkspaceBinding, revokeWorkspaceBinding } from "./workspace-binding-store.js";
import { getLocalProject, listLocalProjects, publicLocalProject, registerLocalProject, validateProjectCapability } from "./local-project-store.js";
import { bindTaskWorkspace, getTaskWorkspace, publicTaskWorkspace } from "./task-workspace-store.js";
import { getActiveWorkspaceId, hasPermission, requiredPermission, resolveTrustedRequestContext, runWithRequestContext, runWithSystemWorkspaceContext, type SecurityOptions } from "./request-security.js";
import { migrateLegacyWorkspaceRecords } from "./workspace-migration.js";
import { migrateLegacyConversationArtifacts } from "./artifact-productization-migration.js";

import { installUserScheduleRunner } from "./user-schedule-runner.js";
import { runDoctor } from "./diagnostics/doctor-service.js";

import { getAutopilotController, listAutopilotControllers, saveAutopilotController } from "./autopilot-store.js";

import { runProactiveSupervisionScan } from "./proactive-supervisor.js";

import { getSession, saveSession } from "./session-store.js";
import { getRun } from "./run-store.js";

import { getTemplate } from "./template-store.js";

import { getCapabilityPluginHost } from "./plugin-host.js";
import { getMcpHost } from "./mcp-host.js";

import { authorizeBootstrapWorkspaceTools, recoverOrphanedAgentRuns } from "./agent-runtime-store.js";

import { desktopStartupHistoricalDagIds } from "./desktop-startup-dags.js";
import { getAgentDag, listAgentDagGates, listAllAgentDags, listAgentDags, recoverInterruptedAgentDags, resolveAgentDagGate } from "./agent-orchestration-store.js";
import { getMcpServer, publicMcpServer, upsertMcpServer, type UpsertMcpServerInput } from "./mcp-server-store.js";

import type { SessionWorkspaceDetailResponse, SessionMessageRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";

import { RuntimeEngine } from "./runtime/runtime-engine.js";

import { RUNTIME_REPORT_TOKEN } from "./config.js";

import type { SessionListFilters } from "./app-helpers/session-route-types.js";
import { runBackgroundMemoryReviewFailOpen, getPendingConversationApproval, conversationTurnTerminalStatus, conversationTurnTerminalMessage } from "./app-helpers/conversation-helpers.js";

import { requestActor, sendDomainError, hasBearerToken, getSingleParam, getAuditRequestPath, getAuditResourceSegments, rejectGovernanceProtectedMutation } from "./app-helpers/request-helpers.js";
import { registerMissionSessionRoutes } from "./routes/mission-session-routes.js";
import { registerSessionCreateNotificationRoutes } from "./routes/session-create-notification-routes.js";
import { registerAgentRoutes, listUnifiedAgentCapabilities } from "./routes/agent-routes.js";
import { registerTemplateRoutes } from "./routes/template-routes.js";
import { registerDiagnosticsDashboardRoutes } from "./routes/diagnostics-dashboard-routes.js";
import { registerMemoryApiRoutes } from "./routes/memory-api-routes.js";
import { registerWorkspaceAuditRoutes } from "./routes/workspace-audit-routes.js";
import { registerSkillHostRoutes } from "./routes/skill-host-routes.js";
import { registerHealthSupervisionRoutes } from "./routes/health-supervision-routes.js";
import { registerSessionMemoryRoutes } from "./routes/session-memory-routes.js";
import { registerSessionCheckpointRoutes } from "./routes/session-checkpoint-routes.js";
import { registerSessionAttachmentArtifactRoutes } from "./routes/session-attachment-artifact-routes.js";
import { registerSessionStreamMessageRoutes } from "./routes/session-stream-message-routes.js";
import { registerSessionInterventionPlanRoutes } from "./routes/session-intervention-plan-routes.js";
import { registerRunRoutes } from "./routes/run-routes.js";
import { registerApprovalChangeSetRoutes } from "./routes/approval-change-set-routes.js";
import { repairStaleArtifactWorkerFailureStates, type ConversationStreamTurnInput, type ConversationStreamTurnResult, checkpointResumeToolHistory, filterActionableDagProposals } from "./app-helpers/conversation-turn-support.js";
import { captureAgentDagCoordinationContext, workflowRunListSummaries, workflowRunRoot, workflowRunFacts, workflowRunAttemptsPage, workflowRunOutputsPage } from "./app-helpers/workflow-run-projection.js";
import { refreshSessionsLinkedToRun, appendSessionMessage, extractPlanOptionExecutionConfig, publishDurableSessionMessage, getPlanningMessageByRevision, buildSessionWorkspaceStreamEvent, buildSessionMessageTurnResponse } from "./app-helpers/session-plan.js";
import { getSessionIdsLinkedToRun, workflowAuthorityKeyForSession, captureDagPatchTopology, inferInterventionKind, getSessionLinkedRunIds, resolveInterventionStatus, summarizeInterventionContent, buildDagPatchProposal, buildDagPatchGraphPreview, buildInterventionIntent, buildInterventionReceipt, resolveMaxParallelNodes, resolveRequestedParallelism } from "./app-helpers/session-runtime-steering.js";
import { buildMobileRunSummary, buildMobileWorkflowSummaries, buildMobileInboxItems, buildMobileWorkflowDetail, buildMobileRunDetail, buildMobileRunFollowUp } from "./app-helpers/mobile-projection.js";
import { syncSessionWorkingState, getSessionMetadataObject, clearSessionRouteStaleState, getSessionRouteStaleState, getLatestSessionGoal } from "./app-helpers/session-state.js";
import { workspaceChangeSetAcceptanceGate, reconcilePersistedConversationCompletions } from "./app-helpers/session-intent.js";

import { performSessionDagDraft, performSessionRevise, performSessionPlan, resolveSessionAutopilotMode, createDagProposalForSession } from "./app-helpers/session-dag-proposal.js";

import { buildSessionSummary, buildSessionThreadMessages, listSessionSummaries, buildSessionListFilters } from "./app-helpers/session-summary.js";
import { getDefaultSessionListFilters, sessionWorkspaceProjectionIsQuiescent, resolveSessionWorkspaceRun, buildMissionDetailResponse, buildMissionMaterializerSource } from "./app-helpers/mission-detail.js";

export { guardConversationArtifactClaims } from "./conversation-artifact-contract.js";
export { filterActionableDagProposals, checkpointResumeToolHistory, type ConversationStreamTurnInput, type ConversationStreamTurnResult } from "./app-helpers/conversation-turn-support.js";

import type { CreateAppOptions } from "./app-helpers/app-options.js";
import { createSessionListContext } from "./app-context/session-list-context.js";
import { createSessionWorkspaceStreamContext } from "./app-context/session-workspace-stream-context.js";
import { createConversationArtifactContext } from "./app-context/conversation-artifact-context.js";
import { createSessionInterpretContext } from "./app-context/session-interpret-context.js";
import { createRuntimeRunContext } from "./app-context/runtime-run-context.js";
import { createConversationTurnAttemptContext } from "./app-context/conversation-turn-attempt-context.js";

export function createApp(options?: CreateAppOptions) {
  const { streamSessionConversationTurn } = createConversationTurnCoordinator({
    runAttempt: (...args) => runSessionConversationTurnAttempt(...args),
    requiredBoundary: () => agentDagExecutionBoundary,
    workerDispatcher: () => runtimeWorkerTurnDispatcher,
    captureCoordination: captureAgentDagCoordinationContext,
    consumeCoordination: (input, content) => consumeAgentDagCoordination(input, content),
    onScheduledTurnStateChanged: sessionId => userScheduleRunner.reconcileSession(sessionId),
    afterTurn: (input, session) => {
        const current = getSession(input.sessionId);
        const dagId = current?.metadata?.latest_agent_dag_id;
        const dag = typeof dagId === "string" ? getAgentDag(session.workspace_id || "default", dagId) : null;
        if (dag && !isOrchestrationSession(session)) wakeAgentDagCoordination(dag.workspace_id, dag.dag_id);
        if (!dag || dag.session_id !== input.sessionId || dag.status !== "completed" ||
          desktopRuntime && desktopStartupDagIds.has(dag.dag_id)) return;
        const aggregation = agentDagAggregationProjection(dag.workspace_id, dag);
        if (aggregation.status !== "not_started" || aggregation.attempt_count !== 0) return;
        void runWithSystemWorkspaceContext(dag.workspace_id, () => synthesizeAgentDagOutcome(dag.workspace_id, dag.dag_id))
          .catch((error) => console.error(`Agent DAG post-turn delivery failed for ${dag.dag_id}:`, error));

    },
  });

  migrateLegacyWorkspaceRecords();
  migrateLegacyConversationArtifacts();
  repairStaleArtifactWorkerFailureStates();
  recoverOrphanedAgentRuns("default");
  recoverInterruptedRuntimeWorkspaceChangeSetApplies();
  const startupWorkflowLifecycleAudits = auditAllPersistedWorkflowLifecycles();
  for (const report of startupWorkflowLifecycleAudits) {
    options?.onWorkflowLifecycleAudit?.(report);
  }
  getCapabilityPluginHost().ensureDiscovered();
  const app = express();
  registerControlPlaneMetrics(app);
  app.locals.workflowLifecycleAudits = startupWorkflowLifecycleAudits;
  const sessionWorkspaceInvalidations = new EventEmitter();
  sessionWorkspaceInvalidations.setMaxListeners(256);

  const SESSION_WORKSPACE_STREAM_BACKSTOP_INTERVAL_MS = Math.max(
    1,
    options?.sessionWorkspaceProjectionTuning?.streamBackstopIntervalMs ?? 30_000,
  );
  const SESSION_WORKSPACE_STREAM_POLL_INTERVAL_MS = Math.max(
    1,
    options?.sessionWorkspaceProjectionTuning?.streamPollIntervalMs ?? 2_000,
  );
  const SESSION_WORKSPACE_STREAM_BACKSTOP_JITTER_MS = Math.max(
    0,
    options?.sessionWorkspaceProjectionTuning?.streamBackstopJitterMs ?? 5_000,
  );

  const desktopBridgeToken = options?.desktopBridgeToken ?? DESKTOP_BRIDGE_TOKEN;
  const internalAuthSecret = options?.security?.internalAuthSecret ?? INTERNAL_AUTH_SECRET;
  const allowDevelopmentIdentity =
    options?.security?.allowDevelopmentIdentity ??
    (ALLOW_DEVELOPMENT_IDENTITY || process.env.MY_MATE_ALLOW_DEV_IDENTITY === "1");
  app.use(express.json({ limit: "12mb" }));
  app.use("/api", (req: Request, res: Response, next) => {
    if (req.path.startsWith("/internal/") || req.method.toUpperCase() !== "POST") return next();
    const isHeavyStart = /^\/sessions(?:\/[^/]+\/(?:messages|runs))?$/u.test(req.path)
      || /^\/(?:dag-proposals|agent-dags)\/[^/]+\/(?:confirm|start|run|retry)$/u.test(req.path);
    if (!isHeavyStart) return next();
    const admission = options?.runtimeMemoryMonitor?.admission();
    if (!admission || admission.allowed) return next();
    return res.status(503).json({
      code: "runtime_memory_pressure",
      message: "Control Plane memory pressure is high. New heavy tasks are paused while existing work reaches a safe checkpoint.",
      retry_after_seconds: 30,
      memory: admission.status,
    });
  });
  app.use("/api", (req: Request, res: Response, next) => {
    if (!req.path.startsWith("/internal/")) return next();
    // Internal endpoints are never public API.  They accept a trusted Gateway
    // HMAC identity, the scoped Desktop bridge token, or the Runtime report
    // token.  Every route may impose its narrower token check as well (for
    // example Desktop file application below).
    const runtimeReportToken = process.env.MY_MATE_RUNTIME_REPORT_TOKEN?.trim() || RUNTIME_REPORT_TOKEN;
    const trustedGatewayIdentity = internalAuthSecret
      ? resolveTrustedRequestContext(req, { internalAuthSecret, allowDevelopmentIdentity: false }).ok
      : false;
    const authenticated = trustedGatewayIdentity || [desktopBridgeToken, runtimeReportToken]
      .filter((token) => !!token)
      .some((token) => hasBearerToken(req, token));
    if (authenticated) return next();
    return res.status(401).json({
      code: "internal_auth_required",
      message: "A valid internal service credential is required.",
    });
  });
  app.use("/api", (req: Request, res: Response, next) => {
    if (req.path.startsWith("/internal/")) return next();
    const resolution = resolveTrustedRequestContext(req, {
      internalAuthSecret,
      allowDevelopmentIdentity,
    });
    if (!resolution.ok) {
      const auditPath = getAuditRequestPath(req);
      appendAuditEvent({
        workspaceId: req.header("x-my-mate-workspace-id") || "default",
        action: "request.authenticate",
        method: req.method,
        path: auditPath,
        outcome: "denied",
        statusCode: resolution.status,
        requestId: req.header("x-request-id") || "unknown",
        metadata: { reason: resolution.code },
      });
      return res.status(resolution.status).json({
        code: resolution.code,
        message: resolution.message,
      });
    }
    return runWithRequestContext(resolution.context, () => {
      const permission = requiredPermission(req);
      const auditPath = getAuditRequestPath(req);
      const segments = getAuditResourceSegments(auditPath);
      const shouldAudit = req.method.toUpperCase() !== "GET";
      res.once("finish", () => {
        if (!shouldAudit && res.statusCode < 400) return;
        appendAuditEvent({
          context: resolution.context,
          action: permission,
          permission,
          method: req.method,
          path: auditPath,
          resourceType: segments[0] || null,
          resourceId: segments[1] || null,
          outcome:
            res.statusCode === 401 || res.statusCode === 403
              ? "denied"
              : res.statusCode >= 400
                ? "error"
                : "allowed",
          statusCode: res.statusCode,
        });
      });
      return next();
    });
  });
  app.use("/api", (req: Request, res: Response, next) => {
    if (req.path.startsWith("/internal/")) return next();
    const permission = requiredPermission(req);
    if (!hasPermission(permission)) {
      return res.status(403).json({
        code: "permission_denied",
        message: `Permission ${permission} is required for this operation.`,
      });
    }
    return next();
  });
  app.use("/api", (req: Request, res: Response, next) => {
    if (req.path.startsWith("/internal/")) return next();
    const runMatch = /^\/(?:mobile\/)?runs\/([^/]+)/.exec(req.path);
    if (runMatch && !getRun(decodeURIComponent(runMatch[1]))) {
      return res.status(404).json({ code: "not_found", message: "Run not found." });
    }
    const sessionMatch = /^\/(?:sessions|missions)\/([^/]+)/.exec(req.path);
    const sessionCollectionAction = req.path === "/sessions/bulk-archive";
    if (!sessionCollectionAction && sessionMatch && !getSession(decodeURIComponent(sessionMatch[1]))) {
      return res.status(404).json({ code: "not_found", message: "Mission not found." });
    }
    const templateMatch = /^\/templates\/([^/]+)/.exec(req.path);
    const templateCollectionRoute = templateMatch && ["import", "derive-from-shared", "promote"].includes(decodeURIComponent(templateMatch[1]));
    if (templateMatch && !templateCollectionRoute && !getTemplate(decodeURIComponent(templateMatch[1]))) {
      return res.status(404).json({ code: "not_found", message: "Template not found." });
    }
    const approvalMatch = /^\/approvals\/([^/]+)/.exec(req.path);
    if (
      approvalMatch &&
      !getApproval(decodeURIComponent(approvalMatch[1])) &&
      !getPendingConversationApproval(decodeURIComponent(approvalMatch[1])) &&
      !pendingReconciliationApprovals(getActiveWorkspaceId() || "default").some((item) => item.approval_id === decodeURIComponent(approvalMatch[1]))
    ) {
      return res.status(404).json({ code: "not_found", message: "Approval not found." });
    }
    const humanInputMatch = /^\/human-inputs\/([^/]+)/.exec(req.path);
    if (humanInputMatch && !getHumanInput(decodeURIComponent(humanInputMatch[1]))) {
      return res.status(404).json({ code: "not_found", message: "Human input not found." });
    }
    return next();
  });
  app.use("/api", (req: Request, res: Response, next) => {
    const hotQuery = req.method.toUpperCase() === "GET" && (
      /^\/sessions\/[^/]+(?:\/messages|\/workflow-runs(?:\/.*)?)?$/u.test(req.path) ||
      /^\/agent-runs\/[^/]+\/events$/u.test(req.path) ||
      /^\/agent-dags\/[^/]+\/events$/u.test(req.path)
    );
    if (!hotQuery) return next();
    return runInStorageQueryMetricsScope((snapshot) => {
      const sendJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        const metrics = snapshot();
        const payloadBytes = Buffer.byteLength(JSON.stringify(body), "utf8");
        res.append("Server-Timing", `storage;dur=${metrics.storage_duration_ms.toFixed(3)}`);
        res.setHeader("x-my-mate-storage-query", formatStorageQueryMetricsHeader(metrics, payloadBytes));
        return sendJson(body);
      }) as Response["json"];
      return next();
    });
  });

  app.post("/api/internal/desktop/workspace-bindings", (req: Request, res: Response) => {
    if (!desktopBridgeToken) {
      return res.status(503).json({
        code: "desktop_bridge_unavailable",
        message: "The Desktop workspace bridge is not configured.",
      });
    }
    if (!hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const access = body.access === "sandbox-write" ? "sandbox-write" : body.access === "snapshot-read" ? "snapshot-read" : null;
    const scope = body.scope === "run" || body.scope === "persistent" || body.scope === "session" ? body.scope : null;
    if (
      !access ||
      !scope ||
      typeof body.desktop_instance_id !== "string" ||
      !body.desktop_instance_id.trim() ||
      typeof body.capability_id !== "string" ||
      !body.capability_id.trim() ||
      typeof body.root_path !== "string" ||
      !body.root_path.trim()
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "A Session, Desktop instance, capability, root path, access, and scope are required.",
      });
    }
    try {
      const requestedProjectId = typeof body.project_id === "string" ? body.project_id.trim() : "";
      const requestedProject = requestedProjectId ? getLocalProject(requestedProjectId) : null;
      const resolvedRoot = fs.realpathSync(path.resolve(body.root_path.trim()));
      if (requestedProject && requestedProject.root_path !== resolvedRoot) {
        return res.status(409).json({
          code: "local_project_root_mismatch",
          message: "The requested Project does not match the selected Desktop folder.",
        });
      }
      if (
        requestedProject &&
        (requestedProject.desktop_instance_id !== body.desktop_instance_id.trim() ||
          !validateProjectCapability(requestedProject, body.capability_id.trim()))
      ) {
        return res.status(409).json({
          code: "local_project_capability_mismatch",
          message: "The requested Project is not authorized by this Desktop capability.",
        });
      }
      const project = registerLocalProject({
        workspaceId: session.workspace_id || "default",
        desktopInstanceId: body.desktop_instance_id.trim(),
        capabilityId: body.capability_id.trim(),
        rootPath: resolvedRoot,
        name: typeof body.display_name === "string" ? body.display_name : undefined,
        description: typeof body.description === "string" ? body.description : null,
        defaultOutputRelativePath:
          typeof body.output_relative_path === "string" ? body.output_relative_path : "outputs",
      });
      if (
        !project ||
        project.status !== "active" ||
        project.workspace_id !== (session.workspace_id || "default") ||
        project.root_path !== resolvedRoot ||
        !validateProjectCapability(project, body.capability_id.trim())
      ) {
        return res.status(409).json({
          code: "local_project_capability_mismatch",
          message: "The selected Project no longer matches this Desktop folder capability.",
        });
      }
      const binding = registerWorkspaceBinding({
        workspaceId: session.workspace_id || "default",
        sessionId,
        desktopInstanceId: body.desktop_instance_id.trim(),
        capabilityId: body.capability_id.trim(),
        rootPath: body.root_path.trim(),
        displayName: typeof body.display_name === "string" ? body.display_name : undefined,
        access,
        scope,
        expiresAt: typeof body.expires_at === "string" ? body.expires_at : null,
        metadata: { project_id: project.project_id },
      });
      const taskWorkspace = bindTaskWorkspace({
        workspaceId: session.workspace_id || "default",
        sessionId,
        projectId: project.project_id,
        bindingId: binding.binding_id,
        outputRelativePath:
          typeof body.output_relative_path === "string" && body.output_relative_path.trim()
            ? body.output_relative_path.trim()
            : project.default_output_relative_path,
      });
      session.metadata = {
        ...session.metadata,
        local_project_id: project.project_id,
        task_workspace_id: taskWorkspace.task_workspace_id,
        task_output_relative_path: taskWorkspace.output_relative_path,
      };
      saveSession(session);
      if (access === "sandbox-write") {
        const workspaceId = session.workspace_id || "default";
        const frozenBinding = session.metadata.agent_binding_snapshot;
        if (isPlainObject(frozenBinding) && frozenBinding.schema_version === 2
          && !isConversationTurnLeaseActive(getConversationTurnLease(workspaceId, sessionId))
          && !listAgentDags(workspaceId, sessionId).some((dag) => !["completed", "failed", "cancelled"].includes(dag.status))) {
          const source = frozenBinding as unknown as Parameters<typeof authorizeBootstrapWorkspaceTools>[0];
          const authorized = authorizeBootstrapWorkspaceTools(source, workspaceId);
          if (authorized.binding_id !== source.binding_id) {
            session.metadata.agent_binding_snapshot = authorized;
            session.metadata.workspace_authorized_binding_from = source.binding_id;
          }
        }
        const controller = getAutopilotController(sessionId);
        if ((!session.metadata.pending_gate || session.metadata.pending_gate === "workspace_authorization")
          && (!controller?.pending_gate || controller.pending_gate === "workspace_authorization")) {
          session.metadata = {
            ...session.metadata,
            pending_gate: null,
            pending_decision: "Workspace authorization granted; execution can continue.",
          };
          if (session.status === "waiting_human") session.status = "ready_to_run";
        }
        session.updated_at = nowIso();
        saveSession(session);
        if (controller?.pending_gate === "workspace_authorization") {
          saveAutopilotController({
            ...controller,
            status: controller.mode === "autopilot" ? "ready" : "disabled",
            phase: "authorized",
            handoff_reason: null,
            pending_gate: null,
            next_tick_at: controller.mode === "autopilot" ? nowIso() : null,
            updated_at: nowIso(),
          });
        }
        // Close the background Agent DAG loop: a fresh sandbox-write binding
        // auto-resolves pending workspace_authorization Gates on DAGs owned by
        // this Session and resumes them, so blocked specialist nodes (e.g. an
        // Architect that failed to persist deliverables) continue without a
        // manual Gate round-trip.
        const bindingWorkspaceId = session.workspace_id || "default";
        for (const candidateDag of listAgentDags(bindingWorkspaceId)) {
          if (["completed", "failed", "cancelled"].includes(candidateDag.status)) continue;
          const candidateOwnerSession = getSession(candidateDag.session_id);
          const candidateOwnerMetadata = candidateOwnerSession?.metadata && isPlainObject(candidateOwnerSession.metadata) ? candidateOwnerSession.metadata : {};
          const candidateOwnerSessionId = typeof candidateOwnerMetadata.coding_workspace_owner_session_id === "string" && candidateOwnerMetadata.coding_workspace_owner_session_id.trim()
            ? candidateOwnerMetadata.coding_workspace_owner_session_id.trim()
            : candidateDag.session_id;
          if (candidateOwnerSessionId !== sessionId) continue;
          const pendingAuthorizationGates = listAgentDagGates(bindingWorkspaceId, candidateDag.dag_id).filter((candidateGate) =>
            candidateGate.status === "pending" && candidateGate.category === "workspace_authorization"
          );
          if (!pendingAuthorizationGates.length) continue;
          for (const pendingGate of pendingAuthorizationGates) {
            try {
              resolveAgentDagGate({
                workspaceId: bindingWorkspaceId,
                gateId: pendingGate.gate_id,
                approved: true,
                response: { workspace_binding_id: binding.binding_id, authorized: true },
                resolvedBy: "desktop.workspace_authorize",
              });
            } catch { /* Gate already resolved concurrently; the DAG run below re-reads state. */ }
          }
          void agentDagRunner.run({ workspaceId: bindingWorkspaceId, dagId: candidateDag.dag_id })
            .then(() => synthesizeAgentDagOutcome(bindingWorkspaceId, candidateDag.dag_id))
            .catch(() => {});
        }
      }
      invalidateSessionWorkspace(sessionId);
      return res.status(201).json({
        binding: publicWorkspaceBinding(binding),
        project: publicLocalProject(project),
        task_workspace: publicTaskWorkspace(taskWorkspace),
      });
    } catch (error) {
      return res.status(400).json({
        code: "workspace_binding_failed",
        message: error instanceof Error ? error.message : "Workspace binding failed.",
      });
    }
  });

  app.get("/api/internal/desktop/health", (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    return res.json({ ok: true, service: "control-plane", desktop_bridge: true });
  });

  app.post("/api/internal/desktop/projects", (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      typeof body.workspace_id !== "string" ||
      typeof body.desktop_instance_id !== "string" ||
      typeof body.capability_id !== "string" ||
      typeof body.root_path !== "string"
    ) {
      return res.status(400).json({ code: "invalid_request", message: "Project workspace, Desktop capability, and root path are required." });
    }
    try {
      const project = registerLocalProject({
        workspaceId: body.workspace_id.trim() || "default",
        desktopInstanceId: body.desktop_instance_id.trim(),
        capabilityId: body.capability_id.trim(),
        rootPath: body.root_path.trim(),
        name: typeof body.name === "string" ? body.name : undefined,
        description: typeof body.description === "string" ? body.description : null,
        defaultOutputRelativePath:
          typeof body.default_output_relative_path === "string" ? body.default_output_relative_path : "outputs",
      });
      return res.status(201).json({ project: publicLocalProject(project) });
    } catch (error) {
      return res.status(400).json({
        code: "local_project_registration_failed",
        message: error instanceof Error ? error.message : "Local Project registration failed.",
      });
    }
  });

  registerDesktopProjectRoutes(app, {
    getSingleParam,
    isDesktopAuthorized: (req) => Boolean(desktopBridgeToken && hasBearerToken(req, desktopBridgeToken)),
  });

  registerDesktopControlRoutes(app, {
    isDesktopAuthorized: (req) => Boolean(desktopBridgeToken && hasBearerToken(req, desktopBridgeToken)),
  });

  registerDesktopBrowserRoutes(app, {
    getSingleParam,
    isDesktopAuthorized: (req) => Boolean(desktopBridgeToken && hasBearerToken(req, desktopBridgeToken)),
  });

  registerHeadlessSessionRoutes(app, getSingleParam);
  registerDesktopConversationActionRoutes(app, {
    getSingleParam,
    isDesktopAuthorized: (req) => Boolean(desktopBridgeToken && hasBearerToken(req, desktopBridgeToken)),
  });

  registerDesktopRemoteSessionRoutes(app, {
    secret: desktopBridgeToken,
    isDesktopAuthorized: (req) => Boolean(desktopBridgeToken && hasBearerToken(req, desktopBridgeToken)),
  });

  app.post("/api/internal/desktop/registry/mcp-servers", async (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const body = isPlainObject(req.body) ? req.body as unknown as UpsertMcpServerInput : null;
    if (!body || body.transport !== "stdio") {
      return res.status(400).json({ code: "mcp_stdio_invalid", message: "Desktop can configure only stdio MCP servers through this route." });
    }
    try {
      const workspaceId = typeof (body as unknown as Record<string, unknown>).workspace_id === "string"
        ? String((body as unknown as Record<string, unknown>).workspace_id).trim() || "default"
        : "default";
      const saved = upsertMcpServer(workspaceId, body);
      if (saved.enabled) {
        await getMcpHost().connect(saved.server_id, workspaceId).catch(() => undefined);
        if (req.body?.approve_permission_scopes === true) getMcpHost().grantCurrentToolScopes(saved.server_id, workspaceId, "desktop.mcp.configure");
      }
      else await getMcpHost().disconnect(saved.server_id, { workspaceId });
      return res.status(201).json(publicMcpServer(getMcpServer(saved.server_id, workspaceId) || saved));
    } catch (error) {
      return res.status(400).json({
        code: "mcp_server_invalid",
        message: error instanceof Error ? error.message : "MCP server configuration is invalid.",
      });
    }
  });

  app.post("/api/internal/desktop/registry/mcp-servers/:serverId/:operation(test|enable)", async (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const serverId = getSingleParam(req.params.serverId) || "";
    const operation = getSingleParam(req.params.operation) || "";
    const body = isPlainObject(req.body) ? req.body : {};
    const workspaceId = typeof body.workspace_id === "string" && body.workspace_id.trim()
      ? body.workspace_id.trim()
      : "default";
    const record = getMcpServer(serverId, workspaceId);
    if (!record) return res.status(404).json({ code: "not_found", message: "MCP server not found." });
    if (record.transport !== "stdio") {
      return res.status(400).json({ code: "mcp_transport_invalid", message: "Desktop authorization is reserved for stdio MCP servers." });
    }
    try {
      const updated = operation === "enable"
        ? await getMcpHost().setEnabled(serverId, true, workspaceId, {
          approvePermissionScopes: body.approve_permission_scopes === true,
          grantedBy: "desktop.mcp.configure",
        })
        : await getMcpHost().connect(serverId, workspaceId);
      return res.json(publicMcpServer(updated));
    } catch (error) {
      const current = getMcpServer(serverId, workspaceId);
      return res.status(400).json({
        code: operation === "enable" ? "mcp_enable_failed" : "mcp_connection_failed",
        message: error instanceof Error ? error.message : "MCP operation failed.",
        ...(current ? { server: publicMcpServer(current) } : {}),
      });
    }
  });

  app.get("/api/projects", (req: Request, res: Response) => {
    const includeArchived = getSingleParam(req.query.visibility) === "all";
    return res.json({ items: listLocalProjects({ includeArchived }).map(publicLocalProject) });
  });

  app.post("/api/internal/desktop/workspace-bindings/:bindingId/revoke", (req: Request, res: Response) => {
    if (!desktopBridgeToken || !hasBearerToken(req, desktopBridgeToken)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const bindingId = getSingleParam(req.params.bindingId);
    try {
      const binding = revokeWorkspaceBinding(bindingId || "");
      const closedPreviews = closeBrowserPreviewsForBinding(binding.binding_id);
      return res.json({
        binding: publicWorkspaceBinding(binding),
        closed_preview_session_ids: closedPreviews.map((preview) => preview.preview_session_id),
      });
    } catch (error) {
      return res.status(404).json({
        code: "not_found",
        message: error instanceof Error ? error.message : "Workspace Binding not found.",
      });
    }
  });

  app.get("/api/sessions/:sessionId/workspace-binding", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    return res.json({
      binding: sessionId ? publicWorkspaceBinding(getActiveSessionWorkspaceBinding(sessionId)) : null,
    });
  });

  app.get("/api/sessions/:sessionId/task-workspace", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    return res.json({ task_workspace: sessionId ? publicTaskWorkspace(getTaskWorkspace(sessionId)) : null });
  });

  const executionAdapter = options?.executionAdapter || getExecutionAdapter();
  const runtimeEngine = new RuntimeEngine({
    executionAdapter,
    dispatcher: options?.dispatcher,
    refreshSessionsLinkedToRun,
    resolveWorkflowAuthorityKey: (runId, run) => {
      if (run.workflow_authority_key) return run.workflow_authority_key;
      const linked = getSessionIdsLinkedToRun(runId);
      const sessionId = linked[0];
      return sessionId ? workflowAuthorityKeyForSession(sessionId) : null;
    },
  });
  options?.onRuntimeEngine?.(runtimeEngine);
  options?.dispatcher?.bindWorkerEventHandler?.((event) =>
    runtimeEngine.applyWorkerEvent(event).then(() => undefined),
  );
  const { listCompactSessionSummariesForClient, listCompactSessionSummaries, listTaskTreeSessionSummaries, listMissionItems, buildMissionItems, buildMobileHomeResponse } = createSessionListContext({  });
  const { invalidateSessionWorkspace, buildCachedSessionWorkspaceDetailResponse, buildSessionWorkspaceStreamSnapshot, buildSessionWorkspaceStreamSignature } = createSessionWorkspaceStreamContext({ options, sessionWorkspaceInvalidations });
  const { generateConversationFileDeliverable, createConversationPresentationArtifact, createConversationStructuredWorkerArtifact, createConversationDocumentArtifact, createConversationSpreadsheetArtifact, createConversationPdfArtifact, prepareConversationArtifactWorkerDeliverable } = createConversationArtifactContext({ options });
  const { persistSessionDecisionArtifacts, lockSessionPlanRoute, interpretSessionMessage } = createSessionInterpretContext({ options });
  const { publishAgentDagOutcome, buildRuntimeSummary, createRunAndPersist, performSessionRun, tickSessionAutopilot, queueReadyNodes, notifyRuntimeRunAction, notifyRuntimeNodeAction } = createRuntimeRunContext({ options, executionAdapter, runtimeEngine, agentDagRunner: () => agentDagRunner, synthesizeAgentDagOutcome: () => synthesizeAgentDagOutcome, projectAgentDagDelivery: () => projectAgentDagDelivery });
  const { runSessionConversationTurnAttempt } = createConversationTurnAttemptContext({ options, artifact: { createConversationPdfArtifact, createConversationDocumentArtifact, createConversationSpreadsheetArtifact, createConversationPresentationArtifact, generateConversationFileDeliverable, prepareConversationArtifactWorkerDeliverable }, interpret: { interpretSessionMessage, lockSessionPlanRoute, persistSessionDecisionArtifacts }, runtime: { performSessionRun } });

  const agentDagCoordinator = createAgentDagCoordinator({
    fetchImpl: options?.conversation?.fetchImpl, toolExecutor: options?.conversation?.toolExecutor,
    streamSessionConversationTurn, publishDurableSessionMessage, invalidateSessionWorkspace,
  });
  const { consumeAgentDagCoordination, reconcileAgentDagCoordination, wakeAgentDagCoordination } = agentDagCoordinator;
  const { synthesizeAgentDagOutcome, projectAgentDagDelivery, finalizeAgentDagChanges } = createAgentDagDelivery({
    publishDurableSessionMessage, invalidateSessionWorkspace, syncSessionWorkingState, reconcileAgentDagCoordination, publishAgentDagOutcome,
  });

  app.locals.streamConversationTurn = streamSessionConversationTurn;
  app.locals.buildSessionThreadMessages = buildSessionThreadMessages;
  const agentDagExecutionBoundary = resolveAgentDagExecutionBoundary(options?.agentDagExecutionBoundary || AGENT_DAG_EXECUTION_BOUNDARY);
  const runtimeWorkerTurnDispatcher = options?.dispatcher instanceof WorkerRuntimeDispatcher
    ? new RuntimeWorkerConversationTurnDispatcher(options.dispatcher)
    : null;
  const agentDagRunner = new AgentDagRunner({
    turnHandler: streamSessionConversationTurn,
    turnDispatcher: agentDagExecutionBoundary === "runtime-worker" && runtimeWorkerTurnDispatcher
      ? {
          kind: runtimeWorkerTurnDispatcher.kind,
          executionBoundary: runtimeWorkerTurnDispatcher.executionBoundary,
          contractVersion: runtimeWorkerTurnDispatcher.contractVersion,
          capabilities: runtimeWorkerTurnDispatcher.capabilities,
          dispatch: streamSessionConversationTurn,
        }
      : undefined,
    requiredExecutionBoundary: agentDagExecutionBoundary,
    // Lets background DAG turns request Desktop workspace authorization through
    // the connected My Mate Desktop. Without a handler the governed Workspace
    // tool fails fast with desktop_workspace_authorization_unavailable and the
    // runner converts the failure into a resolvable workspace_authorization
    // Gate instead of stranding the node.
    desktopCapabilityHandler: (request, signal) => {
      if (!recoveryDesktopCapabilityHandler) {
        throw Object.assign(
          new Error("Sandboxed Workspace writes require an active My Mate Desktop authorization flow."),
          { code: "desktop_workspace_authorization_unavailable" },
        );
      }
      return recoveryDesktopCapabilityHandler(request, signal);
    },
    onError: (error, input) => {
      console.error(`Agent DAG background resume failed for ${input.workspaceId}/${input.dagId}:`, error);
    },
    onNodeActivity: agentDagCoordinator.onNodeActivity,
    onNodeCompleted: async (event) => {
      await runBackgroundMemoryReviewFailOpen(event.sessionId, {
        trigger: event.reviewerAccepted ? "reviewer_acceptance" : "dag_node_completion",
        triggerId: `${event.dagId}:${event.nodeId}`,
        sourceText: event.summary,
        sourceMessageId: event.nodeId,
      });
    },
    onDagFinished: async (event) => {
      await finalizeAgentDagChanges(event.workspaceId, event.dagId);
      agentDagCoordinator.wakeAgentDagCoordination(event.workspaceId, event.dagId);
      await agentDagCoordinator.waitForIdle({ workspaceId: event.workspaceId, dagId: event.dagId });
      await synthesizeAgentDagOutcome(event.workspaceId, event.dagId);
    },
  });
  const subagentProvider = new AgentDagSubagentProvider(agentDagRunner);
  configureSubagentProvider(subagentProvider);
  app.locals.subagentProvider = subagentProvider;
  // A Desktop profile may contain interrupted historical DAGs from an older
  // runtime.  Replaying those records during process startup can monopolize
  // the Control Plane event loop (and make the local bridge look dead). Keep
  // their durable state for inspection and only auto-run DAGs created after
  // this Desktop instance starts, plus the few that this restart interrupted
  // (docs/146 U-27). New DAGs are still supervised normally.
  const desktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME === "1";
  const desktopStartupDagIds = desktopRuntime
    ? desktopStartupHistoricalDagIds(listAllAgentDags())
    : new Set<string>();
  const agentDagSupervisor = new AgentDagSupervisor({
    listDags: listAllAgentDags,
    maxReconciliationChecksPerTick: desktopRuntime ? 2 : undefined,
    recoveryIntervalMs: 30_000,
    shouldExecute: (dag) => !desktopRuntime || !desktopStartupDagIds.has(dag.dag_id),
    // Desktop must reconcile durable projections so ambiguous historical
    // dispatches become visible review gates. `desktopStartupDagIds` below
    // still prevents the supervisor from automatically executing history.
    recoverInterrupted: () => recoverInterruptedAgentDags(),
    run: ({ workspaceId, dagId }) => runWithSystemWorkspaceContext(workspaceId, async () => {
      if (desktopRuntime && desktopStartupDagIds.has(dagId)) return { skipped: true, reason: "desktop_startup_historical_dag" };
      const result = await agentDagRunner.run({ workspaceId, dagId });
      return result;
    }),
    needsReconciliation: (dag) => supersededActiveAgentRuns(dag).length > 0 || needsAgentDagReconciliation(dag, {
      historical: desktopRuntime && desktopStartupDagIds.has(dag.dag_id),
      aggregation: agentDagAggregationProjection, pendingDecision: agentDagDeliveryPendingDecision,
    }),
    reconcile: ({ workspaceId, dagId }) => runWithSystemWorkspaceContext(workspaceId, async () => {
      if (["completed", "failed", "cancelled"].includes(getAgentDag(workspaceId, dagId)?.status || "")) {
        repairAgentDagTerminalEvent({ workspaceId, dagId });
      }
      await reconcileAgentDagCoordination(workspaceId, dagId);
      finalizeAgentDagChanges(workspaceId, dagId);
      await synthesizeAgentDagOutcome(workspaceId, dagId);
    }),
    onError: (error, input) => {
      console.error(`Agent DAG supervisor failed for ${input.workspaceId}/${input.dagId}:`, error);
    },
  });
  configureAgentDagExecutionHandler(async (input) => {
    if (input.operation === "cancel") return { ok: true, cancelled: true, dag: agentDagRunner.cancel({ ...input, reason: input.reason || "Cancelled by Main Agent." }) };
    if (input.operation === "pause") return { ok: true, paused: true, dag: agentDagRunner.pause({ ...input, reason: input.reason || "Paused by Main Agent." }) };
    if (input.operation === "resume") return { ok: true, resumed: true, dag: agentDagRunner.resume({ ...input, reason: input.reason || "Resume requested by Main Agent." }) };
    if (input.operation === "retry") return { ok: true, retrying: true, dag: agentDagRunner.retry({ ...input, reason: input.reason || "Retry requested by Main Agent." }) };
    const dag = getAgentDag(input.workspaceId, input.dagId);
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    if (["completed", "failed", "cancelled"].includes(dag.status)) return { ok: true, dag_id: dag.dag_id, status: dag.status, terminal: true };
    if (dag.status === "waiting_human") return { ok: true, dag_id: dag.dag_id, status: dag.status, waiting_human: true };
    if (dag.status === "running") return { ok: true, dag_id: dag.dag_id, status: dag.status, already_running: true };
    void agentDagRunner
      .run(input)
      .then(() => synthesizeAgentDagOutcome(input.workspaceId, input.dagId))
      .catch((error) => console.error(`Agent DAG execution request failed for ${input.workspaceId}/${input.dagId}:`, error));
    return { ok: true, accepted: true, dag_id: dag.dag_id, status: "queued" };
  });
  app.locals.runAgentDag = (workspaceId: string, dagId: string) => agentDagRunner.run({ workspaceId, dagId });
  app.locals.synthesizeAgentDagOutcome = synthesizeAgentDagOutcome;
  app.locals.reconcileAgentDagCoordination = reconcileAgentDagCoordination;
  app.locals.waitForAgentDagCoordinationIdle = agentDagCoordinator.waitForIdle;
  app.locals.workspaceChangeSetAcceptanceGate = workspaceChangeSetAcceptanceGate;
  app.locals.superviseAgentDags = () => agentDagSupervisor.superviseOnce();
  app.locals.waitForAgentDagSupervisorIdle = () => agentDagSupervisor.waitForIdle();
  app.locals.recoverAgentDags = async () => {
    const summary = agentDagSupervisor.superviseOnce();
    return {
      ...summary,
      recovered: summary.recovered.length,
      resumed: summary.executed,
      deferred: summary.waiting_human,
    };
  };
  const userScheduleRunner = installUserScheduleRunner(app, streamSessionConversationTurn);
  let recoveryDesktopCapabilityHandler:
    | ((request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>)
    | null = null;
  app.locals.setConversationDesktopCapabilityHandler = (
    handler: ((request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>) | null,
  ) => {
    recoveryDesktopCapabilityHandler = handler;
  };
  
  app.locals.recoverConversationCheckpoints = async (startedBefore?: string, onlySessionId?: string) => {
    if (!onlySessionId || getSession(onlySessionId)) reconcilePersistedConversationCompletions(onlySessionId ? getSession(onlySessionId)! : undefined, startedBefore);
    const selectedCheckpoint = onlySessionId ? getLatestTaskCheckpoint(onlySessionId) : null;
    const recovered = onlySessionId ? selectedCheckpoint ? [selectedCheckpoint] : [] : markInterruptedCheckpointsForRecovery(startedBefore);
    const results: Array<{ checkpoint_id: string; status: "resumed" | "deferred" | "failed"; error?: string }> = [];
    for (let checkpoint of recovered) {
      if (!["waiting_human", "resumable", "in_progress"].includes(checkpoint.status) ||
        isConversationTurnLeaseActive(getConversationTurnLease(checkpoint.workspace_id, checkpoint.session_id))) {
        results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred" });
        continue;
      }
      const queuedHumanSession = getSession(checkpoint.session_id);
      if (queuedHumanSession?.metadata.subagent === true && typeof queuedHumanSession.metadata.agent_dag_id === "string") {
        if (!queuedHumanSession.archived && humanInputContinuation(queuedHumanSession)) {
          await agentDagRunner.run({ workspaceId: checkpoint.workspace_id, dagId: queuedHumanSession.metadata.agent_dag_id });
          results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "resumed" });
        } else results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred" });
        continue;
      }
      if (checkpoint.status === "in_progress") {
        if (!queuedHumanSession || !humanInputContinuation(queuedHumanSession)) {
          results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred" });
          continue;
        }
        checkpoint = transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "waiting_input", autoResumeEligible: true,
          detail: "Recover the original human continuation after its execution process stopped.", nextAction: "Reuse any durable reply before invoking the Provider." });
      }
      const humanSession = checkpoint.reason === "waiting_input" ? getSession(checkpoint.session_id) : null;
      if (humanSession && humanInputContinuation(humanSession) && checkpoint.status === "waiting_human") {
        checkpoint = transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "waiting_input", autoResumeEligible: true,
          detail: "A durable human answer is ready for the original Agent conversation.", nextAction: "Resume with the matched human tool result." });
      }
      if (
        checkpoint.reason === "workspace_interrupted" ||
        checkpoint.reason === "manual_interrupt" ||
        checkpoint.last_error_code === "conversation_manual_interrupt" ||
        checkpoint.last_error_code === "conversation_provider_timeout" ||
        checkpoint.long_task_runtime?.exhausted === true ||
        !checkpoint.auto_resume_eligible ||
        checkpoint.resume_attempts >= checkpoint.max_resume_attempts
      ) {
        results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred" });
        continue;
      }
      const session = getSession(checkpoint.session_id);
      if (!session) {
        results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "failed", error: "Session not found." });
        continue;
      }
      if (session.archived || session.hidden) {
        results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred" });
        continue;
      }
      const workspace = {
        workspace_id: checkpoint.workspace_id,
        workspace_name: checkpoint.workspace_id,
        role: "operator" as const,
      };
      const recoveryRequestId = `recovery:${checkpoint.checkpoint_id}:${checkpoint.resume_attempts + 1}`;
      const recoveryEvent = (payload: Record<string, unknown>, idempotencyKey?: string) => {
        appendConversationEvent({
          workspaceId: checkpoint.workspace_id,
          sessionId: checkpoint.session_id,
          type: String(payload.type || "conversation.recovery"),
          payload,
          idempotencyKey,
        });
      };
      try {
        const recoveredTurn = await runWithRequestContext({
          schema_version: 1,
          principal: {
            principal_id: session.created_by || "conversation-recovery",
            display_name: "Conversation Recovery",
            principal_type: "service",
          },
          memberships: [workspace],
          selected_workspace: workspace,
          permissions: ROLE_PERMISSIONS.operator,
          auth_method: "development",
          issued_at: nowIso(),
          request_id: `task-checkpoint-recovery:${checkpoint.checkpoint_id}`,
        }, () => streamSessionConversationTurn({
          sessionId: checkpoint.session_id,
          resumeLatestUser: true,
          automaticResume: true,
          turnRequestId: recoveryRequestId,
          onStarted: ({ providerConnectionId, model, checkpointId }) => {
            recoveryEvent({
              type: "conversation.started",
              request_id: recoveryRequestId,
              session_id: checkpoint.session_id,
              provider_connection_id: providerConnectionId,
              model,
              checkpoint_id: checkpointId,
              recovery: true,
            }, `conversation.started:${recoveryRequestId}`);
          },
          onDelta: (delta) => {
            recoveryEvent({
              type: "conversation.delta",
              request_id: recoveryRequestId,
              session_id: checkpoint.session_id,
              delta,
              recovery: true,
            });
          },
          onToolProgress: (progress) => {
            recoveryEvent({
              type: "conversation.tool",
              request_id: recoveryRequestId,
              session_id: checkpoint.session_id,
              action_id: progress.action_id,
              tool_name: progress.tool_name,
              risk_level: progress.risk_level,
              status: progress.status,
              summary: progress.summary,
              recovery: true,
            }, `conversation.tool:${progress.action_id}:${progress.status}`);
          },
          onDesktopCapability: recoveryDesktopCapabilityHandler
            ? (request, signal) => recoveryDesktopCapabilityHandler!(request, signal)
            : undefined,
        }));
        const terminalStatus = conversationTurnTerminalStatus(recoveredTurn);
        const terminalType = `conversation.${terminalStatus}`;
        recoveryEvent({
          type: terminalType,
          request_id: recoveryRequestId,
          session_id: checkpoint.session_id,
          assistant_message: recoveredTurn.assistantMessage,
          session: recoveredTurn.session,
          completion_contract: recoveredTurn.providerEvidence?.completion_contract ||
            recoveredTurn.assistantMessage.content?.completion_contract || null,
          ...(terminalStatus === "completed" ? {} : {
            code: terminalStatus === "blocked" ? "conversation_blocked" : "conversation_incomplete",
            message: conversationTurnTerminalMessage(recoveredTurn, terminalStatus),
          }),
          recovery: true,
        }, `${terminalType}:${recoveryRequestId}`);
        results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "resumed" });
      } catch (error) {
        const recoveryErrorCode = error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code || "conversation_failed")
          : "conversation_failed";
        recoveryEvent({
          type: "conversation.error",
          request_id: recoveryRequestId,
          session_id: checkpoint.session_id,
          code: recoveryErrorCode,
          message: error instanceof Error ? error.message : "Conversation recovery failed.",
          recovery: true,
        }, `conversation.error:${recoveryRequestId}`);
        if (recoveryErrorCode === "conversation_turn_in_progress") {
          results.push({ checkpoint_id: checkpoint.checkpoint_id, status: "deferred", error: "Another Conversation turn currently owns the Session lease." });
          continue;
        }
        results.push({
          checkpoint_id: checkpoint.checkpoint_id,
          status: "failed",
          error: error instanceof Error ? error.message : "Checkpoint recovery failed.",
        });
      }
    }
    return { recovered: recovered.length, results };
  };
  app.locals.conversationSecurity = {
    internalAuthSecret,
    allowDevelopmentIdentity,
  } satisfies SecurityOptions;

    registerHealthSupervisionRoutes(app, {
    runtimeEngine,
    executionAdapter,
    options,
    resolveSessionAutopilotMode,
    tickSessionAutopilot,
  });

    registerSkillHostRoutes(app, {

  });

    registerWorkspaceAuditRoutes(app, {

  });

    registerMemoryApiRoutes(app, {
    options,
  });

    registerDiagnosticsDashboardRoutes(app, {
    options,
    runtimeEngine,
    executionAdapter,
  });

    registerTemplateRoutes(app, {

  });

    registerAgentRoutes(app, {
    agentDagRunner,
    synthesizeAgentDagOutcome,
    options,
  });

  registerRegistryRoutes(app, {
    getSingleParam, requestActor, rejectGovernanceProtectedMutation, listUnifiedAgentCapabilities,
    runProviderDoctor: (request) => runDoctor(request, {
      ...(options?.doctor || {}),
      runtimeStatus: runtimeEngine.getRuntimeStatus(),
      executionAdapterKind: executionAdapter.kind,
    }),
  });

    registerSessionCreateNotificationRoutes(app, {
    getSessionMetadataObject,
    appendSessionMessage,
    interpretSessionMessage,
    streamSessionConversationTurn,
    buildSessionSummary,
    buildSessionThreadMessages,
    userScheduleRunner,
  });

  registerSessionQueryRoutes<
    SessionListFilters,
    NonNullable<ReturnType<typeof buildSessionSummary>>,
    SessionWorkspaceDetailResponse,
    SessionMessageRecord
  >(app, {
    getSingleParam,
    buildSessionListFilters,
    listSessionSummaries,
    listCompactSessionSummaries: listCompactSessionSummariesForClient,
    listTaskTreeSessionSummaries,
    getStorageRevision,
    buildSessionSummary,
    resolveSessionWorkspaceRun,
    buildCachedSessionWorkspaceDetailResponse,
    listSessionInterventions,
    listSessionDagPatches,
    getLatestTaskCheckpoint,
    getTaskCheckpointSessionAggregate,
    sessionExists: (sessionId) => Boolean(getSession(sessionId)),
    getSessionLifecycleTrace: (sessionId, options) => readSessionLifecycleTrace(getSession(sessionId)!.workspace_id || "default", sessionId, options),
    listSessionMessagePage,
    buildSessionThreadMessages,
    stripMessageReasoningContent,
    listSessionActionPage: (sessionId, { beforeActionId, limit }) => {
      let actions = beforeActionId ? listConversationActions(sessionId) : listRecentConversationActions(sessionId, limit + 1);
      if (beforeActionId) {
        const beforeIndex = actions.findIndex((action) => action.action_id === beforeActionId);
        actions = beforeIndex < 0 ? [] : actions.slice(0, beforeIndex);
      }
      const items = actions.slice(-limit).map(publicConversationAction);
      return { items, hasMore: actions.length > limit, nextBeforeActionId: items[0]?.action_id || null };
    },
  });

    registerMissionSessionRoutes(app, {
    getDefaultSessionListFilters,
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
  });

    registerSessionMemoryRoutes(app, {

  });

    registerSessionCheckpointRoutes(app, {
    invalidateSessionWorkspace,
    streamSessionConversationTurn,
    getRecoveryDesktopCapabilityHandler: () => recoveryDesktopCapabilityHandler,
  });
    registerSessionAttachmentArtifactRoutes(app, {
    getSessionMetadataObject,
  });

    registerSessionStreamMessageRoutes(app, {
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
  });

  registerSessionInterventionPlanRoutes(app, {
    clearSessionRouteStaleState,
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
  });

    registerRunRoutes(app, {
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
  });

    registerApprovalChangeSetRoutes(app, {
    workspaceChangeSetAcceptanceGate,
    invalidateSessionWorkspace,
    desktopBridgeToken,
    getSessionIdsLinkedToRun,
    getSessionMetadataObject,
    syncSessionWorkingState,
    options,
    notifyRuntimeNodeAction,
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    sendDomainError(res, error);
  });

  if (options?.productIntelligenceWatchdog) {
    let scanning = false;
    const intervalMs = Math.max(1_000, Number(process.env.MY_MATE_PRODUCT_INTELLIGENCE_INTERVAL_MS || 5_000));
    const watchdog = setInterval(() => {
      if (scanning) return;
      scanning = true;
      void (async () => {
        runProactiveSupervisionScan();
        for (const controller of listAutopilotControllers()) {
          if (controller.mode === "autopilot" && ["ready", "running"].includes(controller.status)) {
            await tickSessionAutopilot(controller.session_id);
          }
        }
      })()
        .catch((error) => console.error("Product intelligence watchdog failed:", error))
        .finally(() => {
          scanning = false;
        });
    }, intervalMs);
    watchdog.unref();
    app.locals.productIntelligenceWatchdog = watchdog;
  }

  return app;
}
