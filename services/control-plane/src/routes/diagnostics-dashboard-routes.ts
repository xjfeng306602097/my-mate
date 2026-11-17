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
import { buildExecutionEffectivenessComparison } from "../execution-effectiveness.js";
import { listSessions } from "../session-store.js";
import { listRuns } from "../run-store.js";
import { isPlainObject } from "../utils.js";
import type { DoctorMode, DoctorRuntime, DoctorRequest } from "../diagnostics/types.js";
import { runDoctor } from "../diagnostics/doctor-service.js";
import { type DashboardObservabilityStatusFilter, buildDashboardSummary } from "../dashboard-summary.js";
import { getSingleParam, getPositiveNumberQueryParam } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface DiagnosticsDashboardRoutesDependencies {
  options: { executionAdapter?: ExecutionAdapter; dispatcher?: RuntimeDispatcher; agentDagExecutionBoundary?: AgentDagExecutionBoundary; provisioner?: NodeProvisioner | null; onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void; doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">; security?: SecurityOptions; desktopBridgeToken?: string; productIntelligenceWatchdog?: boolean; conversation?: { fetchImpl?: typeof fetch; firstResponseTimeoutMs?: number; toolExecutor?: typeof executeConversationTool; }; artifactWorker?: { preflight?: typeof checkArtifactWorkerAvailability; run?: typeof runArtifactWorker; }; runtimeMemoryMonitor?: RuntimeMemoryMonitor; sessionWorkspaceProjectionTuning?: { activeCacheTtlMs?: number; quiescentCacheTtlMs?: number; streamBackstopIntervalMs?: number; streamPollIntervalMs?: number; streamBackstopJitterMs?: number; }; onSessionWorkspaceProjectionBuild?: (event: { sessionId: string; quiescent: boolean; }) => void; onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void; } | undefined;
  runtimeEngine: RuntimeEngine;
  executionAdapter: ExecutionAdapter;
}

export function registerDiagnosticsDashboardRoutes(app: Express, dependencies: DiagnosticsDashboardRoutesDependencies): void {
  const {
    options,
    runtimeEngine,
    executionAdapter,
  } = dependencies;

  app.post("/api/diagnostics/doctor", async (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body : {};
    const mode = (body.mode || "quick") as DoctorMode;
    const runtime = body.runtime as DoctorRuntime | undefined;
    const validModes: DoctorMode[] = ["quick", "docker", "model"];
    const validRuntimes: DoctorRuntime[] = [
      "local",
      "docker-worker",
      "codex",
      "claude-sdk",
      "kimi",
      "glm",
    ];
    if (
      !validModes.includes(mode) ||
      (runtime !== undefined && !validRuntimes.includes(runtime)) ||
      (body.model_probe !== undefined && typeof body.model_probe !== "boolean") ||
      (body.web_probe !== undefined && typeof body.web_probe !== "boolean") ||
      (body.provider_connection_id !== undefined && typeof body.provider_connection_id !== "string")
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "mode must be quick, docker, or model; runtime, provider_connection_id, model_probe, and web_probe must use supported values.",
      });
    }

    const request: DoctorRequest = {
      mode,
      runtime,
      model_probe: body.model_probe === true,
      web_probe: body.web_probe === true,
      provider_connection_id: typeof body.provider_connection_id === "string"
        ? body.provider_connection_id.trim() || undefined
        : undefined,
    };
    const report = await runDoctor(request, {
      ...(options?.doctor || {}),
      runtimeStatus: runtimeEngine.getRuntimeStatus(),
      executionAdapterKind: executionAdapter.kind,
    });
    return res.json(report);
  });

  app.get("/api/dashboard/summary", (req: Request, res: Response) => {
    const windowRaw = getSingleParam(req.query.window_hours);
    const parsedWindow = getPositiveNumberQueryParam(req.query.window_hours);
    const statusRaw = getSingleParam(req.query.status)?.toLowerCase() || "all";
    const allowedStatuses = new Set<DashboardObservabilityStatusFilter>([
      "all",
      "active",
      "terminal",
      "completed",
      "failed",
      "cancelled",
    ]);
    const correlationLimitRaw = getSingleParam(req.query.correlation_limit);
    const correlationLimit = getPositiveNumberQueryParam(req.query.correlation_limit);
    const compareRaw = getSingleParam(req.query.compare)?.toLowerCase() || "none";
    if (
      (windowRaw && (parsedWindow === null || parsedWindow > 720)) ||
      !allowedStatuses.has(statusRaw as DashboardObservabilityStatusFilter) ||
      (correlationLimitRaw && (correlationLimit === null || correlationLimit > 100)) ||
      !["none", "previous"].includes(compareRaw) ||
      (compareRaw === "previous" && !windowRaw)
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "Dashboard filters require window_hours between 1 and 720, " +
          "status all/active/terminal/completed/failed/cancelled, correlation_limit between 1 and 100, " +
          "and compare none/previous; previous comparison requires window_hours.",
      });
    }
    res.json(
      buildDashboardSummary({
        executionAdapterKind: executionAdapter.kind,
        observability: {
          windowHours: windowRaw ? parsedWindow : null,
          status: statusRaw as DashboardObservabilityStatusFilter,
          correlationLimit: correlationLimit || 20,
          compare: compareRaw as "none" | "previous",
        },
      }),
    );
  });

  app.get("/api/execution-effectiveness", (_req: Request, res: Response) => {
    return res.json(buildExecutionEffectivenessComparison(listSessions(), listRuns()));
  });
}
