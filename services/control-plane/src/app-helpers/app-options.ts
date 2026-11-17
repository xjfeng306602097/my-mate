

import type { ExecutionAdapter } from "../execution-adapter.js";

import { checkArtifactWorkerAvailability, runArtifactWorker } from "../artifact-worker-runner.js";

import type { RuntimeMemoryMonitor } from "../runtime-memory-monitor.js";

import { executeConversationTool } from "../conversation-tools.js";

import { type WorkflowLifecycleAuditReport } from "../workflow-lifecycle-audit.js";

import { type AgentDagExecutionBoundary } from "../config.js";

import { type SecurityOptions } from "../request-security.js";

import { type DoctorServiceOptions } from "../diagnostics/doctor-service.js";

import type { NodeProvisioner } from "../node-provisioner.js";
import { RuntimeEngine } from "../runtime/runtime-engine.js";
import type { RuntimeDispatcher } from "../runtime-dispatcher.js";

export type CreateAppOptions = {
  executionAdapter?: ExecutionAdapter;
  dispatcher?: RuntimeDispatcher;
  agentDagExecutionBoundary?: AgentDagExecutionBoundary;
  provisioner?: NodeProvisioner | null;
  onRuntimeEngine?: (runtimeEngine: RuntimeEngine) => void;
  doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">;
  security?: SecurityOptions;
  desktopBridgeToken?: string;
  productIntelligenceWatchdog?: boolean;
  conversation?: {
    fetchImpl?: typeof fetch;
    firstResponseTimeoutMs?: number;
    toolExecutor?: typeof executeConversationTool;
  };
  artifactWorker?: {
    preflight?: typeof checkArtifactWorkerAvailability;
    run?: typeof runArtifactWorker;
  };
  runtimeMemoryMonitor?: RuntimeMemoryMonitor;
  sessionWorkspaceProjectionTuning?: {
    activeCacheTtlMs?: number;
    quiescentCacheTtlMs?: number;
    streamBackstopIntervalMs?: number;
    streamPollIntervalMs?: number;
    streamBackstopJitterMs?: number;
  };
  onSessionWorkspaceProjectionBuild?: (event: {
    sessionId: string;
    quiescent: boolean;
  }) => void;
  onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void;
};
