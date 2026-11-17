import { RUNTIME_REPORT_TOKEN } from "../config.js";
import { sendDomainError } from "../app-helpers/request-helpers.js";
import type { ExecutionAdapter } from "../execution-adapter.js";
import type { RuntimeDispatcher } from "../runtime-dispatcher.js";
import type { AgentDagExecutionBoundary } from "../config.js";
import type { NodeProvisioner } from "../node-provisioner.js";
import type { DoctorServiceOptions } from "../diagnostics/doctor-service.js";
import type { SecurityOptions } from "../request-security.js";
import { executeConversationTool } from "../conversation-tools.js";
import { checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";
import type { RuntimeMemoryMonitor } from "../runtime-memory-monitor.js";
import type { WorkflowLifecycleAuditReport } from "../workflow-lifecycle-audit.js";
import type { SessionRecord, AutopilotMode, AutopilotControllerRecord } from "../types.js";
import { getRequestAuthContext } from "../request-security.js";
import { reconcileMembership } from "../workspace-store.js";
import type { AuthMeResponse } from "@my-mate/shared-types/identity";
import { RuntimeEngine } from "../runtime/runtime-engine.js";
import { isPlainObject, nowIso } from "../utils.js";
import { inspectRelationalRuntimeGate } from "../relational-runtime-gate.js";
import { getJsonStorageBackendHealth } from "../storage-backend.js";
import { runtimeAuthoritySnapshot } from "../execution-authority.js";
import { listSupervisionAlerts, getSupervisionAlert, saveSupervisionAlert } from "../supervision-store.js";
import { runProactiveSupervisionScan } from "../proactive-supervisor.js";
import { getSession, saveSession } from "../session-store.js";
import { ensureAutopilotController, saveAutopilotController, getAutopilotController } from "../autopilot-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface HealthSupervisionRoutesDependencies {
  runtimeEngine: RuntimeEngine;
  executionAdapter: ExecutionAdapter;
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
  resolveSessionAutopilotMode: (session?: SessionRecord | null) => AutopilotMode;
  tickSessionAutopilot: (sessionId: string) => Promise<AutopilotControllerRecord | null>;
}

export function registerHealthSupervisionRoutes(app: Express, dependencies: HealthSupervisionRoutesDependencies): void {
  const {
    runtimeEngine,
    executionAdapter,
    options,
    resolveSessionAutopilotMode,
    tickSessionAutopilot,
  } = dependencies;

  function isValidRuntimeReport(body: unknown): body is Parameters<RuntimeEngine["applyExecutionReport"]>[0] {
    return isPlainObject(body) &&
      typeof body.run_id === "string" && !!body.run_id.trim() &&
      typeof body.node_run_id === "string" && !!body.node_run_id.trim() &&
      typeof body.status === "string" && !!body.status.trim();
  }

  app.get("/health", (_req: Request, res: Response) => {
    const runtimeStatus = runtimeEngine.getRuntimeStatus();
    // Keep the readiness probe bounded.  A full persistence-root inventory
    // groups the compatibility json_records table and is intentionally
    // reserved for diagnostics; on a long-lived Desktop database it can be
    // multi-gigabyte and would make /health (and therefore Desktop startup)
    // appear hung.
    const relational = inspectRelationalRuntimeGate({ includePersistenceCoverage: false });
    res.json({
      status: "ok",
      storage: getJsonStorageBackendHealth(),
      relational,
      execution: {
        ...runtimeAuthoritySnapshot(),
        adapter_kind: executionAdapter.kind,
        runtime_dispatcher_kind: runtimeStatus.dispatcher_kind,
        dispatch_mainline: runtimeStatus.dispatch_mainline,
        node_provisioner_kind: runtimeStatus.node_provisioner_kind,
      },
      memory: options?.runtimeMemoryMonitor?.getStatus() || null,
    });
  });

  app.get("/api/diagnostics/runtime-memory", (_req: Request, res: Response) => {
    return res.json({ memory: options?.runtimeMemoryMonitor?.getStatus() || null });
  });

  app.get("/api/supervision/alerts", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.query.session_id);
    const statusValue = getSingleParam(req.query.status);
    const status = statusValue === "resolved" ? "resolved" : statusValue === "open" ? "open" : undefined;
    return res.json({ items: listSupervisionAlerts({ sessionId: sessionId || undefined, status }) });
  });

  app.post("/api/supervision/scan", (_req: Request, res: Response) => {
    return res.json(runProactiveSupervisionScan());
  });

  app.post("/api/supervision/alerts/:alertId/resolve", (req: Request, res: Response) => {
    const alertId = getSingleParam(req.params.alertId);
    const alert = alertId ? getSupervisionAlert(alertId) : null;
    if (!alert) return res.status(404).json({ code: "not_found", message: "Supervision alert not found." });
    const timestamp = nowIso();
    return res.json(saveSupervisionAlert({ ...alert, status: "resolved", resolved_at: timestamp, last_seen_at: timestamp }));
  });

  app.get("/api/sessions/:sessionId/autopilot", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!sessionId || !session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    return res.json(ensureAutopilotController({ sessionId, workspaceId: session.workspace_id, mode: resolveSessionAutopilotMode(session) }));
  });

  app.put("/api/sessions/:sessionId/autopilot", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!sessionId || !session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const body = isPlainObject(req.body) ? req.body : {};
    const mode = body.mode;
    if (mode !== "review_first" && mode !== "assisted" && mode !== "autopilot") {
      return res.status(400).json({ code: "invalid_request", message: "mode must be review_first, assisted, or autopilot." });
    }
    const current = ensureAutopilotController({ sessionId, workspaceId: session.workspace_id, mode });
    session.metadata = { ...session.metadata, autonomy_mode: mode };
    session.updated_at = nowIso();
    saveSession(session);
    return res.json(saveAutopilotController({
      ...current,
      mode,
      status: mode === "autopilot" ? (current.status === "disabled" ? "ready" : current.status) : "disabled",
      next_tick_at: mode === "autopilot" ? current.next_tick_at : null,
      handoff_reason: mode === "autopilot" ? current.handoff_reason : null,
      pending_gate: mode === "autopilot" ? current.pending_gate || null : null,
      max_iterations: typeof body.max_iterations === "number" ? Math.max(1, Math.min(100, Math.floor(body.max_iterations))) : current.max_iterations,
      max_runtime_minutes: typeof body.max_runtime_minutes === "number" ? Math.max(1, Math.min(1440, Math.floor(body.max_runtime_minutes))) : current.max_runtime_minutes,
      updated_at: nowIso(),
    }));
  });

  app.post("/api/sessions/:sessionId/autopilot/tick", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const controller = sessionId ? await tickSessionAutopilot(sessionId) : null;
    return controller
      ? res.json(controller)
      : res.status(404).json({ code: "not_found", message: "Session not found." });
  });

  app.post("/api/sessions/:sessionId/autopilot/pause", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const controller = sessionId ? getAutopilotController(sessionId) : null;
    if (!controller) return res.status(404).json({ code: "not_found", message: "Autopilot controller not found." });
    const timestamp = nowIso();
    return res.json(saveAutopilotController({ ...controller, status: "paused", paused_at: timestamp, next_tick_at: null, updated_at: timestamp }));
  });

  app.post("/api/sessions/:sessionId/autopilot/resume", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    const controller = sessionId && session ? ensureAutopilotController({ sessionId, workspaceId: session.workspace_id, mode: resolveSessionAutopilotMode(session) }) : null;
    if (!controller || !session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    saveAutopilotController({ ...controller, status: "ready", paused_at: null, handoff_reason: null, pending_gate: null, next_tick_at: nowIso(), updated_at: nowIso() });
    return res.json(await tickSessionAutopilot(sessionId!));
  });

  app.get("/api/auth/me", (_req: Request, res: Response) => {
    const context = getRequestAuthContext();
    if (!context) {
      return res.status(401).json({ code: "unauthorized", message: "Identity context is missing." });
    }
    const availableWorkspaces = context.memberships.flatMap((membership) => {
      const current = reconcileMembership(membership, context.principal);
      return current.status === "active"
        ? [{ ...membership, role: current.role }]
        : [];
    });
    const response: AuthMeResponse = {
      ...context,
      memberships: availableWorkspaces,
      available_workspaces: availableWorkspaces,
    };
    return res.json(response);
  });

  app.post("/api/internal/runtime/reports", async (req: Request, res: Response) => {
    if (RUNTIME_REPORT_TOKEN && req.header("authorization") !== `Bearer ${RUNTIME_REPORT_TOKEN}`) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid runtime report token." });
    }
    if (!isValidRuntimeReport(req.body)) {
      return res.status(400).json({ code: "invalid_request", message: "Runtime report body is invalid." });
    }
    try {
      await runtimeEngine.applyExecutionReport(req.body);
      return res.status(202).json({ accepted: true });
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "RUN_NOT_FOUND" || code === "NODE_NOT_FOUND") {
        return sendDomainError(res, Object.assign(new Error(code === "RUN_NOT_FOUND" ? "Run not found." : "Node run not found."), { code: "not_found" }));
      }
      if (code === "INVALID_REPORT_STATUS") {
        return sendDomainError(res, Object.assign(new Error("Unsupported report status."), { code: "invalid_report_status" }), {
          code: "invalid_report_status",
          message: "Unsupported report status.",
          httpStatus: 409,
          retryable: false,
          severity: "error",
          remediation: "Send a report status declared by the Runtime protocol.",
          domain: "runtime",
        });
      }
      return sendDomainError(res, error, {
        code: "runtime_report_failed",
        message: "Runtime report processing failed.",
        httpStatus: 500,
        retryable: true,
        severity: "critical",
        remediation: "Retry the same report with its stable idempotency key after checking Runtime state.",
        domain: "runtime",
      });
    }
  });
}
