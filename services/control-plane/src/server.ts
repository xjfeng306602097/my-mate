import http from "node:http";
import { pruneLifecycleTraces } from "./lifecycle-trace-store.js";
import { shutdownLifecycleTracing } from "./lifecycle-tracing.js";
import { BIND_HOST, DATA_DIR, PORT, PUBLIC_BASE_URL } from "./config.js";
import { RUNTIME_DISPATCHER_KIND } from "./config.js";
import { acquireDataDirectoryLease } from "./data-directory-lease.js";
import { createApp } from "./app.js";
import { ConversationWebSocketHub } from "./conversation-websocket.js";
import { getExecutionAdapter } from "./execution-adapter-factory.js";
import { DockerWorkerProvisioner } from "./node-provisioner.js";
import { RuntimeWorkerHub } from "./runtime-worker-hub.js";
import { WorkerRuntimeDispatcher } from "./worker-runtime-dispatcher.js";
import { initializeCapabilityPluginHost } from "./plugin-host.js";
import { getMcpHost } from "./mcp-host.js";
import type { RuntimeEngine } from "./runtime/runtime-engine.js";
import { recoverRuntimeState } from "./runtime/runtime-recovery.js";
import { recoverPendingEvaluations } from "./evaluation/evaluation-engine.js";
import {
  resumeRequestedFailureReplays,
  scanRuntimeTimeouts,
} from "./runtime/runtime-recovery-service.js";
import { runMemoryMaintenanceSweep } from "./memory-lifecycle.js";
import { recoverBackgroundMemoryReviews } from "./memory-review-queue.js";
import { assertDesktopRuntimeConfiguration } from "./desktop-runtime-guard.js";
import { RuntimeMemoryMonitor } from "./runtime-memory-monitor.js";
import { applyRelationalPrimaryStartupMigrations, assertRelationalRuntimeStartupGate } from "./relational-runtime-gate.js";
import { shouldRunStartupConversationRecovery } from "./startup-recovery-policy.js";
import { recoverExecutionNetworks } from "./execution-network.js";
import { getWorkspaceShellSessions, recoverWorkspaceShellContainers } from "./workspace-shell-sessions.js";
import { reconcileWorkspaceServiceNetworks } from "./workspace-service-runner.js";

export function createControlPlaneRuntimeServer() {
  applyRelationalPrimaryStartupMigrations();
  assertRelationalRuntimeStartupGate();
  initializeCapabilityPluginHost();
  const runtimeMemoryMonitor = new RuntimeMemoryMonitor();
  const executionAdapter = getExecutionAdapter();
  const workerMode = ["docker", "docker-worker", "runtime-worker", "worker"].includes(
    RUNTIME_DISPATCHER_KIND,
  );
  const workerHub = workerMode ? new RuntimeWorkerHub() : null;
  const provisioner = workerHub ? new DockerWorkerProvisioner(workerHub) : null;
  const dispatcher =
    workerHub && provisioner
      ? new WorkerRuntimeDispatcher(workerHub, provisioner, executionAdapter)
      : undefined;
  let runtimeEngine: RuntimeEngine | null = null;
  const app = createApp({
    executionAdapter,
    dispatcher,
    provisioner,
    doctor: {
      workerHub,
      publicBaseUrl: PUBLIC_BASE_URL,
    },
    onRuntimeEngine: (engine) => {
      runtimeEngine = engine;
    },
    // The watchdog performs a synchronous all-session/memory projection. A
    // Desktop profile can contain a very large historical SQLite-KV payload,
    // so running it every few seconds would starve the local HTTP bridge.
    // Server deployments keep the existing watchdog; Desktop can opt in when
    // an operator explicitly wants the background scan.
    productIntelligenceWatchdog:
      process.env.MY_MATE_DESKTOP_RUNTIME !== "1" || process.env.MY_MATE_DESKTOP_PRODUCT_INTELLIGENCE === "1",
    runtimeMemoryMonitor,
  });
  const server = http.createServer(app);
  workerHub?.attach(server);
  const conversationHub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  app.locals.setConversationDesktopCapabilityHandler?.(
    (request: import("./conversation-tools.js").ConversationDesktopCapabilityRequest, signal?: AbortSignal) =>
      conversationHub.requestDesktopCapability(request, `recovery:${request.action_id}`, signal),
  );
  conversationHub.attach(server);
  return {
    app,
    server,
    workerHub,
    provisioner,
    dispatcher,
    runtimeEngine,
    conversationHub,
    runtimeMemoryMonitor,
  };
}

assertDesktopRuntimeConfiguration();
const dataDirectoryLease = acquireDataDirectoryLease(DATA_DIR, PORT);
let runtime: ReturnType<typeof createControlPlaneRuntimeServer>;
try {
  runtime = createControlPlaneRuntimeServer();
} catch (error) {
  dataDirectoryLease.release();
  throw error;
}
let recoveryWatchdog: NodeJS.Timeout | null = null;
let recoveryScanRunning = false;
let memoryMaintenanceWatchdog: NodeJS.Timeout | null = null;
let memoryMaintenanceRunning = false;
let userScheduleWatchdog: NodeJS.Timeout | null = null;
let humanLoopWatchdog: NodeJS.Timeout | null = null;
let userScheduleScanRunning = false;
let agentDagSupervisorWatchdog: NodeJS.Timeout | null = null;
let agentDagSupervisorStartTimer: NodeJS.Timeout | null = null;

async function startControlPlane(): Promise<void> {
  setImmediate(() => { void pruneLifecycleTraces().catch(() => {}); });
  await recoverWorkspaceShellContainers().catch(() => undefined);
  setInterval(() => { void getWorkspaceShellSessions().reap().catch(() => undefined); }, 60_000).unref();
  const executionNetworks = await recoverExecutionNetworks();
  reconcileWorkspaceServiceNetworks(executionNetworks.removed);
  if (executionNetworks.failed.length) throw new Error(`Execution namespace recovery failed: ${executionNetworks.failed.join(", ")}`);
  const conversationRecoveryCutoff = new Date().toISOString();
  const evaluationRecovery = recoverPendingEvaluations();
  if (evaluationRecovery.queued || evaluationRecovery.recovered || evaluationRecovery.failed) {
    console.log(
      `Evaluation recovery: ${evaluationRecovery.queued} queued, ${evaluationRecovery.recovered} recovered, ${evaluationRecovery.failed} failed.`,
    );
  }
  // Bind the WebSocket endpoint before reconciling persisted leases. A worker
  // that survived a Control Plane restart must get a reconnect window before
  // recovery decides that its container is orphaned and force-cleans it.
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      runtime.server.off("error", onError);
      reject(error);
    };
    runtime.server.once("error", onError);
    runtime.server.listen(PORT, BIND_HOST, () => {
      runtime.server.off("error", onError);
      resolve();
    });
  });
  console.log(`My Mate control-plane listening on http://${BIND_HOST}:${PORT}`);
  // Connect configured external MCP servers (npx/uvx stdio or HTTP) asynchronously
  // after binding the loopback port so slow external tool runtimes never block Desktop startup.
  void getMcpHost().initialize().catch((error) => {
    console.error("MCP host background initialization failed:", error);
  });
  console.log(
    `Runtime dispatcher: ${runtime.dispatcher?.kind || "legacy-execution-adapter"}`,
  );
  const memory = runtime.runtimeMemoryMonitor.start();
  console.log(`Runtime memory monitor: ${memory.pressure}, heap ${(memory.sample.heap_used_ratio * 100).toFixed(1)}%.`);
  const configuredWorkerReconnectGraceMs = Number(
    process.env.MY_MATE_WORKER_RECONNECT_GRACE_MS || process.env.MY_MATE_STARTUP_RECOVERY_GRACE_MS || 5_000,
  );
  const workerReconnectGraceMs = Number.isFinite(configuredWorkerReconnectGraceMs)
    ? Math.max(0, configuredWorkerReconnectGraceMs)
    : 5_000;
  if (runtime.workerHub && workerReconnectGraceMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, workerReconnectGraceMs));
  }
  if (runtime.runtimeEngine) {
    try {
      const summary = await recoverRuntimeState({
        engine: runtime.runtimeEngine,
        provisioner: runtime.provisioner,
      });
      if (summary.scanned_runs > 0 || summary.reconciliation) {
        console.log(
          `Runtime recovery: ${summary.recovered_runs.length} recovered, ${summary.redispatched_runs.length} redispatched, ${summary.cleanup_failed_leases.length} cleanup failures.`,
        );
      }
      const timeoutRecovery = await scanRuntimeTimeouts({
        engine: runtime.runtimeEngine,
        dispatcher: runtime.dispatcher,
        provisioner: runtime.provisioner,
      });
      if (timeoutRecovery.detected > 0) {
        console.log(
          `Timeout compensation: ${timeoutRecovery.completed} completed, ${timeoutRecovery.failed} failed.`,
        );
      }
      const replayRecovery = await resumeRequestedFailureReplays({ engine: runtime.runtimeEngine });
      if (replayRecovery.resumed.length || replayRecovery.failed.length) {
        console.log(
          `Failure replay recovery: ${replayRecovery.resumed.length} resumed, ${replayRecovery.failed.length} failed.`,
        );
      }
    } catch (error) {
      console.error("Runtime recovery failed:", error);
    }
  }
  const onServerStarted = () => {
    // Let the health probes complete before the synchronous prefix of the
    // historical recovery scans runs. Desktop starts Gateway and Studio from
    // these probes; running recovery inline here can starve both endpoints.
    const configuredStartupRecoveryGraceMs = Number(
      process.env.MY_MATE_STARTUP_RECOVERY_GRACE_MS || 5_000,
    );
    const startupRecoveryGraceMs = Number.isFinite(configuredStartupRecoveryGraceMs)
      ? Math.max(1_000, configuredStartupRecoveryGraceMs)
      : 5_000;
    const startupConversationRecoveryEnabled = shouldRunStartupConversationRecovery(process.env);
    const startupRecoveryTimer = setTimeout(() => {
      if (startupConversationRecoveryEnabled) {
        void runtime.app.locals.recoverConversationCheckpoints?.(conversationRecoveryCutoff).then((summary: {
          recovered?: number;
          results?: unknown[];
        }) => {
          if (summary?.recovered) {
            console.log(`Conversation recovery: ${summary.recovered} interrupted checkpoint(s) inspected.`);
          }
        }).catch((error: unknown) => console.error("Conversation checkpoint recovery failed:", error));
      } else {
        // A Desktop profile can contain a very large backlog of historical
        // checkpoints.  Replaying them on the Control Plane's event loop
        // starves the local health/bridge endpoints and leaves the app stuck
        // on its startup screen. New conversations remain fully supported;
        // recovery can be explicitly enabled for an operator run when needed.
        console.log("Conversation recovery: deferred for Desktop startup.");
      }
      void runtime.app.locals.recoverAgentDags?.().then((summary: {
        recovered?: number;
        resumed?: string[];
        deferred?: string[];
      }) => {
        if (summary?.recovered) {
          console.log(`Agent DAG recovery: ${summary.resumed?.length || 0} resumed, ${summary.deferred?.length || 0} waiting for human input.`);
        }
      }).catch((error: unknown) => console.error("Agent DAG recovery failed:", error));
    }, startupRecoveryGraceMs);
    startupRecoveryTimer.unref?.();
  };
  onServerStarted();
  const superviseAgentDags = () => {
    try {
      runtime.app.locals.superviseAgentDags?.();
    } catch (error) {
      console.error("Agent DAG supervision failed:", error);
    }
  };
  const configuredAgentDagSupervisorIntervalMs = Number(
    process.env.MY_MATE_AGENT_DAG_SUPERVISOR_INTERVAL_MS || 1_000,
  );
  const agentDagSupervisorIntervalMs = Number.isFinite(configuredAgentDagSupervisorIntervalMs)
    ? Math.max(250, configuredAgentDagSupervisorIntervalMs)
    : 1_000;
  const configuredStartupRecoveryGraceMs = Number(
    process.env.MY_MATE_STARTUP_RECOVERY_GRACE_MS || 5_000,
  );
  const startupRecoveryGraceMs = Number.isFinite(configuredStartupRecoveryGraceMs)
    ? Math.max(1_000, configuredStartupRecoveryGraceMs)
    : 5_000;
  agentDagSupervisorStartTimer = setTimeout(() => {
    agentDagSupervisorStartTimer = null;
    agentDagSupervisorWatchdog = setInterval(superviseAgentDags, agentDagSupervisorIntervalMs);
    agentDagSupervisorWatchdog.unref();
  }, startupRecoveryGraceMs);
  agentDagSupervisorStartTimer.unref();
  if (runtime.runtimeEngine) {
    const engine = runtime.runtimeEngine;
    const intervalMs = Math.max(250, Number(process.env.MY_MATE_RECOVERY_SCAN_INTERVAL_MS || 1000));
    recoveryWatchdog = setInterval(() => {
      if (recoveryScanRunning) return;
      recoveryScanRunning = true;
      void scanRuntimeTimeouts({
        engine,
        dispatcher: runtime.dispatcher,
        provisioner: runtime.provisioner,
      })
        .catch((error) => console.error("Runtime timeout scan failed:", error))
        .finally(() => {
          recoveryScanRunning = false;
        });
    }, intervalMs);
    recoveryWatchdog.unref();
  }
  const maintainMemory = async () => {
    if (memoryMaintenanceRunning) return;
    memoryMaintenanceRunning = true;
    try {
      await runMemoryMaintenanceSweep({ dueOnly: true });
      await recoverBackgroundMemoryReviews();
    } catch (error) {
      console.error("Memory maintenance failed:", error);
    } finally {
      memoryMaintenanceRunning = false;
    }
  };
  memoryMaintenanceWatchdog = setInterval(maintainMemory, 60_000);
  memoryMaintenanceWatchdog.unref();
  // Recover persisted capture at startup; future quiet-window jobs arm their timers.
  void maintainMemory();
  const runUserScheduleScan = () => {
    if (userScheduleScanRunning) return;
    userScheduleScanRunning = true;
    void runtime.app.locals.runDueUserSchedules?.(10)
      .catch((error: unknown) => console.error("User schedule scan failed:", error))
      .finally(() => { userScheduleScanRunning = false; });
  };
  // Do not execute a potentially large backlog of historical schedules on
  // the Desktop process before its bridge becomes responsive. The periodic
  // watchdog below still handles newly-due schedules; operators can opt back
  // into the immediate scan with MY_MATE_DESKTOP_STARTUP_SCHEDULE_SCAN=1.
  if (process.env.MY_MATE_DESKTOP_RUNTIME !== "1" || process.env.MY_MATE_DESKTOP_STARTUP_SCHEDULE_SCAN === "1") {
    runUserScheduleScan();
  }
  userScheduleWatchdog = setInterval(runUserScheduleScan, 15_000);
  userScheduleWatchdog.unref();
  humanLoopWatchdog = setInterval(() => {
    void runtime.app.locals.recoverHumanLoop?.().catch((error: unknown) => console.error("Human Loop recovery deferred:", error));
  }, 3_000);
  humanLoopWatchdog.unref();
}

void startControlPlane().catch((error) => {
  dataDirectoryLease.release();
  console.error("Control Plane startup failed:", error);
  process.exitCode = 1;
});

let shutdownStarted = false;
async function shutdown(): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  if (recoveryWatchdog) clearInterval(recoveryWatchdog);
  if (memoryMaintenanceWatchdog) clearInterval(memoryMaintenanceWatchdog);
  if (userScheduleWatchdog) clearInterval(userScheduleWatchdog);
  runtime.app.locals.stopUserSchedules?.();
  if (humanLoopWatchdog) clearInterval(humanLoopWatchdog);
  if (agentDagSupervisorWatchdog) clearInterval(agentDagSupervisorWatchdog);
  if (agentDagSupervisorStartTimer) clearTimeout(agentDagSupervisorStartTimer);
  runtime.runtimeMemoryMonitor.stop();
  if (runtime.app.locals.productIntelligenceWatchdog) {
    clearInterval(runtime.app.locals.productIntelligenceWatchdog);
  }
  await getWorkspaceShellSessions().closeAll().catch(() => undefined);
  await getMcpHost().shutdown();
  runtime.workerHub?.close();
  runtime.conversationHub.close();
  runtime.server.close(() => {
    void shutdownLifecycleTracing().catch(() => {}).finally(() => {
      dataDirectoryLease.release();
      process.exit(0);
    });
  });
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
process.once("exit", () => dataDirectoryLease.release());
