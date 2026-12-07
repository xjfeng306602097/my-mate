import type { NodeAction, RunAction } from "./control-actions.js";
import { PUBLIC_BASE_URL, RUNTIME_WORKER_ACK_TIMEOUT_MS } from "./config.js";
import type { ExecutionAdapter } from "./execution-adapter.js";
import {
  ExecutionAdapterRuntimeDispatcher,
  type RuntimeDispatchResult,
  type RuntimeDispatcher,
} from "./runtime-dispatcher.js";
import type {
  NormalizedExecutionReport,
} from "./types.js";
import type { WorkerEvidence } from "./runtime-protocol.js";
import type { NodeProvisioner, WorkerCleanupResult } from "./node-provisioner.js";
import { buildWorkerProvisionRequest } from "./node-provisioner.js";
import type { RuntimeWorkerHub } from "./runtime-worker-hub.js";
import {
  isTerminalWorkerEventKind,
  type RuntimeWorkerJob,
  type WorkerEvent,
} from "./runtime-protocol.js";
import {
  findLatestRuntimeJobRecordForNode,
  getRuntimeJobRecord,
  listRuntimeJobRecords,
  saveRuntimeJobRecord,
  type RuntimeJobStatus,
} from "./runtime/runtime-job-store.js";
import {
  getRuntimeWorkerRecord,
  type RuntimeWorkerRecord,
} from "./runtime/runtime-worker-store.js";
import {
  findActiveWorkerLeaseForJob,
  findActiveWorkerLeaseForWorker,
  getWorkerLeaseRecord,
  listWorkerLeaseRecords,
  saveWorkerLeaseRecord,
  type WorkerLeaseRecord,
} from "./runtime/worker-lease-store.js";
import { nowIso } from "./utils.js";
import { appendRunEvent } from "./event-store.js";
import {
  getRuntimeHumanGate,
  saveRuntimeHumanGate,
} from "./runtime/human-gate-store.js";
import { InProcessRuntimeWorkerClient } from "./in-process-runtime-worker-client.js";

const conversationEventStatuses: Partial<Record<WorkerEvent["kind"], RuntimeJobStatus>> = {
  "worker.accepted": "accepted",
  "worker.progress": "running",
  "worker.waiting_human": "waiting_human",
  "worker.completed": "completed",
  "worker.failed": "failed",
  "worker.cancelled": "cancelled",
  "worker.provisioning_failed": "failed",
};

function workerSupportsCapability(
  worker: RuntimeWorkerRecord | null,
  runtime: string,
  capability: string,
): boolean {
  if (!worker) return false;
  if (capability === "human-gate.native") {
    return worker.harness_capabilities?.[runtime]?.native_human_gate === true;
  }
  if (capability.startsWith("control.")) {
    const control = capability.slice("control.".length);
    return worker.harness_capabilities?.[runtime]?.controls?.includes(
      control as "pause" | "resume" | "cancel",
    ) === true;
  }
  return worker.capabilities.includes(capability);
}

function finiteToolBudget(job: RuntimeWorkerJob): boolean {
  const inputPayload = (job.envelope as { input_payload?: unknown }).input_payload;
  return Boolean(inputPayload && typeof inputPayload === "object" && !Array.isArray(inputPayload) &&
    typeof (inputPayload as Record<string, unknown>).max_tool_rounds === "number" &&
    Number.isFinite((inputPayload as Record<string, unknown>).max_tool_rounds));
}

/**
 * A finite budget is a hard contract. Opaque native protocols cannot enforce
 * it before a tool starts, so they must never acquire a Worker lease.
 */
function supportsBoundedWorkerBudget(job: RuntimeWorkerJob): boolean {
  if (!finiteToolBudget(job)) return true;
  if (job.harness.agent_runtime === "local") return true;
  if (job.harness.agent_runtime === "deepseek-harness") return !job.harness.allowed_tools.length && !job.harness.allowed_skills.length && !job.tool_bridge;
  if (job.harness.agent_runtime === "claude-sdk") {
    return (job.provision.env.MY_MATE_CLAUDE_HARNESS || "agent-sdk") !== "command";
  }
  if (job.harness.agent_runtime === "glm") {
    return (job.provision.env.MY_MATE_GLM_HARNESS || "agent-sdk") !== "command";
  }
  return false;
}

function boundedWorkerBudgetUnsupported(job: RuntimeWorkerJob, details: Record<string, unknown> = {}): Error {
  return Object.assign(
    new Error(
      `Runtime Worker harness ${job.harness.agent_runtime} cannot enforce the finite tool-round budget before tool execution. ` +
      "Use the Direct conversation execution path or select a Worker harness with pre-tool budget admission.",
    ),
    {
      code: "runtime_worker_tool_budget_capability_unavailable",
      agent_runtime: job.harness.agent_runtime,
      ...details,
    },
  );
}

export class WorkerRuntimeDispatcher implements RuntimeDispatcher {
  readonly kind = "docker-runtime-worker";

  private workerEventHandler: (event: WorkerEvent) => Promise<void> = async () => {};
  private readonly workerEventListeners = new Set<(event: WorkerEvent) => Promise<void> | void>();
  private readonly localWorkerClient = new InProcessRuntimeWorkerClient();
  private readonly cancellationReasons = new Map<string, string>();
  private readonly cancellationCleanups = new Set<string>();

  constructor(
    private readonly workerHub: RuntimeWorkerHub,
    private readonly nodeProvisioner: NodeProvisioner,
    executionAdapter: ExecutionAdapter,
  ) {
    this.compatibilityAdapterBridge = new ExecutionAdapterRuntimeDispatcher(executionAdapter);
    this.workerHub.setEventHandler(async (event) => {
      await this.handleWorkerEvent(event);
    });
    const terminalEventHandler = async (event: WorkerEvent) => {
      if (isTerminalWorkerEventKind(event.kind)) {
        await this.releaseTerminalWorker(event);
      }
    };
    const setTerminalEventHandler = (this.workerHub as unknown as {
      setTerminalEventHandler?: (handler: (event: WorkerEvent) => Promise<void>) => void;
    }).setTerminalEventHandler;
    setTerminalEventHandler?.call(this.workerHub, terminalEventHandler);
    this.workerHub.setStaleHandler(async (worker) => {
      const lease = findActiveWorkerLeaseForWorker(worker.worker_id);
      if (!lease) {
        return;
      }
      lease.status = "failed";
      lease.last_error = "Runtime worker heartbeat timed out.";
      saveWorkerLeaseRecord(lease);
      appendRunEvent({
        run_id: lease.run_id,
        node_run_id: lease.node_run_id,
        type: "lease.failed",
        actor_type: "system",
        actor_id: "runtime-provisioner",
        payload: {
          lease_id: lease.lease_id,
          worker_id: lease.worker_id,
          job_id: lease.job_id,
          reason: lease.last_error,
        },
        created_at: nowIso(),
        idempotency_key: `lease.failed:${lease.lease_id}:heartbeat_timeout`,
      });
      await this.cleanupLeaseWithAudit(lease, "heartbeat_timeout");
    });
  }

  private readonly compatibilityAdapterBridge: ExecutionAdapterRuntimeDispatcher;

  bindWorkerEventHandler(handler: (event: WorkerEvent) => Promise<void>): void {
    this.workerEventHandler = handler;
  }

  addWorkerEventListener(listener: (event: WorkerEvent) => Promise<void> | void): () => void {
    this.workerEventListeners.add(listener);
    return () => this.workerEventListeners.delete(listener);
  }

  addWorkerEvidenceListener(listener: (evidence: WorkerEvidence) => Promise<void> | void): () => void {
    return this.workerHub.addEvidenceListener(listener);
  }

  registerJobToolBridge(...args: Parameters<RuntimeWorkerHub["registerJobToolBridge"]>): () => void {
    return this.workerHub.registerJobToolBridge(...args);
  }

  enqueueRun(_runId: string): void {
    // RuntimeEngine owns the ready frontier and calls dispatchJob directly.
  }

  notifyRunAction(runId: string, action: RunAction): void {
    if (action === "cancel" || action === "pause") {
      this.nodeProvisioner.cancelQueued?.({
        runId,
        reason: action === "pause"
          ? "Run paused while waiting for Runtime Worker capacity."
          : "Run cancelled while waiting for Runtime Worker capacity.",
      });
    }
    if (action === "pause" || action === "resume" || action === "cancel") {
      for (const job of listRuntimeJobRecords(runId)) {
        if (!["dispatching", "accepted", "running", "waiting_human"].includes(job.status)) {
          continue;
        }
        const lease = findActiveWorkerLeaseForJob(job.job_id);
        if (lease) {
          // The active harness has no native suspension primitive.  A Pause is
          // therefore a labelled, recoverable interruption: abort this job,
          // retain the Run's paused state, and let RuntimeEngine requeue its
          // node once the worker reports the interruption.
          if (action === "resume") continue;
          this.workerHub.sendControl({
            workerId: lease.worker_id,
            jobId: job.job_id,
            action: action === "pause" ? "cancel" : action,
            reason: action === "pause" ? "run_pause" : `run_${action}`,
          });
        }
      }
      return;
    }
    this.compatibilityAdapterBridge.notifyRunAction(runId, action);
  }

  notifyNodeAction(runId: string, nodeRunId: string, action: NodeAction): void {
    this.nodeProvisioner.cancelQueued?.({
      runId,
      nodeRunId,
      reason: `Node ${action} requested while waiting for Runtime Worker capacity.`,
    });
    const job = findLatestRuntimeJobRecordForNode(runId, nodeRunId);
    const lease = job ? findActiveWorkerLeaseForJob(job.job_id) : null;
    if (job && lease) {
      this.workerHub.sendControl({
        workerId: lease.worker_id,
        jobId: job.job_id,
        action: action === "retry" || action === "skip" ? "cancel" : action,
        reason: `node_${action}`,
      });
      return;
    }
    this.compatibilityAdapterBridge.notifyNodeAction(runId, nodeRunId, action);
  }

  resumeHumanGate(input: {
    runId: string;
    nodeRunId: string;
    gateId: string;
    decision: "resume" | "reject";
    payload: Record<string, unknown>;
  }): { delivered: boolean; controlId: string | null } {
    const gate = getRuntimeHumanGate(input.runId, input.gateId);
    if (!gate || gate.node_run_id !== input.nodeRunId || gate.transport !== "worker_native") {
      return { delivered: false, controlId: null };
    }
    const lease = findActiveWorkerLeaseForJob(gate.job_id);
    if (!lease) {
      gate.last_error = "Active Runtime Worker lease was not found.";
      saveRuntimeHumanGate(gate);
      return { delivered: false, controlId: null };
    }
    const controlId = `control:${gate.job_id}:${Date.now().toString(36)}`;
    const delivered = this.workerHub.sendControl({
      workerId: lease.worker_id,
      jobId: gate.job_id,
      controlId,
      action: input.decision === "resume" ? "resume" : "cancel",
      gateId: gate.gate_id,
      payload: input.payload,
      reason: input.decision === "resume" ? "human_gate_resolved" : "human_gate_rejected",
    });
    gate.status = delivered
      ? input.decision === "resume" ? "resuming" : "rejected"
      : gate.status;
    gate.response_payload = input.payload;
    gate.control_id = delivered ? controlId : null;
    gate.resolved_at = input.decision === "reject" && delivered ? nowIso() : null;
    gate.last_error = delivered ? null : "Runtime Worker control channel is unavailable.";
    saveRuntimeHumanGate(gate);
    appendRunEvent({
      run_id: gate.run_id,
      node_run_id: gate.node_run_id,
      type: delivered ? "human_gate.control_sent" : "human_gate.control_failed",
      actor_type: "system",
      actor_id: "runtime-dispatcher",
      payload: {
        gate_id: gate.gate_id,
        job_id: gate.job_id,
        control_id: delivered ? controlId : null,
        decision: input.decision,
        transport: gate.transport,
      },
      created_at: nowIso(),
      idempotency_key: delivered ? `human_gate.control:${controlId}` : undefined,
    });
    return { delivered, controlId: delivered ? controlId : null };
  }

  async dispatchJob(job: RuntimeWorkerJob): Promise<RuntimeDispatchResult> {
    // Codex app-server and opaque command harnesses expose tool starts only
    // after provider execution begins. The generic execution-adapter bridge
    // is not a Direct provider loop; treating its accepted result as a Direct
    // fallback strands the Runtime job without Worker terminal events. Reject
    // before a lease is acquired. The interactive Direct loop is selected at
    // the conversation execution boundary, not inferred here.
    if (!supportsBoundedWorkerBudget(job)) {
      throw boundedWorkerBudgetUnsupported(job, { phase: "pre_dispatch" });
    }
    if (job.provision.target_kind === "local") {
      if (job.harness.agent_runtime !== "local") {
        throw new Error(`Local execution is unavailable for runtime ${job.harness.agent_runtime}.`);
      }
      const result = await this.localWorkerClient.runJob(job);
      return {
        status: "accepted",
        dispatch_id: `runtime-worker:${job.job_id}`,
        job,
        target_kind: "local",
        worker_id: result.worker_id,
        lease_id: null,
        accepted_at: result.events[0]?.created_at || null,
        worker_events: result.events,
        compatibility: {
          adapter_kind: "in-process-runtime-worker",
          raw_ref: {
            dispatch_id: `runtime-worker:${job.job_id}`,
            provider_refs: {
              task_id: `local-task:${job.node_run_id}`,
              session_id: `local-session:${job.node_run_id}`,
            },
          },
        },
      };
    }

    const provision = await this.nodeProvisioner.provisionWorker(
      buildWorkerProvisionRequest({
        requestId: `provision:${job.job_id}`,
        job,
        managerBaseUrl: PUBLIC_BASE_URL,
        managerWorkerWsUrl: PUBLIC_BASE_URL,
      }),
    );
    if (provision.status !== "ready") {
      throw new Error(provision.reason);
    }

    const lease = provision.lease as WorkerLeaseRecord;
    appendRunEvent({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      type: "lease.acquired",
      actor_type: "system",
      actor_id: "runtime-provisioner",
      payload: {
        lease_id: lease.lease_id,
        worker_id: lease.worker_id,
        job_id: job.job_id,
        container_id: lease.container_id,
      },
      created_at: lease.acquired_at,
      idempotency_key: `lease.acquired:${lease.lease_id}`,
    });
    const pendingCancellation = this.cancellationReasons.get(job.job_id);
    if (pendingCancellation) {
      await this.cleanupLeaseWithAudit(lease, pendingCancellation);
      this.cancellationReasons.delete(job.job_id);
      throw Object.assign(new Error("Runtime Worker job was cancelled before dispatch."), { code: "runtime_worker_job_cancelled" });
    }
    const worker = getRuntimeWorkerRecord(lease.worker_id);
    if (finiteToolBudget(job) && worker?.harness_capabilities?.[job.harness.agent_runtime]?.tool_budget_admission !== "pre_tool") {
      await this.cleanupLeaseWithAudit(lease, "budget_capability_mismatch");
      appendRunEvent({
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        type: "lease.failed",
        actor_type: "system",
        actor_id: "runtime-provisioner",
        payload: {
          lease_id: lease.lease_id,
          worker_id: lease.worker_id,
          job_id: job.job_id,
          reason: "budget_capability_mismatch",
          required: "pre_tool",
          advertised: worker?.harness_capabilities?.[job.harness.agent_runtime]?.tool_budget_admission || null,
        },
        created_at: nowIso(),
        idempotency_key: `lease.failed:${lease.lease_id}:budget_capability_mismatch`,
      });
      throw boundedWorkerBudgetUnsupported(job, {
        phase: "post_provision",
        worker_id: lease.worker_id,
        advertised: worker?.harness_capabilities?.[job.harness.agent_runtime]?.tool_budget_admission || null,
      });
    }
    const missingCapabilities = job.provision.required_capabilities.filter(
      (capability) => !workerSupportsCapability(worker, job.harness.agent_runtime, capability),
    );
    if (missingCapabilities.length > 0) {
      await this.cleanupLeaseWithAudit(lease, "capability_mismatch");
      appendRunEvent({
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        type: "lease.failed",
        actor_type: "system",
        actor_id: "runtime-provisioner",
        payload: {
          lease_id: lease.lease_id,
          worker_id: lease.worker_id,
          job_id: job.job_id,
          reason: "capability_mismatch",
          missing_capabilities: missingCapabilities,
        },
        created_at: nowIso(),
        idempotency_key: `lease.failed:${lease.lease_id}:capability_mismatch`,
      });
      throw new Error(
        `Runtime worker ${lease.worker_id} is missing capabilities: ${missingCapabilities.join(", ")}.`,
      );
    }

    // Commit the lease identity before sending the dispatch. A fast Worker
    // can acknowledge and emit its terminal event in the same turn; if the
    // lease remains `ready` until the ACK promise resumes, terminal cleanup
    // can race with this method and leave a released lease looking active.
    // Marking it active up front gives the terminal hook an authoritative
    // identity to clean up, while the post-ACK write below only refreshes the
    // heartbeat when the lease has not already reached a terminal state.
    const dispatchLease = (getWorkerLeaseRecord(job.run_id, lease.lease_id) || {
      ...lease,
      job_id: job.job_id,
      status: "ready",
      last_heartbeat_at: lease.last_heartbeat_at || null,
      released_at: lease.released_at || null,
      release_reason: lease.release_reason || null,
      last_error: null,
    }) as WorkerLeaseRecord;
    dispatchLease.job_id = job.job_id;
    dispatchLease.status = "active";
    dispatchLease.released_at = null;
    dispatchLease.release_reason = null;
    dispatchLease.last_error = null;
    saveWorkerLeaseRecord(dispatchLease);
    appendRunEvent({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      type: "lease.activated",
      actor_type: "system",
      actor_id: "runtime-dispatcher",
      payload: {
        lease_id: dispatchLease.lease_id,
        worker_id: dispatchLease.worker_id,
        job_id: job.job_id,
      },
      created_at: nowIso(),
      idempotency_key: `lease.activated:${dispatchLease.lease_id}`,
    });
    const runtimeJobRecord = getRuntimeJobRecord(job.run_id, job.job_id);
    if (runtimeJobRecord) {
      runtimeJobRecord.worker_id = dispatchLease.worker_id;
      runtimeJobRecord.lease_id = dispatchLease.lease_id;
      runtimeJobRecord.target_kind = dispatchLease.target_kind;
      saveRuntimeJobRecord(runtimeJobRecord);
    }
    let ack;
    try {
      ack = await this.workerHub.dispatchJob(
        lease.worker_id,
        job,
        RUNTIME_WORKER_ACK_TIMEOUT_MS,
      );
    } catch (error) {
      await this.cleanupLeaseWithAudit(lease, "dispatch_failed");
      appendRunEvent({
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        type: "lease.failed",
        actor_type: "system",
        actor_id: "runtime-provisioner",
        payload: {
          lease_id: lease.lease_id,
          worker_id: lease.worker_id,
          job_id: job.job_id,
          reason: error instanceof Error ? error.message : "dispatch_failed",
        },
        created_at: nowIso(),
        idempotency_key: `lease.failed:${lease.lease_id}:dispatch_failed`,
      });
      throw error;
    }
    if (ack.status !== "accepted" && ack.status !== "duplicate") {
      await this.cleanupLeaseWithAudit(lease, `dispatch_${ack.status}`);
      return {
        status: ack.status === "rejected" || ack.status === "unsupported_runtime" || ack.status === "invalid_job"
          ? "rejected"
          : "deferred",
        dispatch_id: `worker:${lease.worker_id}:${job.job_id}`,
        job,
        target_kind: job.provision.target_kind,
        worker_id: lease.worker_id,
        lease_id: lease.lease_id,
        accepted_at: null,
        worker_events: [],
        compatibility: {
          adapter_kind: this.kind,
          raw_ref: {
            job_id: job.job_id,
            worker_id: lease.worker_id,
            lease_id: lease.lease_id,
            target_kind: job.provision.target_kind,
            dispatch_id: `worker:${lease.worker_id}:${job.job_id}`,
            provider_refs: {},
          },
        },
      };
    }
    const persistedLease = getWorkerLeaseRecord(job.run_id, lease.lease_id) || dispatchLease;
    if (!["released", "failed", "cleanup_pending", "cleanup_failed"].includes(persistedLease.status)) {
      persistedLease.status = "active";
      persistedLease.job_id = job.job_id;
      persistedLease.last_heartbeat_at = ack.sent_at;
      saveWorkerLeaseRecord(persistedLease);
    }
    const acknowledgedCancellation = this.cancellationReasons.get(job.job_id);
    if (acknowledgedCancellation) this.deliverCancellation(persistedLease, acknowledgedCancellation);

    return {
      status: "accepted",
      dispatch_id: `worker:${lease.worker_id}:${job.job_id}`,
      job,
      target_kind: job.provision.target_kind,
      worker_id: lease.worker_id,
      lease_id: lease.lease_id,
      accepted_at: ack.sent_at,
      worker_events: [],
      compatibility: {
        adapter_kind: this.kind,
        raw_ref: {
          job_id: job.job_id,
          worker_id: lease.worker_id,
          lease_id: lease.lease_id,
          target_kind: job.provision.target_kind,
          dispatch_id: `worker:${lease.worker_id}:${job.job_id}`,
          provider_refs: {},
        },
      },
    };
  }

  async handleWorkerEvent(event: WorkerEvent): Promise<void> {
    const record = getRuntimeJobRecord(event.run_id, event.job_id);
    const envelope = record?.job.envelope;
    const conversation = envelope?.template_id === "conversation-turn" && envelope.node_type === "conversation_turn"
      && typeof envelope.input_payload?.conversation_session_id === "string" && record?.node_run_id === event.node_run_id;
    // Conversation jobs have their own checkpoint and no legacy RunPlan. Persist terminal
    // receipts even when a restarted server has not reattached the conversation listener.
    if (conversation && record && record.last_event_id !== event.event_id &&
        !["completed", "failed", "cancelled"].includes(record.status)) {
      const status = conversationEventStatuses[event.kind];
      if (status) {
        record.status = status;
        record.last_event_id = event.event_id;
        if ("report" in event) record.accepted_at ||= event.created_at;
        if (status === "completed" || status === "failed" || status === "cancelled") record.finished_at ||= event.created_at;
        record.last_error = event.kind === "worker.provisioning_failed" ? event.reason : "report" in event ? event.report.error?.message || null : null;
        saveRuntimeJobRecord(record);
      }
    }
    for (const listener of this.workerEventListeners) {
      await listener(event);
    }
    if (!conversation) await this.workerEventHandler(event);
  }

  cancelJob(jobId: string, reason = "cancelled by conversation turn"): boolean {
    this.workerHub.invalidateJobToolBridge(jobId);
    this.cancellationReasons.set(jobId, reason);
    const lease = findActiveWorkerLeaseForJob(jobId);
    if (!lease) return false;
    return this.deliverCancellation(lease, reason);
  }

  private deliverCancellation(lease: WorkerLeaseRecord, reason: string): boolean {
    let delivered = false;
    try {
      delivered = this.workerHub.sendControl({
        workerId: lease.worker_id,
        jobId: lease.job_id,
        action: "cancel",
        reason,
      });
    } catch {
      delivered = false;
    }
    if (!delivered && !this.cancellationCleanups.has(lease.job_id)) {
      this.cancellationCleanups.add(lease.job_id);
      void this.cleanupLeaseWithAudit(lease, `${reason}:control_unavailable`).then((cleanup) => {
        this.cancellationCleanups.delete(lease.job_id);
        if (cleanup.succeeded) this.cancellationReasons.delete(lease.job_id);
      }).catch(() => {
        // Keep the intent for reconciliation when audit persistence itself is
        // unavailable; deleting it would allow the Worker to continue later.
        this.cancellationCleanups.delete(lease.job_id);
      });
    }
    return delivered;
  }

  async handleReport(report: NormalizedExecutionReport): Promise<void> {
    void report;
  }

  getRuntimeStatus() {
    const summary = this.workerHub.getSummary();
    const capacity = this.nodeProvisioner.getCapacityStatus?.();
    const recovery = this.nodeProvisioner.getRecoveryStatus?.();
    return {
      node_provisioner_kind: this.nodeProvisioner.kind,
      node_provisioner_status: "ready" as const,
      worker_hub_kind: this.workerHub.kind,
      connected_workers: summary.connected_workers,
      busy_workers: summary.busy_workers,
      stale_workers: summary.stale_workers,
      worker_capacity_limit: capacity?.max_concurrent_workers || 0,
      worker_capacity_active: capacity?.active_workers || 0,
      worker_queue_depth: capacity?.queue_depth || 0,
      worker_queue_limit: capacity?.queue_limit || 0,
      worker_queue_timeout_ms: capacity?.queue_timeout_ms || 0,
      worker_cleanup_pending: recovery?.cleanup_pending || 0,
      worker_cleanup_failed: recovery?.cleanup_failed || 0,
      worker_reconciliation_at: recovery?.last_reconciliation_at || null,
      worker_reconciliation_status: recovery?.last_reconciliation_status || "not_run",
      worker_reconciliation_discovered: recovery?.discovered_containers || 0,
      worker_reconciliation_orphans: recovery?.orphan_containers || 0,
      worker_reconciliation_removed: recovery?.removed_containers || 0,
      worker_reconciliation_failures: recovery?.cleanup_failures || 0,
    };
  }

  private async cleanupLeaseWithAudit(
    lease: WorkerLeaseRecord,
    reason: string,
    causationId: string | null = null,
  ): Promise<{ succeeded: boolean; completedAt: string; result: WorkerCleanupResult | null }> {
    const cleanupLease = getWorkerLeaseRecord(lease.run_id, lease.lease_id) || lease;
    const attempt = (cleanupLease.cleanup?.attempt || 0) + 1;
    const attemptId = `cleanup:${cleanupLease.lease_id}:${attempt}`;
    const startedAt = nowIso();
    const started = appendRunEvent({
      run_id: cleanupLease.run_id,
      node_run_id: cleanupLease.node_run_id,
      type: "lease.cleanup_started",
      actor_type: "system",
      actor_id: "runtime-provisioner",
      payload: {
        lease_id: cleanupLease.lease_id,
        worker_id: cleanupLease.worker_id,
        job_id: cleanupLease.job_id,
        attempt_id: attemptId,
        attempt,
        reason,
        container_ref: cleanupLease.container_id,
      },
      created_at: startedAt,
      causation_id: causationId,
      idempotency_key: `lease.cleanup_started:${attemptId}`,
    });
    let result: WorkerCleanupResult | null = null;
    let error: string | null = null;
    try {
      result = (await this.nodeProvisioner.releaseWorker?.(cleanupLease, reason)) || null;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : "Runtime Worker cleanup failed.";
    }
    const completedAt = result?.completed_at || nowIso();
    const succeeded = !error && (!result || result.status === "succeeded");
    const latest = getWorkerLeaseRecord(cleanupLease.run_id, cleanupLease.lease_id);
    // A terminal event or another cancellation cleanup can finish while the
    // provisioner awaits Docker. Never overwrite that newer terminal state.
    const alreadyReleased = latest?.status === "released";
    const finalSucceeded = succeeded || alreadyReleased;
    // Persist the terminal lease state even when the provisioner returns a
    // structured cleanup result. Some provisioners update their own record,
    // while lightweight adapters only report the result; the dispatcher must
    // make both paths durable and idempotent.
    if (!alreadyReleased) {
      const persisted: WorkerLeaseRecord = {
        ...(latest || cleanupLease),
        status: succeeded ? "released" : "cleanup_failed",
        released_at: succeeded ? completedAt : null,
        release_reason: reason,
        last_error: error || result?.error || null,
        cleanup: {
          attempt_id: result?.attempt_id || attemptId,
          attempt: result?.attempt || attempt,
          status: succeeded ? "succeeded" : "failed",
          reason,
          container_ref: result?.container_ref || cleanupLease.container_id,
          started_at: startedAt,
          completed_at: completedAt,
          last_error: error || result?.error || null,
        },
      };
      saveWorkerLeaseRecord(persisted);
    }
    appendRunEvent({
      run_id: cleanupLease.run_id,
      node_run_id: cleanupLease.node_run_id,
      type: finalSucceeded ? "lease.cleanup_completed" : "lease.cleanup_failed",
      actor_type: "system",
      actor_id: "runtime-provisioner",
      payload: {
        lease_id: cleanupLease.lease_id,
        worker_id: cleanupLease.worker_id,
        job_id: cleanupLease.job_id,
        attempt_id: result?.attempt_id || attemptId,
        attempt: result?.attempt || attempt,
        reason,
        container_ref: result?.container_ref || cleanupLease.container_id,
        resource_found: result?.resource_found ?? !!cleanupLease.container_id,
        capacity_released: result?.capacity_released ?? finalSucceeded,
        error: finalSucceeded ? null : result?.error || error,
      },
      created_at: completedAt,
      causation_id: started.event_id,
      idempotency_key: `lease.cleanup_${finalSucceeded ? "completed" : "failed"}:${result?.attempt_id || attemptId}`,
    });
    return { succeeded: finalSucceeded, completedAt: alreadyReleased ? latest?.released_at || completedAt : completedAt, result };
  }

  private async releaseTerminalWorker(event: WorkerEvent): Promise<void> {
    this.cancellationReasons.delete(event.job_id);
    this.cancellationCleanups.delete(event.job_id);
    const lease = findActiveWorkerLeaseForJob(event.job_id);
    if (!lease) {
      return;
    }
    const cleanup = await this.cleanupLeaseWithAudit(lease, event.kind, event.event_id);
    if (!cleanup.succeeded) return;
    const releasedAt = cleanup.completedAt;
    appendRunEvent({
      run_id: event.run_id,
      node_run_id: event.node_run_id,
      type: "lease.released",
      actor_type: "system",
      actor_id: "runtime-provisioner",
      payload: {
        lease_id: lease.lease_id,
        worker_id: lease.worker_id,
        job_id: event.job_id,
        reason: event.kind,
      },
      created_at: releasedAt,
      causation_id: event.event_id,
      idempotency_key: `lease.released:${lease.lease_id}`,
    });
    const activeJobs = listRuntimeJobRecords(event.run_id).filter((job) =>
      ["dispatching", "accepted", "running", "waiting_human"].includes(job.status),
    );
    const activeLeases = listWorkerLeaseRecords(event.run_id).filter((record) =>
      ["provisioning", "ready", "active", "cleanup_pending", "cleanup_failed"].includes(
        record.status,
      ),
    );
    if (activeJobs.length === 0 && activeLeases.length === 0) {
      appendRunEvent({
        run_id: event.run_id,
        node_run_id: event.node_run_id,
        type: "runtime.quiescent",
        actor_type: "system",
        actor_id: "runtime-dispatcher",
        payload: {
          terminal_job_id: event.job_id,
          active_jobs: 0,
          active_leases: 0,
        },
        created_at: releasedAt,
        causation_id: event.event_id,
        idempotency_key: `runtime.quiescent:${event.run_id}:${event.job_id}`,
      });
    }
  }
}
