import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DockerWorkerProvisioner,
  buildWorkerProvisionRequest,
  type DockerCommandResult,
} from "../src/node-provisioner.js";
import {
  ExecutionAdapterRuntimeDispatcher,
  type RuntimeDispatchResult,
} from "../src/runtime-dispatcher.js";
import type { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import { WorkerRuntimeDispatcher } from "../src/worker-runtime-dispatcher.js";
import { LocalExecutionAdapter } from "../src/local-execution-engine.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { NodeProvisioner } from "../src/node-provisioner.js";
import { saveRuntimeWorkerRecord } from "../src/runtime/runtime-worker-store.js";
import {
  getWorkerLeaseRecord,
  listWorkerLeaseRecords,
  saveWorkerLeaseRecord,
  type WorkerLeaseRecord,
} from "../src/runtime/worker-lease-store.js";
import {
  getRuntimeHumanGate,
  saveRuntimeHumanGate,
} from "../src/runtime/human-gate-store.js";
import {
  createRuntimeJobRecord,
  getRuntimeJobRecord,
  applyRuntimeDispatchResultToJobRecord,
  saveRuntimeJobRecord,
} from "../src/runtime/runtime-job-store.js";
import type { DispatchEnvelope, NormalizedExecutionReport } from "../src/types.js";
import { createStubExecutionAdapter, resetTestRoot } from "./helpers.js";
import { setManagedProviderCredential } from "../src/provider-secret-store.js";
import { finalizeRunWorkspace } from "../src/runtime/run-workspace.js";

function buildEnvelope(overrides: Partial<DispatchEnvelope> = {}): DispatchEnvelope {
  return {
    run_id: "run-dispatcher-001",
    node_run_id: "node-run-dispatcher-001",
    template_id: "template-dispatcher",
    template_version: 1,
    workspace_id: "workspace-dispatcher",
    requested_by: "tester",
    intent: "Verify runtime dispatcher",
    node_id: "node_dispatcher",
    node_name: "Dispatcher Node",
    node_type: "agent_task",
    agent_id: "dispatcher-agent",
    runtime_agent_ref: "dispatcher-runtime",
    agent_runtime: "codex",
    harness_profile: null,
    allowed_skills: [],
    allowed_tools: [],
    registry_provenance: {
      agent_id_requested: "dispatcher-agent",
      agent_id_resolved: "dispatcher-agent",
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: 900,
    parallelism_budget: 1,
    retry_policy: {
      max_attempts: 1,
      attempt: 1,
    },
    input_payload: {
      node_config: {},
    },
    output_contract: {},
    trace_context: {
      run_id: "run-dispatcher-001",
      node_run_id: "node-run-dispatcher-001",
      requested_by: "tester",
    },
    ...overrides,
  };
}

test("ExecutionAdapterRuntimeDispatcher wraps adapter dispatch in runtime result", async () => {
  const adapter = createStubExecutionAdapter();
  const dispatcher = new ExecutionAdapterRuntimeDispatcher(adapter);
  const job = buildRuntimeWorkerJob(buildEnvelope(), {
    createdAt: "2026-07-10T00:00:00.000Z",
    dispatchSequence: 3,
  });

  const result = await dispatcher.dispatchJob(job);

  assert.equal(adapter.dispatchEnvelopes.length, 1);
  assert.equal(adapter.dispatchEnvelopes[0]?.node_run_id, "node-run-dispatcher-001");
  assert.equal(result.job, job);
  assert.equal(result.target_kind, "docker-worker");
  assert.equal(result.status, "accepted");
  assert.equal(result.dispatch_id, "disp_stub_node-run-dispatcher-001");
  assert.equal(result.worker_id, null);
  assert.equal(result.lease_id, null);
  assert.equal(result.compatibility.adapter_kind, "stub");
  assert.deepEqual(result.compatibility.raw_ref, {
    dispatch_id: "disp_stub_node-run-dispatcher-001",
    provider_refs: {},
  });
});

test("WorkerRuntimeDispatcher maps pause to a labelled recoverable cancellation", () => {
  resetTestRoot();
  const controls: Array<Record<string, unknown>> = [];
  const cancelledQueues: Array<Record<string, unknown>> = [];
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    sendControl(input: Record<string, unknown>) {
      controls.push(input);
      return true;
    },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() { throw new Error("not used"); },
    cancelQueued(input) { cancelledQueues.push(input); return 0; },
  };
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
  const job = buildRuntimeWorkerJob(buildEnvelope(), { createdAt: "2026-07-10T00:00:00.000Z" });
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "running" }));
  saveWorkerLeaseRecord({
    lease_id: "lease-pause",
    worker_id: "worker-pause",
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: "container-pause",
    execution_ref: null,
    acquired_at: "2026-07-10T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });

  dispatcher.notifyRunAction(job.run_id, "pause");

  assert.equal(cancelledQueues.length, 1);
  assert.match(String(cancelledQueues[0]?.reason), /paused/i);
  assert.deepEqual(controls, [{
    workerId: "worker-pause",
    jobId: job.job_id,
    action: "cancel",
    reason: "run_pause",
  }]);
});

test("WorkerRuntimeDispatcher cleans up an accepted job when cancellation control is unavailable", async () => {
  resetTestRoot();
  const released: string[] = [];
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    sendControl() { return false; },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() { throw new Error("not used"); },
    async releaseWorker(_lease, reason) {
      released.push(reason || "released");
      return {
        status: "succeeded",
        lease_id: "lease-control-unavailable",
        run_id: "run-dispatcher-001",
        node_run_id: "node-run-dispatcher-001",
        worker_id: "worker-control-unavailable",
        attempt_id: "cleanup-test",
        attempt: 1,
        reason: reason || "released",
        container_ref: null,
        resource_found: true,
        capacity_released: true,
        started_at: "2026-07-10T00:00:00.000Z",
        completed_at: "2026-07-10T00:00:01.000Z",
        error: null,
      };
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
  const job = buildRuntimeWorkerJob(buildEnvelope(), { createdAt: "2026-07-10T00:00:00.000Z" });
  saveWorkerLeaseRecord({
    lease_id: "lease-control-unavailable",
    worker_id: "worker-control-unavailable",
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: "container-control-unavailable",
    execution_ref: null,
    acquired_at: "2026-07-10T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });

  assert.equal(dispatcher.cancelJob(job.job_id, "conversation_turn_timeout"), false);
  while (released.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(released, ["conversation_turn_timeout:control_unavailable"]);
  while (getWorkerLeaseRecord(job.run_id, "lease-control-unavailable")?.status === "active") {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(getWorkerLeaseRecord(job.run_id, "lease-control-unavailable")?.status, "released");
});

test("WorkerRuntimeDispatcher replays a delivered cancellation after a late dispatch acknowledgement", async () => {
  resetTestRoot();
  const controls: Array<Record<string, unknown>> = [];
  let dispatchStarted!: () => void;
  let resolveAck!: () => void;
  const started = new Promise<void>((resolve) => { dispatchStarted = resolve; });
  const acknowledged = new Promise<void>((resolve) => { resolveAck = resolve; });
  const job = buildRuntimeWorkerJob(buildEnvelope(), { jobId: "job-late-cancellation-ack" });
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    sendControl(input: Record<string, unknown>) { controls.push(input); return true; },
    async dispatchJob() {
      dispatchStarted();
      await acknowledged;
      return {
        sent_at: "2026-07-10T00:00:01.000Z",
        status: "accepted",
      };
    },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker(request) {
      saveRuntimeWorkerRecord({
        worker_id: "worker-late-cancellation-ack",
        status: "connected",
        version: "0.1.0",
        capabilities: [],
        supported_harnesses: ["codex"],
        harness_capabilities: {},
        active_job_id: null,
        expected_at: null,
        registered_at: request.requested_at,
        last_heartbeat_at: request.requested_at,
        disconnected_at: null,
        released_at: null,
        metadata: {},
      });
      return {
        status: "ready",
        lease: {
          lease_id: "lease-late-cancellation-ack",
          worker_id: "worker-late-cancellation-ack",
          job_id: request.job.job_id,
          target_kind: "docker-worker",
          run_id: request.job.run_id,
          node_run_id: request.job.node_run_id,
          container_id: "container-late-cancellation-ack",
          execution_ref: null,
          acquired_at: request.requested_at,
          expires_at: null,
          metadata: {},
        },
      };
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());

  const dispatch = dispatcher.dispatchJob(job);
  await started;
  assert.equal(dispatcher.cancelJob(job.job_id, "conversation_turn_timeout"), true);
  resolveAck();
  await dispatch;

  assert.deepEqual(controls, [
    { workerId: "worker-late-cancellation-ack", jobId: job.job_id, action: "cancel", reason: "conversation_turn_timeout" },
    { workerId: "worker-late-cancellation-ack", jobId: job.job_id, action: "cancel", reason: "conversation_turn_timeout" },
  ]);
});

test("WorkerRuntimeDispatcher keeps a terminal release when an older cancellation cleanup finishes late", async () => {
  resetTestRoot();
  let terminalHandler: ((event: unknown) => Promise<void>) | null = null;
  let releaseCalls = 0;
  let firstCleanupStarted!: () => void;
  let finishFirstCleanup!: () => void;
  const firstStarted = new Promise<void>((resolve) => { firstCleanupStarted = resolve; });
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    setTerminalEventHandler(handler: (event: unknown) => Promise<void>) { terminalHandler = handler; },
    sendControl() { return false; },
  } as unknown as RuntimeWorkerHub;
  const job = buildRuntimeWorkerJob(buildEnvelope(), { jobId: "job-cancellation-cleanup-race" });
  const cleanupResult = (status: "succeeded" | "failed", reason: string) => ({
    status,
    lease_id: "lease-cancellation-cleanup-race",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    worker_id: "worker-cancellation-cleanup-race",
    attempt_id: `cleanup-race-${releaseCalls}`,
    attempt: releaseCalls,
    reason,
    container_ref: "container-cancellation-cleanup-race",
    resource_found: true,
    capacity_released: status === "succeeded",
    started_at: "2026-07-10T00:00:00.000Z",
    completed_at: "2026-07-10T00:00:01.000Z",
    error: status === "failed" ? "late cleanup failure" : null,
  });
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() { throw new Error("not used"); },
    async releaseWorker(_lease, reason) {
      releaseCalls += 1;
      if (releaseCalls === 1) {
        firstCleanupStarted();
        await new Promise<void>((resolve) => { finishFirstCleanup = resolve; });
        return cleanupResult("failed", reason || "released");
      }
      return cleanupResult("succeeded", reason || "released");
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
  saveWorkerLeaseRecord({
    lease_id: "lease-cancellation-cleanup-race",
    worker_id: "worker-cancellation-cleanup-race",
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: "container-cancellation-cleanup-race",
    execution_ref: null,
    acquired_at: "2026-07-10T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });

  assert.equal(dispatcher.cancelJob(job.job_id, "conversation_turn_timeout"), false);
  await firstStarted;
  await terminalHandler!({
    event_id: `${job.job_id}:completed`,
    kind: "worker.completed",
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
  });
  assert.equal(getWorkerLeaseRecord(job.run_id, "lease-cancellation-cleanup-race")?.status, "released");

  finishFirstCleanup();
  while (releaseCalls < 2) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const lease = getWorkerLeaseRecord(job.run_id, "lease-cancellation-cleanup-race");
  assert.equal(lease?.status, "released");
  assert.equal(lease?.release_reason, "worker.completed");
});

test("ExecutionAdapterRuntimeDispatcher forwards worker report events to legacy adapter", async () => {
  const reports: NormalizedExecutionReport[] = [];
  const adapter = {
    ...createStubExecutionAdapter(),
    async handleReport(report: NormalizedExecutionReport) {
      reports.push(report);
    },
  };
  const dispatcher = new ExecutionAdapterRuntimeDispatcher(adapter);
  const report: NormalizedExecutionReport = {
    run_id: "run-dispatcher-001",
    node_run_id: "node-run-dispatcher-001",
    status: "running",
    progress: {
      percent: 50,
      message: "Runtime worker is running",
    },
    artifacts: [],
    error: null,
    raw_ref: {
      dispatch_id: "disp-runtime",
      provider_refs: {},
    },
    created_at: "2026-07-10T00:00:00.000Z",
  };

  await dispatcher.handleWorkerEvent({
    event_id: "evt-runtime-worker",
    idempotency_key: "run-001:node-run-001:job-001:1:worker.progress",
    sequence: 1,
    kind: "worker.progress",
    job_id: "job-runtime",
    run_id: report.run_id,
    node_run_id: report.node_run_id,
    worker_id: null,
    created_at: report.created_at,
    report,
  });

  assert.deepEqual(reports, [report]);
});

test("conversation Worker receipts survive a detached listener and bypass legacy workflow routing", async () => {
  resetTestRoot();
  const hub = { setEventHandler() {}, setStaleHandler() {} } as unknown as RuntimeWorkerHub;
  const dispatcher = new WorkerRuntimeDispatcher(hub, { kind: "test", async provisionWorker() { throw Error("unexpected dispatch"); } }, createStubExecutionAdapter());
  let legacyEvents = 0;
  dispatcher.bindWorkerEventHandler(async () => { legacyEvents++; });
  const job = buildRuntimeWorkerJob(buildEnvelope({ template_id: "conversation-turn", node_type: "conversation_turn",
    input_payload: { conversation_session_id: "session-1" } }));
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "dispatching" }));
  const event = { event_id: "event-1", idempotency_key: "once", sequence: 1, job_id: job.job_id, run_id: job.run_id,
    node_run_id: job.node_run_id, worker_id: "worker-1", created_at: job.created_at };
  const report = { run_id: job.run_id, node_run_id: job.node_run_id, status: "completed" as const, progress: { percent: 100, message: "Done" },
    artifacts: [], error: null, raw_ref: { dispatch_id: null, provider_refs: {} }, created_at: job.created_at };
  await dispatcher.handleWorkerEvent({ ...event, kind: "worker.completed", report });
  assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)?.finished_at, event.created_at);
  await dispatcher.handleWorkerEvent({ ...event, event_id: "earlier", kind: "worker.accepted", report: { ...report, status: "accepted" } });
  assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)?.status, "completed");
  assert.equal(legacyEvents, 0);
  await dispatcher.handleWorkerEvent({ ...event, job_id: "legacy-workflow-job", kind: "worker.completed", report });
  assert.equal(legacyEvents, 1);
});

test("WorkerRuntimeDispatcher executes low-risk local jobs without provisioning Docker", async () => {
  let provisionCalls = 0;
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() {
      provisionCalls += 1;
      throw new Error("Local jobs must not provision a container.");
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, createStubExecutionAdapter());
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "local",
    runtime_agent_ref: null,
    allowed_tools: ["read"],
    input_payload: { node_config: { worker_target_kind: "local" } },
  }));

  const result = await dispatcher.dispatchJob(job);
  assert.equal(result.target_kind, "local");
  assert.equal(result.compatibility.adapter_kind, "in-process-runtime-worker");
  assert.equal(result.worker_events?.at(-1)?.kind, "worker.completed");
  assert.equal(provisionCalls, 0);
});

test("WorkerRuntimeDispatcher rejects finite-budget opaque harnesses before leasing or using the production compatibility adapter", async () => {
  resetTestRoot();
  let provisionCalls = 0;
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker() {
      provisionCalls += 1;
      throw new Error("Opaque finite-budget jobs must not provision a Worker.");
    },
  };
  // This is the actual default adapter wired by server.ts. Its dispatchNode()
  // only acknowledges legacy work, so a bounded opaque Worker must not reach it.
  const dispatcher = new WorkerRuntimeDispatcher(workerHub, provisioner, new LocalExecutionAdapter());
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "kimi",
    runtime_agent_ref: "kimi-flash",
    input_payload: { max_tool_rounds: 2, accumulated_tool_rounds: 0, node_config: {} },
  }));

  await assert.rejects(
    dispatcher.dispatchJob(job),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_tool_budget_capability_unavailable",
  );
  assert.equal(provisionCalls, 0);
});

test("WorkerRuntimeDispatcher keeps finite-budget Claude SDK jobs on a Worker only with pre-tool admission", async () => {
  resetTestRoot();
  let dispatchCalls = 0;
  let provisionCalls = 0;
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker(request) {
      provisionCalls += 1;
      saveRuntimeWorkerRecord({
        worker_id: "worker-claude-budget",
        status: "connected",
        version: "0.1.0",
        capabilities: [],
        supported_harnesses: ["claude-sdk"],
        harness_capabilities: {
          "claude-sdk": { controls: ["cancel"], native_human_gate: false, tool_budget_admission: "pre_tool" },
        },
        active_job_id: null,
        expected_at: null,
        registered_at: request.requested_at,
        last_heartbeat_at: request.requested_at,
        disconnected_at: null,
        released_at: null,
        metadata: {},
      });
      return {
        status: "ready",
        lease: {
          lease_id: "lease-claude-budget",
          worker_id: "worker-claude-budget",
          job_id: request.job.job_id,
          target_kind: "docker-worker",
          run_id: request.job.run_id,
          node_run_id: request.job.node_run_id,
          container_id: "container-claude-budget",
          execution_ref: null,
          acquired_at: request.requested_at,
          expires_at: null,
          metadata: {},
        },
      };
    },
  };
  const workerHubWithDispatch = {
    ...workerHub,
    async dispatchJob() {
      dispatchCalls += 1;
      return { status: "accepted" as const, sent_at: "2026-07-10T00:00:01.000Z" };
    },
  } as unknown as RuntimeWorkerHub;
  const dispatcher = new WorkerRuntimeDispatcher(workerHubWithDispatch, provisioner, createStubExecutionAdapter());
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "claude-sdk",
    runtime_agent_ref: "sonnet",
    input_payload: { max_tool_rounds: 2, accumulated_tool_rounds: 0, node_config: {} },
  }));

  const result = await dispatcher.dispatchJob(job);

  assert.equal(result.status, "accepted");
  assert.equal(provisionCalls, 1);
  assert.equal(dispatchCalls, 1);
});

test("DockerWorkerProvisioner builds an isolated worker container and filters secret env", async () => {
  resetTestRoot();
  const sourceWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-source-"));
  fs.writeFileSync(path.join(sourceWorkspace, "README.md"), "sandbox source\n", "utf8");
  fs.writeFileSync(path.join(sourceWorkspace, ".env"), "SECRET=blocked\n", "utf8");
  const previousPassthrough = process.env.MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV;
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  const previousSafeRuntimeFlag = process.env.SAFE_RUNTIME_FLAG;
  process.env.MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV = "SAFE_RUNTIME_FLAG";
  process.env.OPENAI_API_KEY = "host-secret-value";
  process.env.SAFE_RUNTIME_FLAG = "safe-value";
  setManagedProviderCredential({
    connectionId: "glm-docker-test",
    workspaceId: "default",
    apiKey: "connection-secret-value",
  });
  const expectedWorkers: Array<{ workerId: string; token: string }> = [];
  const releasedWorkers: Array<{ workerId: string; reason: string }> = [];
  const workerHub = {
    expectWorker(input: { workerId: string; token: string }) {
      expectedWorkers.push(input);
    },
    async waitForWorker(workerId: string) {
      return {
        worker_id: workerId,
        status: "connected",
        version: "0.1.0",
        capabilities: [],
        supported_harnesses: ["codex"],
        active_job_id: null,
        expected_at: null,
        registered_at: "2026-07-10T00:00:01.000Z",
        last_heartbeat_at: "2026-07-10T00:00:01.000Z",
        disconnected_at: null,
        released_at: null,
        metadata: {},
      };
    },
    releaseWorker(workerId: string, reason: string) {
      releasedWorkers.push({ workerId, reason });
    },
  } as unknown as RuntimeWorkerHub;
  const commands: Array<{ command: string; args: string[]; timeoutMs: number }> = [];
  let managedEnvFile = "";
  let managedEnvFileContents = "";
  const commandRunner = async (
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<DockerCommandResult> => {
    commands.push({ command, args, timeoutMs });
    if (args[0] === "run" && args.includes("--env-file")) {
      managedEnvFile = args[args.indexOf("--env-file") + 1] || "";
      managedEnvFileContents = fs.readFileSync(managedEnvFile, "utf8");
    }
    return {
      exitCode: 0,
      stdout: args[0] === "run" ? "container-runtime-001" : "",
      stderr: "",
    };
  };
  const job = buildRuntimeWorkerJob(
    buildEnvelope({
      agent_runtime: "glm",
      provider_connection: {
        connection_id: "glm-docker-test",
        agent_runtime: "glm",
        provider: "anthropic-compatible",
        protocol: "anthropic-messages",
        base_url: "https://glm.example.test/anthropic",
        model: "glm-5.2",
        credential_source: "managed",
        credential_env: "GLM_API_KEY",
      },
    }),
    { createdAt: "2026-07-10T00:00:00.000Z" },
  );
  job.provision.env = {
    PUBLIC_FLAG: "enabled",
    API_KEY: "must-not-be-forwarded",
  };
  job.provision.workspace.project_local_repo = sourceWorkspace;
  job.provision.resource_limits = { cpus: 1.5, memory_mb: 768, pids: 128 };
  const provisioner = new DockerWorkerProvisioner(workerHub, {
    commandRunner,
    dockerBin: "docker-test",
    image: "my-mate-runtime-worker:test",
    registerTimeoutMs: 1000,
  });

  const result = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({
      requestId: "provision-test-001",
      job,
      managerBaseUrl: "http://127.0.0.1:4010",
      requestedAt: "2026-07-10T00:00:00.000Z",
    }),
  );

  assert.equal(result.status, "ready");
  assert.equal(commands.length, 2);
  const dockerRun = commands[0];
  assert.ok(dockerRun);
  assert.equal(dockerRun.command, "docker-test");
  assert.equal(dockerRun.args[0], "run");
  assert.ok(dockerRun.args.includes("my-mate-runtime-worker:test"));
  assert.ok(dockerRun.args.includes("PUBLIC_FLAG=enabled"));
  assert.ok(!dockerRun.args.some((arg) => arg.includes("must-not-be-forwarded")));
  assert.ok(dockerRun.args.includes("SAFE_RUNTIME_FLAG"));
  assert.ok(dockerRun.args.includes("--env-file"));
  assert.equal(managedEnvFileContents, "GLM_API_KEY=connection-secret-value\n");
  assert.ok(!dockerRun.args.some((arg) => arg.includes("host-secret-value")));
  assert.ok(!dockerRun.args.some((arg) => arg.includes("connection-secret-value")));
  assert.equal(fs.existsSync(managedEnvFile), false);
  assert.ok(dockerRun.args.some((arg) => arg.includes("host.docker.internal")));
  const mount = dockerRun.args[dockerRun.args.indexOf("--mount") + 1] || "";
  assert.ok(mount.includes("target=/workspace"));
  const mountValues = dockerRun.args
    .map((arg, index) => arg === "--mount" ? dockerRun.args[index + 1] || "" : null)
    .filter((value): value is string => !!value);
  const spoolMount = mountValues.find((value) => value.includes("target=/var/lib/my-mate/runtime-worker-spool"));
  assert.ok(spoolMount);
  const spoolPath = spoolMount?.match(/source=([^,]+),target=\/var\/lib\/my-mate\/runtime-worker-spool/u)?.[1] || "";
  assert.ok(spoolPath);
  assert.equal(fs.existsSync(spoolPath), true);
  assert.ok(dockerRun.args.includes("MY_MATE_WORKER_SPOOL_DIR=/var/lib/my-mate/runtime-worker-spool"));
  assert.ok(!mount.includes(`source=${sourceWorkspace},`));
  const sandboxPath = mount.match(/source=([^,]+),target=\/workspace/u)?.[1] || "";
  assert.equal(fs.readFileSync(path.join(sandboxPath, "README.md"), "utf8"), "sandbox source\n");
  assert.equal(fs.existsSync(path.join(sandboxPath, ".env")), false);
  assert.ok(dockerRun.args.includes("--init"));
  assert.ok(dockerRun.args.includes("--read-only"));
  assert.ok(dockerRun.args.includes("--tmpfs"));
  assert.ok(dockerRun.args.some((arg) => arg.startsWith("/tmp:rw,noexec,nosuid,size=")));
  assert.ok(dockerRun.args.includes("--network"));
  assert.equal(dockerRun.args[dockerRun.args.indexOf("--network") + 1], "bridge");
  assert.ok(dockerRun.args.some((arg) => arg === "my-mate.network-policy=unrestricted"));
  assert.equal(dockerRun.args.some((arg) => arg.startsWith("my-mate.egress-allowlist=")), false);
  assert.ok(dockerRun.args.some((arg) => arg === "MY_MATE_RUNTIME_WORKER_EGRESS_MODE=unrestricted"));
  assert.ok(dockerRun.args.some((arg) => arg === "MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST="));
  assert.ok(dockerRun.args.some((arg) => arg === "MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=1"));
  assert.equal(dockerRun.args[dockerRun.args.indexOf("MY_MATE_RUNTIME_WORKER_MANAGER_PORT=4010")], "MY_MATE_RUNTIME_WORKER_MANAGER_PORT=4010");
  assert.ok(dockerRun.args.some((arg) => arg.startsWith("my-mate.manager-id=manager-")));
  assert.deepEqual(
    dockerRun.args.slice(dockerRun.args.indexOf("--cap-drop"), dockerRun.args.indexOf("--cap-drop") + 2),
    ["--cap-drop", "ALL"],
  );
  assert.deepEqual(
    dockerRun.args.slice(dockerRun.args.indexOf("--security-opt"), dockerRun.args.indexOf("--security-opt") + 2),
    ["--security-opt", "no-new-privileges:true"],
  );
  assert.ok(dockerRun.args.includes("--cpus"));
  assert.ok(dockerRun.args.includes("--memory"));
  assert.ok(dockerRun.args.includes("--pids-limit"));
  assert.equal(dockerRun.args[dockerRun.args.indexOf("--cpus") + 1], "1.5");
  assert.equal(dockerRun.args[dockerRun.args.indexOf("--memory") + 1], "768m");
  assert.equal(dockerRun.args[dockerRun.args.indexOf("--pids-limit") + 1], "128");
  assert.equal(commands[1]?.args[0], "exec");
  assert.equal(expectedWorkers.length, 1);
  assert.ok(expectedWorkers[0]?.token);
  if (result.status === "ready") {
    const persisted = getWorkerLeaseRecord(result.lease.run_id, result.lease.lease_id);
    assert.equal(persisted?.metadata.health_status, "healthy");
    assert.equal(persisted?.metadata.capacity_state, "allocated");
    assert.deepEqual(persisted?.metadata.execution_contract, {
      network: {
        effective: "public_unrestricted",
        dockerNetwork: "bridge",
        enforcement: "docker_network_unrestricted",
        egressAllowlist: [],
      },
      filesystem: {
        rootReadOnly: true,
        workspaceAccess: "scoped_write",
        temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
        cacheWritable: true,
        nativeSandbox: "landlock",
      },
      capabilities: { dropAll: true, noNewPrivileges: true },
      resources: { memory: "768m", cpus: "1.5", pids: "128" },
    });
  }

  if (result.status === "ready") {
    fs.writeFileSync(path.join(sandboxPath, "README.md"), "worker edit\n", "utf8");
    await provisioner.releaseWorker(result.lease, "test_complete");
  }
  assert.deepEqual(commands[2]?.args.slice(0, 2), ["rm", "-f"]);
  assert.deepEqual(releasedWorkers, [
    { workerId: result.status === "ready" ? result.lease.worker_id : "", reason: "test_complete" },
  ]);
  if (result.status === "ready") {
    const persisted = getWorkerLeaseRecord(result.lease.run_id, result.lease.lease_id);
    assert.equal(persisted?.metadata.workspace_change_set_id, undefined);
    const changeSet = finalizeRunWorkspace({
      runId: result.lease.run_id,
      nodeRunId: result.lease.node_run_id,
      jobId: result.lease.job_id || "test-job",
    });
    assert.equal(changeSet?.status, "pending");
    assert.equal(fs.readFileSync(path.join(sourceWorkspace, "README.md"), "utf8"), "sandbox source\n");
  }
  if (previousPassthrough === undefined) {
    delete process.env.MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV;
  } else {
    process.env.MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV = previousPassthrough;
  }
    if (previousOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
  } else {
      process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
    if (previousSafeRuntimeFlag === undefined) delete process.env.SAFE_RUNTIME_FLAG;
    else process.env.SAFE_RUNTIME_FLAG = previousSafeRuntimeFlag;
  fs.rmSync(sourceWorkspace, { recursive: true, force: true });
});

test("DockerWorkerProvisioner starts a verified firewall keeper before a pinned-network worker and cleans both", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  let firewallCheckCalls = 0;
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "run") {
        return { exitCode: 0, stdout: args.some((arg) => arg.includes("runtime-worker-egress-enforcer")) ? "keeper-001" : "worker-001", stderr: "" };
      }
      if (args[0] === "exec" && args.some((arg) => arg.includes("runtime-worker-egress-enforcer-check"))) {
        firewallCheckCalls += 1;
        return firewallCheckCalls === 1 ? { exitCode: 1, stdout: "", stderr: "rules not ready" } : { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    egressMode: "firewall_allowlist",
    egressAllowlist: ["api.example.test:443"],
    firewallKeeperImage: "trusted-firewall-keeper:test",
    resolveFirewallHost: async (host) => host === "manager.example.test"
      ? [{ address: "192.0.2.10", family: 4 }]
      : [{ address: "2001:db8::10", family: 6 }],
  });
  const job = buildDockerTestJob("job-firewall-keeper");
  job.provision.image = "untrusted-job-image:test";
  const result = await provisioner.provisionWorker(buildWorkerProvisionRequest({
    requestId: "firewall-keeper",
    job,
    managerBaseUrl: "http://manager.example.test:4010",
  }));

  assert.equal(result.status, "ready");
  const keeperRun = commands.find((args) => args[0] === "run" && args.some((arg) => arg.includes("runtime-worker-egress-enforcer")));
  const workerRun = commands.find((args) => args[0] === "run" && !args.some((arg) => arg.includes("runtime-worker-egress-enforcer")));
  assert.ok(keeperRun);
  assert.ok(workerRun);
  assert.ok(keeperRun.includes("trusted-firewall-keeper:test"));
  assert.equal(keeperRun.includes("untrusted-job-image:test"), false);
  assert.ok(workerRun.includes("untrusted-job-image:test"));
  assert.ok(commands.indexOf(keeperRun) < commands.indexOf(workerRun));
  assert.deepEqual(keeperRun.slice(keeperRun.indexOf("--cap-drop"), keeperRun.indexOf("--cap-drop") + 4), ["--cap-drop", "ALL", "--cap-add", "NET_ADMIN"]);
  assert.ok(commands.some((args) => args[0] === "exec" && args.some((arg) => arg.includes("runtime-worker-egress-enforcer-check"))));
  assert.equal(firewallCheckCalls, 2);
  assert.equal(workerRun[workerRun.indexOf("--network") + 1], `container:${keeperRun[keeperRun.indexOf("--name") + 1]}`);
  assert.equal(workerRun.includes("--add-host"), false);
  const hostsMount = workerRun.find((arg) => arg.includes("target=/etc/hosts"));
  assert.match(hostsMount || "", /readonly/);
  if (result.status !== "ready") return;
  const hostsPath = result.lease.metadata.firewall_hosts_file;
  assert.equal((result.lease.metadata.execution_contract as { network: { effective: string; enforcement: string } }).network.effective, "firewall_allowlist");
  assert.equal((result.lease.metadata.execution_contract as { network: { enforcement: string } }).network.enforcement, "network_namespace_firewall");
  assert.equal(typeof hostsPath, "string");
  assert.equal(fs.existsSync(hostsPath as string), true);
  await provisioner.releaseWorker(result.lease, "firewall_complete");
  assert.equal(fs.existsSync(hostsPath as string), false);
  assert.ok(commands.some((args) => args[0] === "rm" && args.includes(keeperRun[keeperRun.indexOf("--name") + 1] || "")));
});

test("DockerWorkerProvisioner keeps a firewall lease pending when keeper removal fails", async () => {
  resetTestRoot();
  let failKeeperRemoval = true;
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      if (args[0] === "run") return { exitCode: 0, stdout: args.some((arg) => arg.includes("runtime-worker-egress-enforcer")) ? "keeper-id" : "worker-id", stderr: "" };
      if (args[0] === "rm" && failKeeperRemoval && args[2]?.includes("egress")) return { exitCode: 1, stdout: "", stderr: "keeper removal failed" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    egressMode: "firewall_allowlist",
    egressAllowlist: ["api.example.test:443"],
    resolveFirewallHost: async () => [{ address: "192.0.2.10", family: 4 }],
  });
  const provisioned = await provisioner.provisionWorker(buildWorkerProvisionRequest({
    requestId: "firewall-cleanup",
    job: buildDockerTestJob("job-firewall-cleanup"),
    managerBaseUrl: "http://manager.example.test:4010",
  }));
  assert.equal(provisioned.status, "ready");
  if (provisioned.status !== "ready") return;
  assert.equal((await provisioner.releaseWorker(provisioned.lease, "test_cleanup")).status, "failed");
  assert.equal(getWorkerLeaseRecord(provisioned.lease.run_id, provisioned.lease.lease_id)?.status, "cleanup_failed");
  failKeeperRemoval = false;
  assert.equal((await provisioner.releaseWorker(provisioned.lease, "test_cleanup_retry")).status, "succeeded");
});

test("DockerWorkerProvisioner reconciliation removes both resources when a firewall keeper is discovered first", async () => {
  resetTestRoot();
  saveWorkerLeaseRecord({
    lease_id: "lease:firewall-reconcile",
    worker_id: "worker:firewall-reconcile",
    job_id: "job:firewall-reconcile",
    target_kind: "docker-worker",
    run_id: "run:firewall-reconcile",
    node_run_id: "node:firewall-reconcile",
    container_id: "worker-resource-id",
    execution_ref: null,
    acquired_at: "2026-09-18T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "ready",
    last_error: null,
    metadata: {
      container_name: "worker-resource-name",
      firewall_keeper_name: "keeper-resource-name",
      firewall_keeper_id: "keeper-resource-id",
    },
  });
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "ps") return { exitCode: 0, stdout: "keeper-resource-id\nworker-resource-id", stderr: "" };
      if (args[0] === "inspect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { Id: "keeper-resource-id", Name: "/keeper-resource-name", Config: { Labels: { "my-mate.runtime-worker-firewall-keeper": "true", "my-mate.job-id": "job:firewall-reconcile", "my-mate.run-id": "run:firewall-reconcile" } }, State: { Status: "running" } },
            { Id: "worker-resource-id", Name: "/worker-resource-name", Config: { Labels: { "my-mate.runtime-worker": "true", "my-mate.job-id": "job:firewall-reconcile", "my-mate.run-id": "run:firewall-reconcile" } }, State: { Status: "running" } },
          ]),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const result = await provisioner.reconcileWorkers({ reason: "restart_test" });
  assert.equal(result.status, "healthy");
  assert.equal(getWorkerLeaseRecord("run:firewall-reconcile", "lease:firewall-reconcile")?.status, "released");
  assert.ok(commands.some((args) => args[0] === "rm" && args[2] === "worker-resource-name"));
  assert.ok(commands.some((args) => args[0] === "rm" && args[2] === "keeper-resource-name"));
});

function createReadyWorkerHub(releasedWorkers: Array<{ workerId: string; reason: string }> = []) {
  return {
    expectWorker() {},
    async waitForWorker(workerId: string) {
      return {
        worker_id: workerId,
        status: "connected",
        version: "0.1.0",
        capabilities: [],
        supported_harnesses: ["codex"],
        active_job_id: null,
        expected_at: null,
        registered_at: "2026-07-10T00:00:01.000Z",
        last_heartbeat_at: "2026-07-10T00:00:01.000Z",
        disconnected_at: null,
        released_at: null,
        metadata: {},
      };
    },
    releaseWorker(workerId: string, reason: string) {
      releasedWorkers.push({ workerId, reason });
    },
  } as unknown as RuntimeWorkerHub;
}

function buildDockerTestJob(jobId: string) {
  const job = buildRuntimeWorkerJob(
    buildEnvelope({
      run_id: `run-${jobId}`,
      node_run_id: `node-${jobId}`,
      agent_runtime: "codex",
    }),
    { jobId, createdAt: "2026-07-10T00:00:00.000Z" },
  );
  job.provision.workspace.project_local_repo = null;
  return job;
}

function createSuccessfulDockerRunner(commands: string[][]) {
  return async (_command: string, args: string[]): Promise<DockerCommandResult> => {
    commands.push(args);
    return {
      exitCode: 0,
      stdout: args[0] === "run" ? `container-${commands.length}` : "",
      stderr: "",
    };
  };
}

test("DockerWorkerProvisioner queues at capacity and drains work in FIFO order", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: createSuccessfulDockerRunner(commands),
    maxConcurrentWorkers: 1,
    queueLimit: 3,
    queueTimeoutMs: 5000,
  });
  const firstPromise = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "first", job: buildDockerTestJob("job-capacity-first") }),
  );
  const first = await firstPromise;
  assert.equal(first.status, "ready");

  const secondPromise = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "second", job: buildDockerTestJob("job-capacity-second") }),
  );
  const thirdPromise = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "third", job: buildDockerTestJob("job-capacity-third") }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(provisioner.getCapacityStatus(), {
    max_concurrent_workers: 1,
    active_workers: 1,
    queue_depth: 2,
    queue_limit: 3,
    queue_timeout_ms: 5000,
  });
  assert.equal(commands.filter((args) => args[0] === "run").length, 1);

  if (first.status === "ready") await provisioner.releaseWorker(first.lease, "first_complete");
  const second = await secondPromise;
  assert.equal(second.status, "ready");
  assert.equal(commands.filter((args) => args[0] === "run").length, 2);
  assert.equal(provisioner.getCapacityStatus().queue_depth, 1);

  if (second.status === "ready") await provisioner.releaseWorker(second.lease, "second_complete");
  const third = await thirdPromise;
  assert.equal(third.status, "ready");
  assert.equal(commands.filter((args) => args[0] === "run").length, 3);
  if (third.status === "ready") await provisioner.releaseWorker(third.lease, "third_complete");
  assert.equal(provisioner.getCapacityStatus().active_workers, 0);
});

test("DockerWorkerProvisioner cancels queued work without launching Docker", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: createSuccessfulDockerRunner(commands),
    maxConcurrentWorkers: 1,
    queueTimeoutMs: 5000,
  });
  const first = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "first", job: buildDockerTestJob("job-cancel-first") }),
  );
  const queuedJob = buildDockerTestJob("job-cancel-queued");
  const queuedPromise = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "queued", job: queuedJob }),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(provisioner.cancelQueued({
    runId: queuedJob.run_id,
    nodeRunId: queuedJob.node_run_id,
    reason: "operator cancelled queued node",
  }), 1);
  const queued = await queuedPromise;
  assert.equal(queued.status, "failed");
  assert.equal(queued.retryable, false);
  assert.match(queued.reason, /operator cancelled/);
  assert.equal(commands.filter((args) => args[0] === "run").length, 1);
  if (first.status === "ready") await provisioner.releaseWorker(first.lease, "test_complete");
});

test("DockerWorkerProvisioner cancels active provisioning before dispatch can proceed", async () => {
  resetTestRoot();
  let markDockerRunStarted: (() => void) | null = null;
  const dockerRunStarted = new Promise<void>((resolve) => { markDockerRunStarted = resolve; });
  const dockerRunGate = { resolve: () => {} };
  const dockerRunCanFinish = new Promise<void>((resolve) => { dockerRunGate.resolve = resolve; });
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "run") {
        markDockerRunStarted?.();
        await dockerRunCanFinish;
        return { exitCode: 0, stdout: "cancelled-provision-container", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const job = buildDockerTestJob("job-active-provision-cancel");
  const pending = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "active-cancel", job }),
  );
  await dockerRunStarted;
  assert.equal(provisioner.cancelQueued({
    runId: job.run_id,
    nodeRunId: job.node_run_id,
    reason: "operator paused during provisioning",
  }), 1);
  dockerRunGate.resolve();
  const result = await pending;
  if (result.status === "ready") assert.fail("Cancelled provisioning returned a ready lease.");
  assert.equal(result.status, "failed");
  assert.equal(result.retryable, false);
  assert.match(result.reason, /operator paused during provisioning/);
  assert.equal(commands.some((args) => args[0] === "exec"), false);
  assert.equal(provisioner.getCapacityStatus().active_workers, 0);
});

test("DockerWorkerProvisioner defers queued work after its capacity timeout", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: createSuccessfulDockerRunner(commands),
    maxConcurrentWorkers: 1,
    queueTimeoutMs: 1000,
  });
  const first = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "first", job: buildDockerTestJob("job-timeout-first") }),
  );
  const timedOut = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "timeout", job: buildDockerTestJob("job-timeout-queued") }),
  );
  assert.equal(timedOut.status, "deferred");
  assert.equal(timedOut.retryable, true);
  assert.match(timedOut.reason, /capacity wait exceeded 1000 ms/);
  assert.equal(provisioner.getCapacityStatus().queue_depth, 0);
  assert.equal(commands.filter((args) => args[0] === "run").length, 1);
  if (first.status === "ready") await provisioner.releaseWorker(first.lease, "test_complete");
});

test("DockerWorkerProvisioner rejects excess work when the capacity queue is full", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: createSuccessfulDockerRunner(commands),
    maxConcurrentWorkers: 1,
    queueLimit: 1,
    queueTimeoutMs: 5000,
  });
  const first = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "first", job: buildDockerTestJob("job-limit-first") }),
  );
  const queuedJob = buildDockerTestJob("job-limit-queued");
  const queuedPromise = provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "queued", job: queuedJob }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const rejected = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "rejected", job: buildDockerTestJob("job-limit-rejected") }),
  );
  assert.equal(rejected.status, "deferred");
  assert.equal(rejected.retryable, true);
  assert.match(rejected.reason, /queue is full \(1\)/);
  provisioner.cancelQueued({ runId: queuedJob.run_id, reason: "test cleanup" });
  await queuedPromise;
  if (first.status === "ready") await provisioner.releaseWorker(first.lease, "test_complete");
});

test("DockerWorkerProvisioner applies default resource isolation when the job omits limits", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const job = buildDockerTestJob("job-default-limits");
  delete job.provision.resource_limits;
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: createSuccessfulDockerRunner(commands),
    defaultResourceLimits: { cpus: 2, memoryMb: 1536, pids: 320 },
  });
  const result = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "defaults", job }),
  );
  assert.equal(result.status, "ready");
  const dockerRun = commands.find((args) => args[0] === "run");
  assert.ok(dockerRun);
  assert.equal(dockerRun[dockerRun.indexOf("--cpus") + 1], "2");
  assert.equal(dockerRun[dockerRun.indexOf("--memory") + 1], "1536m");
  assert.equal(dockerRun[dockerRun.indexOf("--pids-limit") + 1], "320");
  if (result.status === "ready") await provisioner.releaseWorker(result.lease, "test_complete");
});

test("DockerWorkerProvisioner cleans unhealthy containers and releases capacity", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const releasedWorkers: Array<{ workerId: string; reason: string }> = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(releasedWorkers), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "run") return { exitCode: 0, stdout: "unhealthy-container", stderr: "" };
      if (args[0] === "exec") return { exitCode: 1, stdout: "", stderr: "health failed" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    maxConcurrentWorkers: 1,
  });
  const result = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "unhealthy", job: buildDockerTestJob("job-unhealthy") }),
  );
  assert.equal(result.status, "failed");
  assert.match(result.reason, /health failed/);
  assert.ok(commands.some((args) => args[0] === "rm" && args[1] === "-f"));
  assert.equal(provisioner.getCapacityStatus().active_workers, 0);
  assert.deepEqual(releasedWorkers.map((item) => item.reason), ["provisioning_failed"]);
});

test("DockerWorkerProvisioner cleans up a container name when docker run fails", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const workerHub = {
    expectWorker() {},
    async waitForWorker() {
      throw new Error("worker should not be awaited after docker failure");
    },
    releaseWorker() {},
  } as unknown as RuntimeWorkerHub;
  const provisioner = new DockerWorkerProvisioner(workerHub, {
    commandRunner: async (_command, args) => {
      commands.push(args);
      return args[0] === "run"
        ? { exitCode: 1, stdout: "", stderr: "daemon unavailable" }
        : { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const job = buildRuntimeWorkerJob(
    buildEnvelope({ agent_runtime: "codex" }),
    { createdAt: "2026-07-10T00:00:00.000Z" },
  );

  const result = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({ requestId: "provision-fail", job }),
  );

  assert.equal(result.status, "failed");
  assert.match(result.reason, /daemon unavailable/);
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[1]?.slice(0, 2), ["rm", "-f"]);
});

test("DockerWorkerProvisioner retains capacity on cleanup failure and retries idempotently", async () => {
  resetTestRoot();
  let cleanupSucceeds = false;
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "run") return { exitCode: 0, stdout: "container-cleanup-retry", stderr: "" };
      if (args[0] === "exec") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "rm" && !cleanupSucceeds) {
        return { exitCode: 1, stdout: "", stderr: "daemon cleanup failure" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    maxConcurrentWorkers: 1,
  });
  const provisioned = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({
      requestId: "cleanup-retry",
      job: buildDockerTestJob("job-cleanup-retry"),
    }),
  );
  assert.equal(provisioned.status, "ready");
  if (provisioned.status !== "ready") return;

  const failed = await provisioner.releaseWorker(provisioned.lease, "test_cleanup");
  assert.equal(failed.status, "failed");
  assert.equal(failed.capacity_released, false);
  assert.equal(provisioner.getCapacityStatus().active_workers, 1);
  let persisted = getWorkerLeaseRecord(provisioned.lease.run_id, provisioned.lease.lease_id);
  assert.equal(persisted?.status, "cleanup_failed");
  assert.equal(persisted?.released_at, null);
  assert.match(persisted?.cleanup?.last_error || "", /daemon cleanup failure/);

  cleanupSucceeds = true;
  const retried = await provisioner.releaseWorker(provisioned.lease, "test_cleanup_retry");
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.attempt, 2);
  assert.equal(provisioner.getCapacityStatus().active_workers, 0);
  persisted = getWorkerLeaseRecord(provisioned.lease.run_id, provisioned.lease.lease_id);
  assert.equal(persisted?.status, "released");
  assert.equal(persisted?.cleanup?.status, "succeeded");

  const cleanupCommandsBeforeDuplicate = commands.filter((args) => args[0] === "rm").length;
  const duplicate = await provisioner.releaseWorker(provisioned.lease, "duplicate_cleanup");
  assert.equal(duplicate.status, "succeeded");
  assert.equal(
    commands.filter((args) => args[0] === "rm").length,
    cleanupCommandsBeforeDuplicate,
  );
});

test("DockerWorkerProvisioner confirms auto-remove races before releasing capacity", async () => {
  resetTestRoot();
  let inspectCalls = 0;
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      if (args[0] === "run") return { exitCode: 0, stdout: "container-auto-remove", stderr: "" };
      if (args[0] === "exec") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "rm") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Error response from daemon: removal of container test is already in progress",
        };
      }
      if (args[0] === "inspect") {
        inspectCalls += 1;
        return inspectCalls === 1
          ? { exitCode: 0, stdout: "[]", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "Error: No such container: test" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    maxConcurrentWorkers: 1,
  });
  const provisioned = await provisioner.provisionWorker(
    buildWorkerProvisionRequest({
      requestId: "auto-remove-race",
      job: buildDockerTestJob("job-auto-remove-race"),
    }),
  );
  assert.equal(provisioned.status, "ready");
  if (provisioned.status !== "ready") return;

  const cleanup = await provisioner.releaseWorker(provisioned.lease, "worker.completed");

  assert.equal(cleanup.status, "succeeded");
  assert.equal(cleanup.resource_found, true);
  assert.equal(inspectCalls, 2);
  assert.equal(provisioner.getCapacityStatus().active_workers, 0);
  assert.equal(
    getWorkerLeaseRecord(provisioned.lease.run_id, provisioned.lease.lease_id)?.status,
    "released",
  );
});

test("DockerWorkerProvisioner reconciliation removes labeled orphan containers", async () => {
  resetTestRoot();
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "ps") {
        return { exitCode: 0, stdout: "orphan-container-id", stderr: "" };
      }
      if (args[0] === "inspect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{
            Id: "orphan-container-id",
            Name: "/my-mate-orphan",
            Config: {
              Labels: {
                "my-mate.runtime-worker": "true",
                "my-mate.run-id": "missing-run",
                "my-mate.job-id": "missing-job",
              },
            },
            State: { Status: "running" },
          }]),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  const reconciliation = await provisioner.reconcileWorkers({
    reason: "startup_test",
    reconciledAt: "2026-07-10T00:05:00.000Z",
  });

  assert.equal(reconciliation.status, "healthy");
  assert.deepEqual(reconciliation.orphan_container_ids, ["orphan-container-id"]);
  assert.deepEqual(reconciliation.removed_container_ids, ["orphan-container-id"]);
  assert.deepEqual(reconciliation.retained_container_ids, []);
  assert.ok(commands.some((args) => args[0] === "rm" && args[2] === "orphan-container-id"));
  assert.ok(
    commands
      .find((args) => args[0] === "ps")
      ?.some((arg) => arg.startsWith("label=my-mate.manager-id=manager-")),
  );
  const orphanLease = listWorkerLeaseRecords().find(
    (lease) => lease.lease_id === "orphan:orphan-container-id",
  );
  assert.equal(orphanLease?.status, "released");
  assert.equal(provisioner.getRecoveryStatus().orphan_containers, 1);
});

test("DockerWorkerProvisioner retains a reconnected active Worker during reconciliation", async () => {
  resetTestRoot();
  const job = buildDockerTestJob("job-reconnected-reconcile");
  const leaseId = "lease:reconnected-reconcile";
  saveRuntimeJobRecord({
    ...createRuntimeJobRecord({ job, status: "running" }),
    worker_id: "worker-reconnected-reconcile",
    lease_id: leaseId,
  });
  saveRuntimeWorkerRecord({
    worker_id: "worker-reconnected-reconcile",
    status: "busy",
    version: "0.1.0",
    capabilities: ["workspace"],
    supported_harnesses: ["local"],
    harness_capabilities: {},
    active_job_id: job.job_id,
    expected_at: null,
    registered_at: job.created_at,
    last_heartbeat_at: job.created_at,
    disconnected_at: null,
    released_at: null,
    metadata: { job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id },
  });
  saveWorkerLeaseRecord({
    lease_id: leaseId,
    worker_id: "worker-reconnected-reconcile",
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: "reconnected-container",
    execution_ref: null,
    acquired_at: job.created_at,
    last_heartbeat_at: job.created_at,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: { container_name: "reconnected-container" },
  });
  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      if (args[0] === "ps") return { exitCode: 0, stdout: "reconnected-container", stderr: "" };
      if (args[0] === "inspect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{
            Id: "reconnected-container",
            Name: "/reconnected-container",
            Config: { Labels: {
              "my-mate.runtime-worker": "true",
              "my-mate.run-id": job.run_id,
              "my-mate.job-id": job.job_id,
            } },
            State: { Status: "running" },
          }]),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  const reconciliation = await provisioner.reconcileWorkers({
    reason: "control_plane_recovery",
    reconciledAt: "2026-08-25T00:00:00.000Z",
  });

  assert.equal(reconciliation.status, "healthy");
  assert.deepEqual(reconciliation.removed_container_ids, []);
  assert.deepEqual(reconciliation.retained_container_ids, ["reconnected-container"]);
  assert.equal(commands.some((args) => args[0] === "rm"), false);
  assert.equal(getWorkerLeaseRecord(job.run_id, leaseId)?.status, "active");
});

test("DockerWorkerProvisioner skips unmatched historical placeholder leases", async () => {
  resetTestRoot();
  saveWorkerLeaseRecord({
    lease_id: "lease:historical-placeholder",
    worker_id: "worker:historical-placeholder",
    job_id: "job:historical-placeholder",
    target_kind: "docker-worker",
    run_id: "run:historical-placeholder",
    node_run_id: "node:historical-placeholder",
    container_id: "container:historical-placeholder",
    execution_ref: null,
    acquired_at: "2026-07-12T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "cleanup_failed",
    last_error: "historical placeholder",
    metadata: { legacy_placeholder: true },
  } satisfies WorkerLeaseRecord);

  const commands: string[][] = [];
  const provisioner = new DockerWorkerProvisioner(createReadyWorkerHub(), {
    commandRunner: async (_command, args) => {
      commands.push(args);
      throw new Error("docker unavailable");
    },
  });

  const reconciliation = await provisioner.reconcileWorkers({
    reason: "startup_test",
    reconciledAt: "2026-08-20T00:00:00.000Z",
  });

  assert.equal(reconciliation.cleanup_results.length, 0);
  assert.equal(reconciliation.inventory_error, "docker unavailable");
  assert.equal(getWorkerLeaseRecord("run:historical-placeholder", "lease:historical-placeholder")?.status, "cleanup_failed");
  assert.deepEqual(commands.map((args) => args[0]), ["ps"]);
});

test("WorkerRuntimeDispatcher releases provisioned workers when capability or ACK checks fail", async () => {
  resetTestRoot();
  const released: string[] = [];
  let dispatchCalls = 0;
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    async dispatchJob() {
      dispatchCalls += 1;
      return {
        protocol: "my_mate_runtime_v1",
        message_id: "ack-rejected",
        sent_at: "2026-07-10T00:00:01.000Z",
        kind: "job.ack",
        worker_id: "worker-dispatch-check",
        job_id: "job-dispatch-check",
        status: "rejected",
        reason: "worker rejected test job",
      };
    },
    sendControl() {
      return true;
    },
    getSummary() {
      return {
        connected_workers: 1,
        busy_workers: 0,
        stale_workers: 0,
        expected_workers: 0,
        worker_ids: ["worker-dispatch-check"],
      };
    },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker(request) {
      saveRuntimeWorkerRecord({
        worker_id: "worker-dispatch-check",
        status: "connected",
        version: "0.1.0",
        capabilities: ["workspace"],
        supported_harnesses: ["codex"],
        active_job_id: null,
        expected_at: null,
        registered_at: request.requested_at,
        last_heartbeat_at: request.requested_at,
        disconnected_at: null,
        released_at: null,
        metadata: {},
      });
      return {
        status: "ready",
        lease: {
          lease_id: `lease:${request.job.job_id}`,
          worker_id: "worker-dispatch-check",
          job_id: request.job.job_id,
          target_kind: "docker-worker",
          run_id: request.job.run_id,
          node_run_id: request.job.node_run_id,
          container_id: "container-dispatch-check",
          execution_ref: null,
          acquired_at: request.requested_at,
          expires_at: null,
          metadata: {},
        },
      };
    },
    async releaseWorker(_lease, reason) {
      released.push(reason || "released");
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(
    workerHub,
    provisioner,
    createStubExecutionAdapter(),
  );
  const capabilityJob = buildRuntimeWorkerJob(
    buildEnvelope({ agent_runtime: "codex" }),
  );
  capabilityJob.provision.required_capabilities = ["browser"];

  await assert.rejects(
    dispatcher.dispatchJob(capabilityJob),
    /missing capabilities: browser/,
  );
  assert.deepEqual(released, ["capability_mismatch"]);
  assert.equal(dispatchCalls, 0);

  const ackJob = buildRuntimeWorkerJob(
    buildEnvelope({ agent_runtime: "codex" }),
    { jobId: "job-dispatch-check" },
  );
  const rejected = await dispatcher.dispatchJob(ackJob);
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(released, ["capability_mismatch", "dispatch_rejected"]);

  (workerHub as unknown as { dispatchJob: () => Promise<unknown> }).dispatchJob = async () => ({
    protocol: "my_mate_runtime_v1",
    message_id: "ack-worker-busy",
    sent_at: "2026-07-10T00:00:02.000Z",
    kind: "job.ack",
    worker_id: "worker-dispatch-check",
    job_id: "job-dispatch-deferred",
    status: "worker_busy",
    reason: "worker is busy",
  });
  const deferred = await dispatcher.dispatchJob(buildRuntimeWorkerJob(buildEnvelope({ agent_runtime: "codex" }), { jobId: "job-dispatch-deferred" }));
  assert.equal(deferred.status, "deferred");
  assert.deepEqual(released, ["capability_mismatch", "dispatch_rejected", "dispatch_worker_busy"]);
  assert.equal(dispatchCalls, 1);
});

test("WorkerRuntimeDispatcher commits the lease before a fast terminal worker event", async () => {
  resetTestRoot();
  let terminalHandler: ((event: unknown) => Promise<void>) | null = null;
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    setTerminalEventHandler(handler: (event: unknown) => Promise<void>) {
      terminalHandler = handler;
    },
    async dispatchJob(_workerId: string, job: ReturnType<typeof buildRuntimeWorkerJob>) {
      await terminalHandler?.({
        event_id: `${job.job_id}:completed`,
        idempotency_key: `${job.job_id}:completed`,
        sequence: 1,
        kind: "worker.completed",
        job_id: job.job_id,
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        worker_id: "worker-fast-terminal",
        created_at: "2026-07-10T00:00:02.000Z",
        report: {
          run_id: job.run_id,
          node_run_id: job.node_run_id,
          status: "completed",
          progress: { percent: 100, message: "done" },
          artifacts: [],
          error: null,
          raw_ref: { dispatch_id: `worker:${job.job_id}`, provider_refs: {} },
          created_at: "2026-07-10T00:00:02.000Z",
        },
      });
      return {
        protocol: "my_mate_runtime_v1",
        message_id: `${job.job_id}:ack`,
        sent_at: "2026-07-10T00:00:01.000Z",
        kind: "job.ack",
        worker_id: "worker-fast-terminal",
        job_id: job.job_id,
        status: "accepted",
        reason: null,
      };
    },
  } as unknown as RuntimeWorkerHub;
  const provisioner: NodeProvisioner = {
    kind: "test-provisioner",
    async provisionWorker(request) {
      saveRuntimeWorkerRecord({
        worker_id: "worker-fast-terminal",
        status: "connected",
        version: "0.1.0",
        capabilities: [],
        supported_harnesses: ["codex"],
        harness_capabilities: {},
        active_job_id: null,
        expected_at: null,
        registered_at: request.requested_at,
        last_heartbeat_at: request.requested_at,
        disconnected_at: null,
        released_at: null,
        metadata: {
          run_id: request.job.run_id,
          node_run_id: request.job.node_run_id,
        },
      });
      return {
        status: "ready",
        lease: {
          lease_id: `lease:${request.job.job_id}`,
          worker_id: "worker-fast-terminal",
          job_id: request.job.job_id,
          target_kind: "docker-worker",
          run_id: request.job.run_id,
          node_run_id: request.job.node_run_id,
          container_id: "container-fast-terminal",
          execution_ref: null,
          acquired_at: request.requested_at,
          last_heartbeat_at: request.requested_at,
          expires_at: null,
          released_at: null,
          release_reason: null,
          metadata: {},
        },
      };
    },
  };
  const dispatcher = new WorkerRuntimeDispatcher(
    workerHub,
    provisioner,
    createStubExecutionAdapter(),
  );
  const job = buildRuntimeWorkerJob(buildEnvelope(), {
    jobId: "job-fast-terminal",
    createdAt: "2026-07-10T00:00:00.000Z",
  });
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "dispatching" }));

  const result = await dispatcher.dispatchJob(job);

  assert.equal(result.status, "accepted");
  const lease = getWorkerLeaseRecord(job.run_id, `lease:${job.job_id}`);
  assert.equal(lease?.status, "released");
  assert.equal(lease?.release_reason, "worker.completed");
  assert.equal(getWorkerLeaseRecord(job.run_id, `lease:${job.job_id}`)?.released_at !== null, true);
});

test("Runtime dispatch results do not downgrade a terminal job", () => {
  resetTestRoot();
  const job = buildRuntimeWorkerJob(buildEnvelope(), {
    jobId: "job-terminal-result",
    createdAt: "2026-07-10T00:00:00.000Z",
  });
  const record = createRuntimeJobRecord({ job, status: "completed" });
  const result: RuntimeDispatchResult = {
    status: "accepted",
    dispatch_id: `worker:${job.job_id}`,
    job,
    target_kind: "docker-worker",
    worker_id: "worker-terminal-result",
    lease_id: `lease:${job.job_id}`,
    accepted_at: "2026-07-10T00:00:01.000Z",
    worker_events: [],
    compatibility: {
      adapter_kind: "docker-runtime-worker",
      raw_ref: {
        dispatch_id: `worker:${job.job_id}`,
        provider_refs: {},
      },
    },
  };

  applyRuntimeDispatchResultToJobRecord(record, result);

  assert.equal(record.status, "completed");
  assert.equal(record.worker_id, "worker-terminal-result");
  assert.equal(record.lease_id, `lease:${job.job_id}`);
});

test("WorkerRuntimeDispatcher resumes a persisted native human gate on its active lease", () => {
  resetTestRoot();
  const controls: Array<Record<string, unknown>> = [];
  const workerHub = {
    setEventHandler() {},
    setStaleHandler() {},
    invalidateJobToolBridge() {},
    sendControl(input: Record<string, unknown>) {
      controls.push(input);
      return true;
    },
  } as unknown as RuntimeWorkerHub;
  const dispatcher = new WorkerRuntimeDispatcher(
    workerHub,
    { kind: "test", async provisionWorker() { throw new Error("not used"); } },
    createStubExecutionAdapter(),
  );
  saveWorkerLeaseRecord({
    lease_id: "lease:gate-job",
    worker_id: "worker-gate",
    job_id: "gate-job",
    target_kind: "docker-worker",
    run_id: "run-gate",
    node_run_id: "node-gate",
    container_id: "container-gate",
    execution_ref: null,
    acquired_at: "2026-07-12T00:00:00.000Z",
    last_heartbeat_at: null,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });
  saveRuntimeHumanGate({
    gate_id: "gate-001",
    kind: "human_input",
    status: "suspended",
    transport: "worker_native",
    run_id: "run-gate",
    node_run_id: "node-gate",
    job_id: "gate-job",
    worker_id: "worker-gate",
    summary: "Select channel",
    input_schema: { type: "object" },
    request_payload: null,
    response_payload: null,
    requested_at: "2026-07-12T00:00:00.000Z",
    suspended_at: "2026-07-12T00:00:01.000Z",
    resolved_at: null,
    control_id: null,
    last_error: null,
  });

  const resumed = dispatcher.resumeHumanGate({
    runId: "run-gate",
    nodeRunId: "node-gate",
    gateId: "gate-001",
    decision: "resume",
    payload: { channel: "stable" },
  });
  assert.equal(resumed.delivered, true);
  assert.equal(controls.length, 1);
  assert.deepEqual(controls[0]?.payload, { channel: "stable" });
  assert.equal(controls[0]?.gateId, "gate-001");
  const persisted = getRuntimeHumanGate("run-gate", "gate-001");
  assert.equal(persisted?.status, "resuming");
  assert.equal(persisted?.control_id, resumed.controlId);
});
