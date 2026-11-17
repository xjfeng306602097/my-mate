import WebSocket, { type RawData } from "ws";
import {
  getHarnessCapabilities,
  getHarnessTelemetry,
  getMissingWorkerCapabilities,
  getSupportedHarnesses,
  getWorkerCapabilities,
} from "./harness/factory.js";
import { getRuntimeWorkerBuildInfo } from "./build-info.js";
import { buildWorkerEvidenceV2 } from "./evidence-normalizer.js";
import { runRuntimeWorkerJob } from "./worker-runtime.js";
import { shutdownRuntimeWorkerTracing } from "./lifecycle-tracing.js";
import {
  acknowledgeWorkerMessage,
  listPendingWorkerMessages,
  persistWorkerMessage,
  WorkerMessageSpoolCapacityError,
} from "./message-spool.js";
import {
  createRuntimeMessageBase,
  isRuntimeProtocolMessage,
  runtimeEventIdempotencyKey,
  conversationTurnJobValidationError,
  type JobAckMessage,
  type JobControlAckMessage,
  type JobControlMessage,
  type ManagerToWorkerMessage,
  type NormalizedExecutionReport,
  type RuntimeWorkerJob,
  type ConversationTurnDispatchMessage,
  type ConversationTurnJob,
  type ConversationTurnMessage,
  type WorkerEvidence,
  type WorkerEvent,
  type WorkerToManagerMessage,
  type RuntimeWorkerToolCall,
  type RuntimeWorkerToolResult,
} from "./types.js";

export interface RuntimeWorkerManagerClientOptions {
  managerUrl: string;
  workerId: string;
  token: string;
  version?: string;
  reconnectDelayMs?: number;
  metadata?: Record<string, unknown>;
  exitOnRelease?: boolean;
}

function parseJson(data: RawData): unknown {
  return JSON.parse(
    Array.isArray(data)
      ? Buffer.concat(data).toString("utf-8")
      : data instanceof ArrayBuffer
        ? Buffer.from(data).toString("utf-8")
        : Buffer.from(data).toString("utf-8"),
  ) as unknown;
}

function isRuntimeWorkerJob(value: unknown): value is RuntimeWorkerJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.job_id === "string" &&
    typeof record.run_id === "string" &&
    typeof record.node_run_id === "string" &&
    !!record.harness &&
    typeof record.harness === "object"
  );
}

function hasFiniteToolRoundBudget(job: RuntimeWorkerJob): boolean {
  const inputPayload = (job.envelope as { input_payload?: unknown }).input_payload;
  return Boolean(inputPayload && typeof inputPayload === "object" && !Array.isArray(inputPayload) &&
    typeof (inputPayload as Record<string, unknown>).max_tool_rounds === "number" &&
    Number.isFinite((inputPayload as Record<string, unknown>).max_tool_rounds));
}

export class RuntimeWorkerManagerClient {
  private socket: WebSocket | null = null;
  private stopping = false;
  private registered = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatIntervalMs = 10000;
  private activeJobId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private activeHumanGate: {
    gateId: string;
    resolve: (payload: Record<string, unknown> | null) => void;
    reject: (error: Error) => void;
  } | null = null;
  private readonly completedJobs = new Set<string>();
  // Keep protocol messages produced while the socket is reconnecting. This
  // is intentionally bounded: a worker process restart still requires the
  // Control Plane's durable job recovery path, while a transient WebSocket
  // flap can replay the exact event/evidence envelopes without loss.
  private readonly outboundQueue: WorkerToManagerMessage[] = [];
  private readonly maxOutboundQueue = 4096;
  private messageChain: Promise<void> = Promise.resolve();
  private readonly pendingTools = new Map<string, { jobId: string; bridgeId: string; resolve: (result: RuntimeWorkerToolResult) => void; reject: (error: Error) => void }>();

  private rejectPendingTools(reason: string): void {
    for (const pending of this.pendingTools.values()) pending.reject(new Error(reason));
    this.pendingTools.clear();
  }

  constructor(private readonly options: RuntimeWorkerManagerClientOptions) {}

  start(): void {
    this.stopping = false;
    this.connect();
  }

  stop(): void {
    this.stopping = true;
    this.activeAbortController?.abort("Worker transport stopped.");
    this.rejectPendingTools("Worker tool bridge stopped; outstanding outcomes require review.");
    this.registered = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
  }

  private connect(): void {
    if (this.stopping) {
      return;
    }
    const socket = new WebSocket(this.options.managerUrl);
    this.socket = socket;
    socket.on("open", () => this.register());
    socket.on("message", (data) => {
      const task = async () => this.handleMessage(data);
      this.messageChain = this.messageChain.then(task, task);
    });
    socket.on("close", () => {
      if (this.pendingTools.size) this.activeAbortController?.abort("Worker tool bridge disconnected with an unknown action outcome.");
      this.rejectPendingTools("Worker tool bridge disconnected; outstanding outcomes require review.");
      this.registered = false;
      this.stopHeartbeat();
      if (!this.stopping) {
        this.scheduleReconnect();
      }
    });
    socket.on("error", (error) => {
      if (process.env.MY_MATE_RUNTIME_WORKER_DEBUG === "1") {
        console.error(`Runtime Worker manager socket error: ${error instanceof Error ? error.message : String(error)}`);
      }
      // The close handler owns reconnection.
    });
  }

  private register(): void {
    const build = getRuntimeWorkerBuildInfo();
    this.send({
      ...createRuntimeMessageBase(),
      kind: "worker.register",
      worker_id: this.options.workerId,
      token: this.options.token,
      version: this.options.version || build.version,
      capabilities: getWorkerCapabilities(),
      supported_harnesses: getSupportedHarnesses(),
      harness_capabilities: getHarnessCapabilities(),
      metadata: {
        pid: process.pid,
        platform: process.platform,
        arch: process.arch,
        lease_id: process.env.MY_MATE_WORKER_LEASE_ID || null,
        workspace: process.env.MY_MATE_WORKSPACE || null,
        build,
        harness_telemetry: getHarnessTelemetry(),
        ...(this.options.metadata || {}),
      },
    });
  }

  private async handleMessage(data: RawData): Promise<void> {
    let parsed: unknown;
    try {
      parsed = parseJson(data);
    } catch {
      return;
    }
    if (!isRuntimeProtocolMessage(parsed)) {
      return;
    }
    const message = parsed as ManagerToWorkerMessage;
    if (message.kind === "worker.tool_result") {
      const pending = this.pendingTools.get(message.call_id);
      if (pending && message.worker_id === this.options.workerId && message.job_id === this.activeJobId &&
        message.job_id === pending.jobId && message.bridge_id === pending.bridgeId && !this.activeAbortController?.signal.aborted) {
        this.pendingTools.delete(message.call_id);
        pending.resolve(message.result);
      }
      return;
    }
    if (message.kind === "worker.registered") {
      this.registered = true;
      this.heartbeatIntervalMs = Math.max(1000, message.heartbeat_interval_ms);
      this.startHeartbeat();
      await this.flushOutboundQueue();
      return;
    }
    if (message.kind === "worker.message_ack") {
      if (
        message.worker_id === this.options.workerId &&
        (message.status === "durable" || message.status === "duplicate" ||
          (message.status === "rejected" && message.reason === "spool_quarantined"))
      ) {
        // A quarantined message is permanently rejected by the Manager after
        // bounded handler failures. Drop only that exact poison record so a
        // reconnect cannot replay it forever; other rejected messages remain
        // durable for operator diagnosis.
        acknowledgeWorkerMessage(message.acknowledged_message_id);
      }
      return;
    }
    if (message.kind === "protocol.error") {
      if (process.env.MY_MATE_RUNTIME_WORKER_DEBUG === "1") {
        console.error(`Runtime Worker manager protocol error: ${message.code} ${message.message}`);
      }
      if (message.code === "event_sequence_gap" || message.code === "evidence_sequence_gap") {
        // The Hub deliberately rejects a non-contiguous event and closes the
        // socket. Closing here as well handles peers that only send the error;
        // reconnecting replays the durable worker spool in sequence.
        this.socket?.close(1012, `${message.code} recovery`);
      }
      return;
    }
    if (message.kind === "job.dispatch") {
      void this.handleJob(message.job);
      return;
    }
    if (message.kind === "turn.dispatch") {
      void this.rejectConversationTurn(message);
      return;
    }
    if (message.kind === "job.control") {
      this.handleControl(message);
      return;
    }
    if (message.kind === "worker.release") {
      this.stop();
      if (this.options.exitOnRelease !== false) {
        await shutdownRuntimeWorkerTracing();
        setTimeout(() => process.exit(0), 25).unref();
      }
    }
  }

  /**
   * The base Worker image deliberately has no privileged conversation executor.
   * A deployment must inject one and advertise that capability; pretending the
   * generic RuntimeWorkerJob harness executed this envelope would bypass the
   * Control Plane tool/checkpoint authority boundary.
   */
  private async rejectConversationTurn(message: ConversationTurnDispatchMessage): Promise<void> {
    const job = message.job as ConversationTurnJob;
    const validationError = conversationTurnJobValidationError(job);
    const sentAt = new Date().toISOString();
    const failure: ConversationTurnMessage = {
      ...createRuntimeMessageBase({ sentAt }),
      kind: "turn.failed",
      worker_id: this.options.workerId,
      turn_protocol_version: 1,
      turn_id: validationError ? "invalid-turn" : job.turn_id,
      job_id: validationError ? "invalid-job" : job.job_id,
      channel: "conversation",
      sequence: 1,
      code: validationError ? "invalid_conversation_turn_job" : "conversation_turn_executor_unavailable",
      message: validationError || "This Runtime Worker has no registered ConversationTurn executor.",
      retryable: true,
    };
    await this.send(failure);
  }

  private async handleJob(jobValue: unknown): Promise<void> {
    if (!isRuntimeWorkerJob(jobValue)) {
      this.sendAck({
        jobId: "unknown",
        status: "invalid_job",
        reason: "RuntimeWorkerJob is invalid.",
      });
      return;
    }
    const job = jobValue;
    if (this.completedJobs.has(job.job_id)) {
      this.sendAck({ jobId: job.job_id, status: "duplicate", reason: null });
      return;
    }
    if (this.activeJobId === job.job_id) {
      this.sendAck({ jobId: job.job_id, status: "duplicate", reason: "Job is already active on this worker." });
      return;
    }
    if (this.activeJobId) {
      this.sendAck({
        jobId: job.job_id,
        status: "worker_busy",
        reason: `Worker is running ${this.activeJobId}.`,
      });
      return;
    }
    const jobEnv = { ...process.env, ...job.provision.env };
    if (!getSupportedHarnesses(jobEnv).includes(job.harness.agent_runtime)) {
      this.sendAck({
        jobId: job.job_id,
        status: "unsupported_runtime",
        reason: `Harness ${job.harness.agent_runtime} is not available in this worker image.`,
      });
      return;
    }
    const missingCapabilities = getMissingWorkerCapabilities(
      job.provision.required_capabilities,
      job.harness.agent_runtime,
      jobEnv,
    );
    if (missingCapabilities.length > 0) {
      this.sendAck({
        jobId: job.job_id,
        status: "rejected",
        reason: `Runtime worker is missing capabilities: ${missingCapabilities.join(", ")}.`,
      });
      return;
    }
    // A finite budget is a hard admission contract. Reject before the ACK and
    // before getHarness() can start a provider when this Worker does not have
    // a pre-tool admission callback for the requested harness. The Control
    // Plane normally routes these jobs to Direct, but this check also protects
    // against stale Worker registrations and dispatch races.
    if (hasFiniteToolRoundBudget(job) &&
        getHarnessCapabilities(jobEnv)[job.harness.agent_runtime]?.tool_budget_admission !== "pre_tool") {
      this.sendAck({
        jobId: job.job_id,
        status: "rejected",
        reason: `Harness ${job.harness.agent_runtime} cannot enforce a finite tool-round budget before tool execution.`,
      });
      return;
    }

    this.activeJobId = job.job_id;
    this.activeAbortController = new AbortController();
    this.sendAck({ jobId: job.job_id, status: "accepted", reason: null });
    let lastSequence = 0;
    let lastEvidenceSequence = 0;
    try {
      const result = await runRuntimeWorkerJob(job, {
        workerId: this.options.workerId,
        signal: this.activeAbortController.signal,
        executeTool: (call, signal) => this.executeTool(job, call, signal),
        emitEvidence: async (evidence) => {
          lastEvidenceSequence = evidence.sequence || lastEvidenceSequence;
          await this.sendEvidence(evidence);
        },
      });
      for (const event of result.events) {
        if (this.activeAbortController.signal.aborted) {
          throw new Error(
            typeof this.activeAbortController.signal.reason === "string"
              ? this.activeAbortController.signal.reason
              : "Runtime job cancelled.",
          );
        }
        lastSequence = event.sequence;
        if (event.kind === "worker.waiting_human") {
          const gate = event.report.human_gate;
          if (!gate) {
            throw new Error("Worker waiting_human report is missing human_gate metadata.");
          }
          const resumed = new Promise<Record<string, unknown> | null>((resolve, reject) => {
            this.activeHumanGate = { gateId: gate.gate_id, resolve, reject };
          });
          await this.sendEvent(event);
          await resumed;
          this.activeHumanGate = null;
          continue;
        }
        await this.sendEvent(event);
      }
      this.completedJobs.add(job.job_id);
      if (this.completedJobs.size > 128) {
        this.completedJobs.delete(this.completedJobs.values().next().value as string);
      }
    } catch (error) {
      const cancelled = this.activeAbortController.signal.aborted;
      const sequence = lastSequence + 1;
      const kind = cancelled ? "worker.cancelled" as const : "worker.failed" as const;
      const message = error instanceof Error ? error.message : "Runtime worker failed.";
      const paused = cancelled && this.activeAbortController.signal.reason === "run_pause";
      const report: NormalizedExecutionReport = {
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        status: cancelled ? "cancelled" : "failed",
        progress: { percent: 100, message },
        artifacts: [],
        error: { code: paused ? "run_paused" : cancelled ? "worker_cancelled" : "worker_failed", message },
        raw_ref: {
          job_id: job.job_id,
          worker_id: this.options.workerId,
          lease_id: process.env.MY_MATE_WORKER_LEASE_ID || null,
          target_kind: job.provision.target_kind,
          dispatch_id: `worker:${this.options.workerId}:${job.job_id}`,
          provider_refs: {},
        },
        created_at: new Date().toISOString(),
      };
      const event: WorkerEvent = {
        event_id: `${job.job_id}:evt:${sequence}`,
        idempotency_key: runtimeEventIdempotencyKey({
          runId: job.run_id,
          nodeRunId: job.node_run_id,
          jobId: job.job_id,
          sequence,
          kind,
        }),
        sequence,
        kind,
        job_id: job.job_id,
        run_id: job.run_id,
        node_run_id: job.node_run_id,
        worker_id: this.options.workerId,
        created_at: report.created_at,
        report,
      };
      const errorEvidence = buildWorkerEvidenceV2({
        job,
        workerId: this.options.workerId,
        sequence: lastEvidenceSequence + 1,
        event: {
          kind: "error",
          summary: message,
          source: {
            provider: job.harness.agent_runtime,
            model: null,
            native_event_id: null,
            synthetic: true,
          },
          inline_payload: { cancelled, paused },
          created_at: report.created_at,
        },
      });
      await this.sendEvidence(errorEvidence);
      await this.sendEvent(event);
    } finally {
      this.rejectPendingTools("Worker job ended; outstanding tool results were invalidated.");
      this.activeHumanGate = null;
      this.activeJobId = null;
      this.activeAbortController = null;
      this.sendHeartbeat();
    }
  }

  private handleControl(message: JobControlMessage): void {
    if (message.job_id !== this.activeJobId) {
      this.sendControlAck(message, "rejected", "Job is not active on this worker.");
      return;
    }
    if (message.action === "cancel") {
      this.activeAbortController?.abort(message.reason || "cancelled by manager");
      this.rejectPendingTools("Worker job cancelled; outstanding tool results were invalidated.");
      this.activeHumanGate?.reject(new Error(message.reason || "cancelled by manager"));
      this.sendControlAck(message, "applied", null);
      return;
    }
    if (message.action === "resume") {
      const gate = this.activeHumanGate;
      if (!gate) {
        this.sendControlAck(message, "rejected", "Job is not suspended at a human gate.");
        return;
      }
      if (!message.gate_id || message.gate_id !== gate.gateId) {
        this.sendControlAck(message, "rejected", "Human gate identity does not match.");
        return;
      }
      gate.resolve(message.payload);
      this.sendControlAck(message, "applied", null);
      return;
    }
    this.sendControlAck(message, "rejected", "Pause is not supported by the active harness.");
  }

  private async executeTool(job: RuntimeWorkerJob, call: RuntimeWorkerToolCall, signal: AbortSignal): Promise<RuntimeWorkerToolResult> {
    signal.throwIfAborted();
    const manifest = job.tool_bridge;
    if (!manifest || !this.registered || this.socket?.readyState !== WebSocket.OPEN || this.activeJobId !== job.job_id) {
      throw new Error("Authenticated Worker conversation tool bridge is unavailable.");
    }
    if (this.pendingTools.has(call.call_id)) throw new Error("Worker tool call is already pending.");
    const result = new Promise<RuntimeWorkerToolResult>((resolve, reject) => {
      this.pendingTools.set(call.call_id, { jobId: job.job_id, bridgeId: manifest.bridge_id, resolve, reject });
    });
    const abort = () => {
      this.activeAbortController?.abort("Worker tool request interrupted; review its outcome before continuing.");
      this.pendingTools.get(call.call_id)?.reject(new Error("Worker tool request cancelled; its outcome may require review."));
      this.pendingTools.delete(call.call_id);
    };
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 180_000);
    try {
      // Requests are intentionally never spooled or queued for reconnect.
      this.socket.send(JSON.stringify({ ...createRuntimeMessageBase(), kind: "worker.tool_request", worker_id: this.options.workerId,
        job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id, bridge_id: manifest.bridge_id,
        session_id: manifest.session_id, workspace_id: manifest.workspace_id, ...call }));
    } catch {
      abort();
    }
    try { return await result; }
    finally { clearTimeout(timeout); signal.removeEventListener("abort", abort); this.pendingTools.delete(call.call_id); }
  }

  private sendControlAck(
    message: JobControlMessage,
    status: JobControlAckMessage["status"],
    reason: string | null,
  ): void {
    this.send({
      ...createRuntimeMessageBase(),
      kind: "job.control_ack",
      worker_id: this.options.workerId,
      control_id: message.control_id,
      job_id: message.job_id,
      action: message.action,
      gate_id: message.gate_id,
      status,
      reason,
    });
  }

  private sendAck(input: {
    jobId: string;
    status: JobAckMessage["status"];
    reason: string | null;
  }): void {
    this.send({
      ...createRuntimeMessageBase(),
      kind: "job.ack",
      worker_id: this.options.workerId,
      job_id: input.jobId,
      status: input.status,
      reason: input.reason,
    });
  }

  private sendEvent(event: WorkerEvent): Promise<void> {
    return this.send({
      ...createRuntimeMessageBase(),
      kind: "worker.event",
      worker_id: this.options.workerId,
      event,
    });
  }

  private sendEvidence(evidence: WorkerEvidence): Promise<void> {
    return this.send({
      ...createRuntimeMessageBase(),
      kind: "worker.evidence",
      worker_id: this.options.workerId,
      evidence,
    });
  }

  private sendHeartbeat(): void {
    if (!this.registered) {
      return;
    }
    this.send({
      ...createRuntimeMessageBase(),
      kind: "worker.heartbeat",
      worker_id: this.options.workerId,
      active_job_id: this.activeJobId,
    }, { queueWhenOffline: false });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.sendHeartbeat();
    this.heartbeatTimer = setInterval(
      () => this.sendHeartbeat(),
      this.heartbeatIntervalMs,
    );
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopping) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.options.reconnectDelayMs || 1500);
    this.reconnectTimer.unref();
  }

  private async flushOutboundQueue(): Promise<void> {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const queued = this.outboundQueue.splice(0, this.outboundQueue.length);
    const replayedIds = new Set<string>();
    for (const message of listPendingWorkerMessages(this.options.workerId)) {
      replayedIds.add(message.message_id);
      await this.send(message, { queueWhenOffline: true });
    }
    for (const message of queued) {
      if (replayedIds.has(message.message_id)) continue;
      await this.send(message, { queueWhenOffline: true });
    }
  }

  private async send(
    message: WorkerToManagerMessage,
    options: { queueWhenOffline?: boolean } = {},
  ): Promise<void> {
    if (message.kind === "worker.event" || message.kind === "worker.evidence" || message.kind.startsWith("turn.")) {
      await this.persistDurableMessage(message);
    }
    if (this.socket?.readyState !== WebSocket.OPEN) {
      if (options.queueWhenOffline !== false && message.kind !== "worker.heartbeat") {
        if (this.outboundQueue.length >= this.maxOutboundQueue) this.outboundQueue.shift();
        this.outboundQueue.push(message);
      }
      return;
    }
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      if (options.queueWhenOffline !== false && message.kind !== "worker.heartbeat") {
        if (this.outboundQueue.length >= this.maxOutboundQueue) this.outboundQueue.shift();
        this.outboundQueue.push(message);
      }
    }
  }

  private async persistDurableMessage(message: WorkerToManagerMessage): Promise<void> {
    for (;;) {
      try {
        persistWorkerMessage(message);
        return;
      } catch (error) {
        if (!(error instanceof WorkerMessageSpoolCapacityError) || this.stopping) {
          throw error;
        }
        // Durable output is backpressured until an acknowledgement frees a
        // slot. It remains on the worker's filesystem and will be replayed
        // after reconnect; dropping it would violate the delivery contract.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
}
