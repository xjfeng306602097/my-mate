import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  RUNTIME_WORKER_HEARTBEAT_INTERVAL_MS,
  RUNTIME_WORKER_STALE_AFTER_MS,
} from "./config.js";
import {
  RUNTIME_PROTOCOL_VERSION,
  createRuntimeMessageBase,
  isTerminalWorkerEventKind,
  isRuntimeProtocolMessage,
  type JobAckMessage,
  type JobControlAckMessage,
  type JobControlMessage,
  type JobDispatchMessage,
  type RuntimeControlAction,
  type RuntimeWorkerJob,
  type ConversationTurnDispatchMessage,
  type ConversationTurnJob,
  type ConversationTurnMessage,
  type WorkerDurableMessageKind,
  type WorkerEvent,
  type WorkerEvidence,
  type WorkerRegisterMessage,
  type WorkerToManagerMessage,
  type RuntimeWorkerToolCall,
  type RuntimeWorkerToolResult,
  type WorkerToolRequestMessage,
  conversationTurnJobValidationError,
  conversationTurnMessageValidationError,
  isConversationTurnMessage,
} from "./runtime-protocol.js";
import {
  getRuntimeWorkerRecord,
  listRuntimeWorkerRecords,
  saveRuntimeWorkerRecord,
  type RuntimeWorkerRecord,
} from "./runtime/runtime-worker-store.js";
import {
  getRuntimeJobRecord,
  type RuntimeJobRecord,
} from "./runtime/runtime-job-store.js";
import {
  findActiveWorkerLeaseForWorker,
  type WorkerLeaseRecord,
} from "./runtime/worker-lease-store.js";
import { getRuntimeEventCursor } from "./runtime/runtime-event-cursor-store.js";
import { listWorkerEvidence, saveWorkerEvidence } from "./runtime/worker-evidence-store.js";
import {
  acknowledgeRuntimeWorkerSpoolRecord,
  getRuntimeWorkerSpoolRecord,
  listPendingRuntimeWorkerSpool,
  listQuarantinedRuntimeWorkerSpool,
  saveRuntimeWorkerSpoolRecord,
  recordRuntimeWorkerSpoolAttempt,
  recordRuntimeWorkerSpoolFailure,
} from "./runtime/worker-message-spool-store.js";
import { deriveRuntimeWorkerToken } from "./runtime-worker-auth.js";
import { nowIso } from "./utils.js";
import { projectRuntimeWorkerJobEvidenceToConversation } from "./runtime-worker-conversation-projector.js";
import { appendRunEvent } from "./event-store.js";
import {
  getRuntimeHumanGate,
  saveRuntimeHumanGate,
} from "./runtime/human-gate-store.js";

interface WorkerConnection {
  workerId: string;
  socket: WebSocket;
  activeJobId: string | null;
  activeJob: RuntimeWorkerJob | null;
  activeTurnJob: ConversationTurnJob | null;
  dispatchOnRegister: boolean;
  replayOnly: boolean;
  lastEventSequence: number;
  lastEvidenceSequence: number;
  lastTurnSequence: number;
  capabilities: string[];
  messageChain: Promise<void>;
}

interface WorkerExpectation {
  token: string;
  metadata: Record<string, unknown>;
  expectedAt: string;
}

interface WorkerWaiter {
  resolve: (record: RuntimeWorkerRecord) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface AckWaiter {
  resolve: (ack: JobAckMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const RESUMABLE_RUNTIME_JOB_STATUSES = new Set<RuntimeJobRecord["status"]>([
  "dispatching",
  "accepted",
  "running",
  "waiting_human",
]);

interface RecoveredWorkerDispatch {
  job: RuntimeWorkerJob | null;
  dispatchOnRegister: boolean;
  lastEventSequence: number;
  lease: WorkerLeaseRecord | null;
}

export interface RuntimeWorkerHubSummary {
  connected_workers: number;
  busy_workers: number;
  stale_workers: number;
  expected_workers: number;
  worker_ids: string[];
}

function parseJson(data: RawData): unknown {
  const text = Array.isArray(data)
    ? Buffer.concat(data).toString("utf-8")
    : data instanceof ArrayBuffer
      ? Buffer.from(data).toString("utf-8")
      : Buffer.from(data).toString("utf-8");
  return JSON.parse(text) as unknown;
}

function pathWorkerId(req: IncomingMessage): string | null {
  const url = new URL(req.url || "/", "http://runtime.local");
  const match = url.pathname.match(/^\/ws\/runtime-workers\/([^/]+)$/);
  return match ? decodeURIComponent(match[1] || "") : null;
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}\n`,
  );
  socket.destroy();
}

export function matchesEvidenceDispatchIdentity(input: {
  connectionWorkerId: string;
  messageWorkerId: string;
  activeJob: RuntimeWorkerJob | null;
  evidence: WorkerEvidence;
}): boolean {
  return Boolean(
    input.activeJob &&
    input.messageWorkerId === input.connectionWorkerId &&
    input.evidence.worker_id === input.connectionWorkerId &&
    input.evidence.job_id === input.activeJob.job_id &&
    input.evidence.run_id === input.activeJob.run_id &&
    input.evidence.node_run_id === input.activeJob.node_run_id,
  );
}

export function matchesEventDispatchIdentity(input: {
  connectionWorkerId: string;
  messageWorkerId: string;
  activeJob: RuntimeWorkerJob | null;
  event: WorkerEvent;
}): boolean {
  return Boolean(
    input.activeJob &&
    input.messageWorkerId === input.connectionWorkerId &&
    input.event.worker_id === input.connectionWorkerId &&
    input.event.job_id === input.activeJob.job_id &&
    input.event.run_id === input.activeJob.run_id &&
    input.event.node_run_id === input.activeJob.node_run_id,
  );
}

function latestEvidenceSequence(job: RuntimeWorkerJob | null): number {
  if (!job) return 0;
  return listWorkerEvidence(job.run_id, job.node_run_id)
    .filter((evidence) => evidence.job_id === job.job_id)
    .reduce((latest, evidence) => Math.max(latest, evidence.sequence || 0), 0);
}

function journalWorkerStatusChange(input: {
  record: RuntimeWorkerRecord;
  previousStatus: RuntimeWorkerRecord["status"];
  createdAt: string;
}): void {
  if (input.previousStatus === input.record.status) return;
  const runId = typeof input.record.metadata.run_id === "string" ? input.record.metadata.run_id : null;
  const nodeRunId = typeof input.record.metadata.node_run_id === "string"
    ? input.record.metadata.node_run_id
    : null;
  if (!runId) return;
  appendRunEvent({
    run_id: runId,
    node_run_id: nodeRunId,
    type: "worker.status_changed",
    actor_type: "system",
    actor_id: "worker-hub",
    payload: {
      worker_id: input.record.worker_id,
      previous_status: input.previousStatus,
      status: input.record.status,
      active_job_id: input.record.active_job_id,
    },
    created_at: input.createdAt,
    idempotency_key: `worker.status_changed:${input.record.worker_id}:${input.record.status}:${input.record.active_job_id || "idle"}`,
  });
}

export class RuntimeWorkerHub {
  readonly kind = "websocket-worker-hub";
  private readonly toolBridges = new Map<string, { bridgeId: string; execute: (call: RuntimeWorkerToolCall, assertActive: () => void) => Promise<RuntimeWorkerToolResult> }>();

  registerJobToolBridge(job: RuntimeWorkerJob, execute: (call: RuntimeWorkerToolCall, assertActive: () => void) => Promise<RuntimeWorkerToolResult>): () => void {
    if (!job.tool_bridge) throw new Error("Worker tool bridge manifest is missing.");
    const registration = { bridgeId: job.tool_bridge.bridge_id, execute };
    this.toolBridges.set(job.job_id, registration);
    return () => { if (this.toolBridges.get(job.job_id) === registration) this.toolBridges.delete(job.job_id); };
  }

  invalidateJobToolBridge(jobId: string): void { this.toolBridges.delete(jobId); }

  private async handleToolRequest(connection: WorkerConnection, message: WorkerToolRequestMessage): Promise<void> {
    const registration = this.toolBridges.get(message.job_id);
    const assertActive = () => {
      const job = connection.activeJob;
      const manifest = job?.tool_bridge;
      const lease = findActiveWorkerLeaseForWorker(connection.workerId);
      const record = job ? getRuntimeJobRecord(job.run_id, job.job_id) : null;
      if (!registration || this.toolBridges.get(message.job_id) !== registration || !job || !manifest ||
        this.connections.get(connection.workerId) !== connection || connection.socket.readyState !== WebSocket.OPEN || connection.replayOnly ||
        message.worker_id !== connection.workerId || message.job_id !== job.job_id || message.run_id !== job.run_id || message.node_run_id !== job.node_run_id ||
        message.bridge_id !== manifest.bridge_id || message.bridge_id !== registration.bridgeId || message.session_id !== manifest.session_id ||
        message.workspace_id !== manifest.workspace_id || message.workspace_id !== job.provision.workspace.workspace_id ||
        !manifest.tools.some(tool => tool.name === message.tool_name) || !job.harness.allowed_tools.includes(message.tool_name) ||
        !lease || lease.status !== "active" || lease.job_id !== job.job_id || lease.run_id !== job.run_id || lease.node_run_id !== job.node_run_id ||
        (lease.expires_at && Date.parse(lease.expires_at) <= Date.now()) || !record || record.worker_id !== connection.workerId || record.lease_id !== lease.lease_id ||
        !["dispatching", "accepted", "running", "waiting_human"].includes(record.status) || record.finished_at) {
        throw new Error("Worker tool bridge is unavailable, stale, cancelled or outside the assigned job/lease scope.");
      }
    };
    let result: RuntimeWorkerToolResult;
    try {
      assertActive();
      result = await registration!.execute(message, assertActive);
      assertActive();
    } catch (error) {
      result = { is_error: true, content: { ok: false, code: "runtime_worker_tool_bridge_rejected", message: error instanceof Error ? error.message : String(error), requires_review: true } };
    }
    if (connection.socket.readyState === WebSocket.OPEN && this.connections.get(connection.workerId) === connection) {
      connection.socket.send(JSON.stringify({ ...createRuntimeMessageBase(), kind: "worker.tool_result", worker_id: connection.workerId,
        job_id: message.job_id, bridge_id: message.bridge_id, call_id: message.call_id, result }));
    }
  }

  private readonly server = new WebSocketServer({ noServer: true });
  private readonly connections = new Map<string, WorkerConnection>();
  private readonly disconnectedJobs = new Map<string, RuntimeWorkerJob>();
  private readonly disconnectedDispatchModes = new Map<string, boolean>();
  private readonly disconnectedEventSequences = new Map<string, number>();
  private readonly expectations = new Map<string, WorkerExpectation>();
  private readonly workerWaiters = new Map<string, Set<WorkerWaiter>>();
  private readonly ackWaiters = new Map<string, AckWaiter>();
  private eventHandler: (event: WorkerEvent) => Promise<void> = async () => {};
  private terminalEventHandler: (event: WorkerEvent) => Promise<void> = async () => {};
  private readonly evidenceListeners = new Set<(evidence: WorkerEvidence) => Promise<void> | void>();
  private evidenceHandler: (evidence: WorkerEvidence) => Promise<void> = async (evidence) => {
    const saved = saveWorkerEvidence(evidence);
    appendRunEvent({
      run_id: saved.run_id,
      node_run_id: saved.node_run_id,
      type: "evidence.recorded",
      actor_type: "agent",
      actor_id: `runtime-worker:${saved.worker_id}`,
      payload: {
        evidence_id: saved.evidence_id,
        job_id: saved.job_id,
        evidence_schema_version: saved.evidence_schema_version || 1,
        sequence: saved.sequence || null,
        kind: saved.kind,
        source: saved.source || null,
        trace: saved.trace || null,
        redaction_status: saved.redaction_status,
      },
      created_at: saved.created_at,
      idempotency_key: `evidence.recorded:${saved.evidence_id}`,
    });
  };
  private staleHandler: (worker: RuntimeWorkerRecord) => Promise<void> = async () => {};
  private attached = false;
  private staleTimer: NodeJS.Timeout | null = null;

  attach(httpServer: HttpServer): void {
    if (this.attached) {
      return;
    }
    this.attached = true;
    this.resetPersistedConnectionState();
    httpServer.on("upgrade", (req, socket, head) => {
      const workerId = pathWorkerId(req);
      if (!workerId) return;
      this.server.handleUpgrade(req, socket, head, (webSocket) => {
        this.handleConnection(workerId, webSocket);
      });
    });
    this.staleTimer = setInterval(() => this.sweepStaleWorkers(), 5000);
    this.staleTimer.unref();
  }

  setEventHandler(handler: (event: WorkerEvent) => Promise<void>): void {
    this.eventHandler = handler;
  }

  /**
   * Runs after a terminal event has been applied and acknowledged to the
   * worker. Runtime dispatchers use this hook for lease cleanup so a
   * worker.release cannot close the socket before the terminal spool record
   * is acknowledged.
   */
  setTerminalEventHandler(handler: (event: WorkerEvent) => Promise<void>): void {
    this.terminalEventHandler = handler;
  }

  setEvidenceHandler(handler: (evidence: WorkerEvidence) => Promise<void>): void {
    this.evidenceHandler = handler;
  }

  /** Subscribe to already-validated Worker evidence without replacing the
   * canonical persistence handler. Used by the ConversationTurn bridge to
   * project live model/tool output into the waiting Agent turn. */
  addEvidenceListener(listener: (evidence: WorkerEvidence) => Promise<void> | void): () => void {
    this.evidenceListeners.add(listener);
    return () => this.evidenceListeners.delete(listener);
  }

  setStaleHandler(handler: (worker: RuntimeWorkerRecord) => Promise<void>): void {
    this.staleHandler = handler;
  }

  expectWorker(input: {
    workerId: string;
    token: string;
    metadata?: Record<string, unknown>;
    expectedAt?: string;
  }): RuntimeWorkerRecord {
    this.disconnectedJobs.delete(input.workerId);
    this.disconnectedDispatchModes.delete(input.workerId);
    this.disconnectedEventSequences.delete(input.workerId);
    const expectedAt = input.expectedAt || nowIso();
    this.expectations.set(input.workerId, {
      token: input.token,
      metadata: input.metadata || {},
      expectedAt,
    });
    const record = saveRuntimeWorkerRecord({
      worker_id: input.workerId,
      status: "expected",
      version: "",
      capabilities: [],
      supported_harnesses: [],
      harness_capabilities: {},
      active_job_id: null,
      expected_at: expectedAt,
      registered_at: null,
      last_heartbeat_at: null,
      disconnected_at: null,
      released_at: null,
      metadata: input.metadata || {},
    });
    const runId = typeof input.metadata?.run_id === "string" ? input.metadata.run_id : null;
    const nodeRunId = typeof input.metadata?.node_run_id === "string" ? input.metadata.node_run_id : null;
    if (runId) {
      appendRunEvent({
        run_id: runId,
        node_run_id: nodeRunId,
        type: "worker.expected",
        actor_type: "system",
        actor_id: "worker-hub",
        payload: { worker_id: input.workerId, metadata: input.metadata || {} },
        created_at: expectedAt,
        idempotency_key: `worker.expected:${input.workerId}`,
      });
    }
    return record;
  }

  async waitForWorker(workerId: string, timeoutMs: number): Promise<RuntimeWorkerRecord> {
    const current = getRuntimeWorkerRecord(workerId);
    const connection = this.connections.get(workerId);
    if (current && connection?.socket.readyState === WebSocket.OPEN) {
      return current;
    }

    return await new Promise<RuntimeWorkerRecord>((resolve, reject) => {
      const waiter: WorkerWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWorkerWaiter(workerId, waiter);
          reject(new Error(`Worker ${workerId} did not register within ${timeoutMs}ms.`));
        }, timeoutMs),
      };
      const waiters = this.workerWaiters.get(workerId) || new Set<WorkerWaiter>();
      waiters.add(waiter);
      this.workerWaiters.set(workerId, waiters);
    });
  }

  async dispatchJob(
    workerId: string,
    job: RuntimeWorkerJob,
    timeoutMs: number,
  ): Promise<JobAckMessage> {
    const connection = this.connections.get(workerId);
    if (!connection || connection.socket.readyState !== WebSocket.OPEN) {
      throw new Error(`Runtime worker ${workerId} is not connected.`);
    }
    if (
      connection.replayOnly ||
      listPendingRuntimeWorkerSpool(workerId).length > 0 ||
      listQuarantinedRuntimeWorkerSpool(workerId).length > 0
    ) {
      throw new Error(`Runtime worker ${workerId} has pending durable messages that must be replayed before dispatch.`);
    }
    if (this.ackWaiters.has(job.job_id)) {
      throw new Error(`Runtime job ${job.job_id} is already awaiting acknowledgement.`);
    }

    const ackPromise = new Promise<JobAckMessage>((resolve, reject) => {
      const waiter: AckWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.ackWaiters.delete(job.job_id);
          reject(new Error(`Runtime worker ${workerId} did not acknowledge ${job.job_id}.`));
        }, timeoutMs),
      };
      this.ackWaiters.set(job.job_id, waiter);
    });

    const message: JobDispatchMessage<RuntimeWorkerJob["envelope"]> = {
      ...createRuntimeMessageBase(),
      kind: "job.dispatch",
      job,
    };
    connection.activeJob = job;
    connection.dispatchOnRegister = true;
    connection.replayOnly = false;
    connection.lastEventSequence = 0;
    connection.lastEvidenceSequence = 0;
    this.disconnectedJobs.delete(workerId);
    this.disconnectedDispatchModes.delete(workerId);
    this.disconnectedEventSequences.delete(workerId);
    connection.socket.send(JSON.stringify(message));
    return await ackPromise;
  }

  sendControl(input: {
    workerId: string;
    jobId: string;
    action: RuntimeControlAction;
    controlId?: string;
    gateId?: string | null;
    payload?: Record<string, unknown> | null;
    reason?: string | null;
  }): boolean {
    if (input.action === "cancel") this.invalidateJobToolBridge(input.jobId);
    const connection = this.connections.get(input.workerId);
    if (!connection || connection.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    const message: JobControlMessage = {
      ...createRuntimeMessageBase(),
      kind: "job.control",
      control_id: input.controlId || `control:${input.jobId}:${Date.now().toString(36)}`,
      job_id: input.jobId,
      action: input.action,
      gate_id: input.gateId ?? null,
      payload: input.payload ?? null,
      reason: input.reason ?? null,
    };
    connection.socket.send(JSON.stringify(message));
    return true;
  }

  releaseWorker(workerId: string, reason: string): void {
    this.expectations.delete(workerId);
    const connection = this.connections.get(workerId);
    if (connection?.activeJob) this.invalidateJobToolBridge(connection.activeJob.job_id);
    this.disconnectedJobs.delete(workerId);
    this.disconnectedDispatchModes.delete(workerId);
    this.disconnectedEventSequences.delete(workerId);
    if (connection) {
      // Do not let the close handler re-persist a released job identity.
      connection.activeJob = null;
      connection.activeJobId = null;
      connection.replayOnly = false;
      connection.dispatchOnRegister = false;
    }
    if (connection?.socket.readyState === WebSocket.OPEN) {
      connection.socket.send(
        JSON.stringify({
          ...createRuntimeMessageBase(),
          kind: "worker.release",
          worker_id: workerId,
          reason,
        }),
      );
    }
    const current = getRuntimeWorkerRecord(workerId);
    if (current) {
      current.status = "released";
      current.released_at = nowIso();
      current.active_job_id = null;
      saveRuntimeWorkerRecord(current);
      const runId = typeof current.metadata.run_id === "string" ? current.metadata.run_id : null;
      const nodeRunId = typeof current.metadata.node_run_id === "string" ? current.metadata.node_run_id : null;
      if (runId) {
        appendRunEvent({
          run_id: runId,
          node_run_id: nodeRunId,
          type: "worker.released",
          actor_type: "system",
          actor_id: "worker-hub",
          payload: { worker_id: workerId, reason },
          created_at: current.released_at,
          idempotency_key: `worker.released:${workerId}`,
        });
      }
    }
  }

  getSummary(): RuntimeWorkerHubSummary {
    const records = listRuntimeWorkerRecords();
    return {
      connected_workers: records.filter((record) => record.status === "connected").length,
      busy_workers: records.filter((record) => record.status === "busy").length,
      stale_workers: records.filter((record) => record.status === "stale").length,
      expected_workers: records.filter((record) => record.status === "expected").length,
      worker_ids: [...this.connections.keys()],
    };
  }

  sweepStaleWorkers(now = Date.now()): string[] {
    const staleWorkerIds: string[] = [];
    for (const record of listRuntimeWorkerRecords()) {
      if (record.status !== "connected" && record.status !== "busy") {
        continue;
      }
      const heartbeatAt = Date.parse(record.last_heartbeat_at || record.registered_at || "");
      if (!Number.isFinite(heartbeatAt) || now - heartbeatAt <= RUNTIME_WORKER_STALE_AFTER_MS) {
        continue;
      }
      const previousStatus = record.status;
      record.status = "stale";
      saveRuntimeWorkerRecord(record);
      journalWorkerStatusChange({
        record,
        previousStatus,
        createdAt: nowIso(),
      });
      staleWorkerIds.push(record.worker_id);
      this.connections.get(record.worker_id)?.socket.close(1011, "heartbeat timeout");
      void this.staleHandler(record).catch(() => undefined);
    }
    return staleWorkerIds;
  }

  close(): void {
    if (this.staleTimer) {
      clearInterval(this.staleTimer);
      this.staleTimer = null;
    }
    for (const connection of this.connections.values()) {
      connection.socket.close();
    }
    this.connections.clear();
    this.disconnectedJobs.clear();
    this.disconnectedDispatchModes.clear();
    this.disconnectedEventSequences.clear();
    this.server.close();
  }

  private handleConnection(pathWorkerIdValue: string, socket: WebSocket): void {
    let registered = false;
    let connection: WorkerConnection | null = null;

    socket.on("message", (data) => {
      const run = async () => {
        let message: unknown;
        try {
          message = parseJson(data);
        } catch {
          this.sendProtocolError(socket, "invalid_json", "Runtime message must be valid JSON.");
          return;
        }
        if (!isRuntimeProtocolMessage(message)) {
          this.sendProtocolError(socket, "invalid_protocol", "Unsupported runtime protocol message.");
          return;
        }
        const runtimeMessage = message as WorkerToManagerMessage;
        if (!registered) {
          if (runtimeMessage.kind !== "worker.register") {
            this.sendProtocolError(socket, "registration_required", "Worker must register first.");
            socket.close(1008, "registration required");
            return;
          }
          connection = this.registerWorker(pathWorkerIdValue, socket, runtimeMessage);
          registered = connection !== null;
          return;
        }
        if (connection) {
          await this.handleWorkerMessage(connection, runtimeMessage);
        }
      };

      const activeConnection = connection;
      if (activeConnection) {
        activeConnection.messageChain = activeConnection.messageChain.then(run, run);
      } else {
        void run();
      }
    });

    socket.on("close", () => {
      const current = this.connections.get(pathWorkerIdValue);
      if (current?.socket === socket) {
        this.connections.delete(pathWorkerIdValue);
        if (current.activeJob) {
          this.disconnectedJobs.set(pathWorkerIdValue, current.activeJob);
          this.disconnectedDispatchModes.set(pathWorkerIdValue, current.dispatchOnRegister);
          this.disconnectedEventSequences.set(pathWorkerIdValue, current.lastEventSequence || 0);
        }
      }
      const record = getRuntimeWorkerRecord(pathWorkerIdValue);
      if (record && !record.released_at && record.status !== "released") {
        const previousStatus = record.status;
        record.status = "disconnected";
        record.disconnected_at = nowIso();
        saveRuntimeWorkerRecord(record);
        journalWorkerStatusChange({
          record,
          previousStatus,
          createdAt: record.disconnected_at,
        });
      }
    });
  }

  private registerWorker(
    pathWorkerIdValue: string,
    socket: WebSocket,
    message: WorkerRegisterMessage,
  ): WorkerConnection | null {
    if (message.worker_id !== pathWorkerIdValue) {
      this.sendProtocolError(socket, "worker_id_mismatch", "Worker id does not match URL.");
      socket.close(1008, "worker id mismatch");
      return null;
    }
    const expectation = this.expectations.get(message.worker_id);
    const persisted = getRuntimeWorkerRecord(message.worker_id);
    if (!expectation && persisted?.released_at) {
      this.sendProtocolError(socket, "worker_released", "Runtime worker lease was already released.");
      socket.close(1008, "worker released");
      return null;
    }
    const expectedToken = expectation?.token || deriveRuntimeWorkerToken(message.worker_id);
    if (!expectedToken || message.token !== expectedToken) {
      this.sendProtocolError(socket, "unauthorized", "Runtime worker token is invalid.");
      socket.close(1008, "unauthorized");
      return null;
    }

    const previous = this.connections.get(message.worker_id);
    if (previous && previous.socket !== socket) {
      previous.socket.close(1012, "worker reconnected");
    }
    const recovered = this.recoverPersistedWorkerDispatch(persisted);
    const disconnectedJob = this.disconnectedJobs.get(message.worker_id) || null;
    const activeJob = disconnectedJob || recovered.job;
    const hasDisconnectedJob = Boolean(disconnectedJob);
    // A close caused by an event-handler failure records the in-memory job in
    // `disconnectedJobs` with its original dispatch mode. If an event for that
    // job is still pending in the durable spool, replay must win over the stale
    // disconnected dispatch flag or the job could execute twice. This check is
    // intentionally independent of persisted job metadata: the in-memory
    // recovery path must remain safe even when the job record was not flushed
    // before the socket failed.
    const hasPendingSpoolForActiveJob = activeJob
      ? listPendingRuntimeWorkerSpool(message.worker_id)
        .some((record) => record.job_id === activeJob.job_id)
      : false;
    const dispatchOnRegister = hasPendingSpoolForActiveJob
      ? false
      : recovered.job && !recovered.dispatchOnRegister
      ? false
      : hasDisconnectedJob
        ? this.disconnectedDispatchModes.get(message.worker_id) !== false
        : recovered.dispatchOnRegister;
    const connection: WorkerConnection = {
      workerId: message.worker_id,
      socket,
      activeJob,
      // ConversationTurn jobs use a distinct identity and sequence cursor. A
      // normal RuntimeWorkerJob reconnect must never inherit either value.
      activeTurnJob: null,
      dispatchOnRegister,
      replayOnly: Boolean(activeJob) && !dispatchOnRegister,
      activeJobId: activeJob?.job_id || null,
      lastEventSequence: this.disconnectedEventSequences.get(message.worker_id)
        ?? recovered.lastEventSequence,
      lastEvidenceSequence: latestEvidenceSequence(activeJob),
      lastTurnSequence: 0,
      capabilities: [...message.capabilities],
      messageChain: Promise.resolve(),
    };
    this.connections.set(message.worker_id, connection);
    this.expectations.delete(message.worker_id);

    const timestamp = nowIso();
    const record = saveRuntimeWorkerRecord({
      worker_id: message.worker_id,
      status: "connected",
      version: message.version,
      capabilities: [...message.capabilities],
      supported_harnesses: [...message.supported_harnesses],
      harness_capabilities: { ...message.harness_capabilities },
      active_job_id: connection.activeJobId,
      expected_at: expectation?.expectedAt || null,
      registered_at: timestamp,
      last_heartbeat_at: timestamp,
      disconnected_at: null,
      released_at: null,
      metadata: {
        ...(persisted?.metadata || {}),
        ...message.metadata,
        ...(expectation?.metadata || {}),
        ...(activeJob ? {
          job_id: activeJob.job_id,
          run_id: activeJob.run_id,
          node_run_id: activeJob.node_run_id,
        } : {}),
        ...(recovered.lease ? { lease_id: recovered.lease.lease_id } : {}),
      },
    });
    const runId = typeof record.metadata.run_id === "string" ? record.metadata.run_id : null;
    const nodeRunId = typeof record.metadata.node_run_id === "string" ? record.metadata.node_run_id : null;
    if (runId) {
      appendRunEvent({
        run_id: runId,
        node_run_id: nodeRunId,
        type: "worker.registered",
        actor_type: "system",
        actor_id: "worker-hub",
        payload: {
          worker_id: record.worker_id,
          version: record.version,
          capabilities: record.capabilities,
          supported_harnesses: record.supported_harnesses,
          harness_capabilities: record.harness_capabilities || {},
        },
        created_at: timestamp,
        idempotency_key: `worker.registered:${record.worker_id}`,
      });
    }
    socket.send(
      JSON.stringify({
        ...createRuntimeMessageBase(),
        kind: "worker.registered",
        worker_id: message.worker_id,
        heartbeat_interval_ms: RUNTIME_WORKER_HEARTBEAT_INTERVAL_MS,
        stale_after_ms: RUNTIME_WORKER_STALE_AFTER_MS,
      }),
    );
    if (connection.activeJob && connection.dispatchOnRegister) {
      socket.send(JSON.stringify({
        ...createRuntimeMessageBase(),
        kind: "job.dispatch",
        job: connection.activeJob,
      } satisfies JobDispatchMessage<RuntimeWorkerJob["envelope"]>));
    }
    this.resolveWorkerWaiters(message.worker_id, record);
    return connection;
  }

  private recoverPersistedWorkerDispatch(
    record: RuntimeWorkerRecord | null,
  ): RecoveredWorkerDispatch {
    if (!record) {
      return { job: null, dispatchOnRegister: false, lastEventSequence: 0, lease: null };
    }

    const lease = findActiveWorkerLeaseForWorker(record.worker_id);
    for (const quarantined of listQuarantinedRuntimeWorkerSpool(record.worker_id)) {
      if (!quarantined.run_id || !quarantined.node_run_id) continue;
      const jobRecord = getRuntimeJobRecord(quarantined.run_id, quarantined.job_id);
      const job = jobRecord?.job;
      if (!jobRecord || !job || jobRecord.job_id !== quarantined.job_id || jobRecord.run_id !== quarantined.run_id || jobRecord.node_run_id !== quarantined.node_run_id) continue;
      return {
        job,
        dispatchOnRegister: false,
        lastEventSequence: getRuntimeEventCursor(jobRecord.job_id)?.last_sequence || 0,
        lease,
      };
    }
    // A worker can finish while the WebSocket is down. Its terminal event is
    // then durable in the worker spool even though the RuntimeJob/lease still
    // looks resumable to the Control Plane. Re-dispatching that job would
    // execute the same workspace change twice; replay the terminal envelope
    // first and keep the recovered identity receive-only until the spool is
    // acknowledged.
    for (const pending of listPendingRuntimeWorkerSpool(record.worker_id)) {
      if (!pending.run_id || !pending.node_run_id) continue;
      // Any pending event/evidence for this identity must be replayed before
      // a resumable lease is dispatched. Terminal messages are the most
      // dangerous case, but a handler failure can leave a non-terminal event
      // pending as well; dispatching first would let the job overtake it.
      const jobRecord = getRuntimeJobRecord(pending.run_id, pending.job_id);
      const job = jobRecord?.job;
      const hasPersistedIdentity =
        jobRecord?.worker_id === record.worker_id ||
        record.active_job_id === pending.job_id ||
        record.metadata.job_id === pending.job_id;
      if (
        !jobRecord ||
        !job ||
        !hasPersistedIdentity ||
        (lease && (
          lease.job_id !== pending.job_id ||
          lease.run_id !== pending.run_id ||
          lease.worker_id !== record.worker_id
        )) ||
        jobRecord.job_id !== pending.job_id ||
        jobRecord.run_id !== pending.run_id ||
        jobRecord.node_run_id !== pending.node_run_id ||
        job.job_id !== jobRecord.job_id ||
        job.run_id !== jobRecord.run_id ||
        job.node_run_id !== jobRecord.node_run_id
      ) {
        continue;
      }
      const cursor = getRuntimeEventCursor(jobRecord.job_id);
      return {
        job,
        dispatchOnRegister: false,
        lastEventSequence: cursor?.last_sequence || 0,
        lease,
      };
    }

    // A freshly provisioned Worker is registered before the dispatcher has
    // committed its lease as active. Do not treat a `ready` lease as a
    // process-restart recovery candidate: doing so would auto-dispatch the
    // job during registration and race the explicit dispatch call that
    // follows provisioning. Only an active/stale lease represents a dispatch
    // that was already committed before a disconnect/restart.
    if (lease && ["active", "stale"].includes(lease.status)) {
      const jobRecord = getRuntimeJobRecord(lease.run_id, lease.job_id);
      const job = jobRecord?.job;
      if (
        jobRecord &&
        job &&
        RESUMABLE_RUNTIME_JOB_STATUSES.has(jobRecord.status) &&
        (!jobRecord.worker_id || jobRecord.worker_id === record.worker_id) &&
        (!jobRecord.lease_id || jobRecord.lease_id === lease.lease_id) &&
        lease.worker_id === record.worker_id &&
        lease.node_run_id === jobRecord.node_run_id &&
        job.job_id === jobRecord.job_id &&
        job.run_id === jobRecord.run_id &&
        job.node_run_id === jobRecord.node_run_id
      ) {
        const cursor = getRuntimeEventCursor(jobRecord.job_id);
        return {
          job,
          dispatchOnRegister: true,
          lastEventSequence: cursor?.last_sequence || 0,
          lease,
        };
      }
    }

    for (const pending of listPendingRuntimeWorkerSpool(record.worker_id)) {
      if (!pending.run_id || !pending.node_run_id) continue;
      const jobRecord = getRuntimeJobRecord(pending.run_id, pending.job_id);
      const job = jobRecord?.job;
      const hasPersistedIdentity =
        jobRecord?.worker_id === record.worker_id ||
        record.active_job_id === pending.job_id ||
        record.metadata.job_id === pending.job_id;
      if (
        !jobRecord ||
        !job ||
        !hasPersistedIdentity ||
        (lease && (
          lease.job_id !== pending.job_id ||
          lease.run_id !== pending.run_id ||
          lease.worker_id !== record.worker_id
        )) ||
        jobRecord.job_id !== pending.job_id ||
        jobRecord.run_id !== pending.run_id ||
        jobRecord.node_run_id !== pending.node_run_id ||
        job.job_id !== jobRecord.job_id ||
        job.run_id !== jobRecord.run_id ||
        job.node_run_id !== jobRecord.node_run_id
      ) {
        continue;
      }
      const cursor = getRuntimeEventCursor(jobRecord.job_id);
      return {
        job,
        dispatchOnRegister: false,
        lastEventSequence: cursor?.last_sequence || 0,
        lease,
      };
    }

    return { job: null, dispatchOnRegister: false, lastEventSequence: 0, lease };
  }

  private async handleWorkerMessage(
    connection: WorkerConnection,
    message: WorkerToManagerMessage,
  ): Promise<void> {
    if (message.kind === "worker.tool_request") {
      void this.handleToolRequest(connection, message).catch(() => {});
      return;
    }
    if (message.kind === "worker.heartbeat") {
      const previousActiveJobId = connection.activeJobId;
      const record = getRuntimeWorkerRecord(connection.workerId);
      if (record && !record.released_at && record.status !== "released") {
        const previousStatus = record.status;
        record.last_heartbeat_at = message.sent_at || nowIso();
        record.active_job_id = message.active_job_id;
        record.status = message.active_job_id ? "busy" : "connected";
        saveRuntimeWorkerRecord(record);
        journalWorkerStatusChange({
          record,
          previousStatus,
          createdAt: record.last_heartbeat_at,
        });
      }
      connection.activeJobId = message.active_job_id;
      if (!message.active_job_id && previousActiveJobId) {
        // A recovered dispatch is sent immediately after worker.registered.
        // The worker's first heartbeat is emitted while its message loop has
        // not consumed that dispatch yet, so it legitimately reports no
        // active job. Preserve the restored identity until the dispatch is
        // acknowledged (or the lease is explicitly released) instead of
        // clearing it and rejecting the first replayed evidence as a spoof.
        if (connection.dispatchOnRegister && connection.activeJob) {
          connection.activeJobId = previousActiveJobId;
          return;
        }
        const hasPendingForJob = connection.activeJob
          ? listPendingRuntimeWorkerSpool(connection.workerId)
            .some((record) => record.job_id === connection.activeJob?.job_id)
          : false;
        if (connection.replayOnly || hasPendingForJob) {
          connection.replayOnly = true;
          connection.activeJobId = null;
          return;
        }
        connection.activeJob = null;
        connection.replayOnly = false;
        this.disconnectedJobs.delete(connection.workerId);
        this.disconnectedDispatchModes.delete(connection.workerId);
        this.disconnectedEventSequences.delete(connection.workerId);
      }
      return;
    }
    if (message.kind === "job.ack") {
      const waiter = this.ackWaiters.get(message.job_id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.ackWaiters.delete(message.job_id);
        waiter.resolve(message);
      }
      const record = getRuntimeWorkerRecord(connection.workerId);
      if (
        record &&
        !record.released_at &&
        record.status !== "released" &&
        (message.status === "accepted" || message.status === "duplicate")
      ) {
        const previousStatus = record.status;
        record.status = "busy";
        record.active_job_id = message.job_id;
        saveRuntimeWorkerRecord(record);
        journalWorkerStatusChange({
          record,
          previousStatus,
          createdAt: message.sent_at || nowIso(),
        });
      }
      if (message.status === "accepted" || message.status === "duplicate") {
        connection.activeJobId = message.job_id;
      } else {
        connection.activeJob = null;
      }
      return;
    }
    if (message.kind === "job.control_ack") {
      this.recordControlAck(connection, message);
      return;
    }
    if (message.kind === "worker.event") {
      const event = message.event;
      if (!matchesEventDispatchIdentity({
        connectionWorkerId: connection.workerId,
        messageWorkerId: message.worker_id,
        activeJob: connection.activeJob,
        event,
      })) {
        this.sendProtocolError(
          connection.socket,
          "event_identity_mismatch",
          "Worker event does not match the active dispatch identity.",
        );
        return;
      }
      const existing = getRuntimeWorkerSpoolRecord(message.message_id);
      if (existing?.status === "quarantined") {
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "rejected", "spool_quarantined");
        this.sendProtocolError(connection.socket, "spool_quarantined", "Worker message was quarantined after repeated handler failures.");
        connection.socket.close(1012, "spool quarantined");
        return;
      }
      if (existing?.acknowledged_at) {
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "duplicate", null);
        this.finishReplayOnlyIfDrained(connection);
        return;
      }
      const previousSequence = connection.lastEventSequence;
      if (event.sequence > previousSequence + 1) {
        saveRuntimeWorkerSpoolRecord({
          schema_version: 1,
          message_id: message.message_id,
          worker_id: connection.workerId,
          kind: message.kind,
          job_id: event.job_id,
          run_id: event.run_id,
          node_run_id: event.node_run_id,
          sequence: event.sequence,
          payload: event,
          created_at: message.sent_at,
          attempts: existing?.attempts || 0,
          acknowledged_at: null,
          replayed_at: existing?.replayed_at || null,
        });
        recordRuntimeWorkerSpoolAttempt(message.message_id, {
          replayed: (existing?.attempts || 0) > 0,
        });
        this.sendProtocolError(
          connection.socket,
          "event_sequence_gap",
          `Worker event sequence jumped from ${previousSequence} to ${event.sequence}.`,
        );
        // The worker persists every event before attempting to send it. Force
        // a reconnect so its local spool is replayed in sequence and fills
        // the missing event before this one is accepted.
        connection.socket.close(1012, "event sequence gap");
        return;
      }
      saveRuntimeWorkerSpoolRecord({
        schema_version: 1,
        message_id: message.message_id,
        worker_id: connection.workerId,
        kind: message.kind,
        job_id: event.job_id,
        run_id: event.run_id,
        node_run_id: event.node_run_id,
        sequence: event.sequence,
        payload: event,
        created_at: message.sent_at,
        attempts: existing?.attempts || 0,
        acknowledged_at: null,
        replayed_at: existing?.replayed_at || null,
      });
      recordRuntimeWorkerSpoolAttempt(message.message_id, {
        replayed: (existing?.attempts || 0) > 0,
      });
      try {
        await this.eventHandler(message.event);
        connection.lastEventSequence = Math.max(previousSequence, event.sequence);
        acknowledgeRuntimeWorkerSpoolRecord(message.message_id);
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "durable", null);
        if (isTerminalWorkerEventKind(event.kind)) {
          this.invalidateJobToolBridge(event.job_id);
          await new Promise<void>((resolve) => setImmediate(resolve));
          await this.terminalEventHandler(event);
        }
      } catch (error) {
        const failedRecord = recordRuntimeWorkerSpoolFailure(message.message_id, error);
        this.sendProtocolError(
          connection.socket,
          failedRecord?.status === "quarantined" ? "spool_quarantined" : "event_handler_failed",
          error instanceof Error ? error.message : "Worker event handling failed.",
        );
        connection.socket.close(1012, failedRecord?.status === "quarantined" ? "spool quarantined" : "event handler failed");
      }
      this.finishReplayOnlyIfDrained(connection);
      return;
    }
    if (message.kind === "worker.evidence") {
      const evidence = message.evidence;
      const activeJob = connection.activeJob;
      if (!matchesEvidenceDispatchIdentity({
        connectionWorkerId: connection.workerId,
        messageWorkerId: message.worker_id,
        activeJob,
        evidence,
      })) {
        this.sendProtocolError(
          connection.socket,
          "evidence_identity_mismatch",
          "Worker evidence does not match the active dispatch identity.",
        );
        return;
      }
      const existing = getRuntimeWorkerSpoolRecord(message.message_id);
      if (existing?.status === "quarantined") {
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "rejected", "spool_quarantined");
        this.sendProtocolError(connection.socket, "spool_quarantined", "Worker message was quarantined after repeated handler failures.");
        connection.socket.close(1012, "spool quarantined");
        return;
      }
      if (existing?.acknowledged_at) {
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "duplicate", null);
        this.finishReplayOnlyIfDrained(connection);
        return;
      }
      const previousSequence = connection.lastEvidenceSequence;
      if (typeof evidence.sequence === "number" && evidence.sequence > previousSequence + 1) {
        saveRuntimeWorkerSpoolRecord({
          schema_version: 1,
          message_id: message.message_id,
          worker_id: connection.workerId,
          kind: message.kind,
          job_id: evidence.job_id,
          run_id: evidence.run_id,
          node_run_id: evidence.node_run_id,
          sequence: evidence.sequence,
          payload: evidence,
          created_at: message.sent_at,
          attempts: existing?.attempts || 0,
          acknowledged_at: null,
          replayed_at: existing?.replayed_at || null,
        });
        recordRuntimeWorkerSpoolAttempt(message.message_id, {
          replayed: (existing?.attempts || 0) > 0,
        });
        this.sendProtocolError(
          connection.socket,
          "evidence_sequence_gap",
          `Worker evidence sequence jumped from ${previousSequence} to ${evidence.sequence}.`,
        );
        connection.socket.close(1012, "evidence sequence gap");
        return;
      }
      saveRuntimeWorkerSpoolRecord({
        schema_version: 1,
        message_id: message.message_id,
        worker_id: connection.workerId,
        kind: message.kind,
        job_id: evidence.job_id,
        run_id: evidence.run_id,
        node_run_id: evidence.node_run_id,
        sequence: evidence.sequence || null,
        payload: evidence,
        created_at: message.sent_at,
        attempts: existing?.attempts || 0,
        acknowledged_at: null,
        replayed_at: existing?.replayed_at || null,
      });
      recordRuntimeWorkerSpoolAttempt(message.message_id, {
        replayed: (existing?.attempts || 0) > 0,
      });
      try {
        await this.evidenceHandler(evidence);
        // This projection must survive a disconnected turn listener and a
        // manager restart. Never ACK the spool until both durable logs exist.
        const assignedJob = getRuntimeJobRecord(evidence.run_id, evidence.job_id)?.job || connection.activeJob;
        if (assignedJob) projectRuntimeWorkerJobEvidenceToConversation(assignedJob, evidence);
        for (const listener of this.evidenceListeners) {
          await listener(evidence);
        }
        if (typeof evidence.sequence === "number") {
          connection.lastEvidenceSequence = Math.max(previousSequence, evidence.sequence);
        }
        acknowledgeRuntimeWorkerSpoolRecord(message.message_id);
        this.sendWorkerMessageAck(connection, message.message_id, message.kind, "durable", null);
        this.finishReplayOnlyIfDrained(connection);
      } catch (error) {
        const failedRecord = recordRuntimeWorkerSpoolFailure(message.message_id, error);
        this.sendProtocolError(
          connection.socket,
          failedRecord?.status === "quarantined" ? "spool_quarantined" : "invalid_evidence",
          error instanceof Error ? error.message : "Worker evidence validation failed.",
        );
        connection.socket.close(1012, failedRecord?.status === "quarantined" ? "spool quarantined" : "evidence handler failed");
      }
      return;
    }
    if (message.kind === "worker.register") {
      this.sendProtocolError(connection.socket, "already_registered", "Worker is already registered.");
    }
  }

  private sendWorkerMessageAck(
    connection: WorkerConnection,
    messageId: string,
    originalKind: "worker.event" | "worker.evidence",
    status: "durable" | "duplicate" | "rejected",
    reason: string | null,
  ): void {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    connection.socket.send(JSON.stringify({
      ...createRuntimeMessageBase(),
      kind: "worker.message_ack",
      worker_id: connection.workerId,
      acknowledged_message_id: messageId,
      original_kind: originalKind,
      status,
      reason,
    }));
  }

  private finishReplayOnlyIfDrained(connection: WorkerConnection): void {
    if (!connection.replayOnly || !connection.activeJob || connection.activeJobId) {
      return;
    }
    const hasPendingForJob = listPendingRuntimeWorkerSpool(connection.workerId)
      .some((record) => record.job_id === connection.activeJob?.job_id);
    if (hasPendingForJob) return;
    connection.activeJob = null;
    connection.replayOnly = false;
    this.disconnectedJobs.delete(connection.workerId);
    this.disconnectedDispatchModes.delete(connection.workerId);
    this.disconnectedEventSequences.delete(connection.workerId);
  }

  private recordControlAck(connection: WorkerConnection, message: JobControlAckMessage): void {
    const job = connection.activeJob;
    if (!job || job.job_id !== message.job_id || message.worker_id !== connection.workerId) {
      this.sendProtocolError(
        connection.socket,
        "control_ack_identity_mismatch",
        "Worker control acknowledgement does not match the active dispatch identity.",
      );
      return;
    }
    appendRunEvent({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      type: message.status === "applied" ? "job.control_applied" : "job.control_rejected",
      actor_type: "agent",
      actor_id: `runtime-worker:${connection.workerId}`,
      payload: {
        control_id: message.control_id,
        job_id: message.job_id,
        action: message.action,
        gate_id: message.gate_id,
        status: message.status,
        reason: message.reason,
      },
      created_at: message.sent_at || nowIso(),
      idempotency_key: `job.control_ack:${message.control_id}`,
    });
    if (message.gate_id) {
      const gate = getRuntimeHumanGate(job.run_id, message.gate_id);
      if (gate && gate.job_id === message.job_id) {
        if (message.status === "applied") {
          gate.status = message.action === "resume" ? "resumed" : "cancelled";
          gate.resolved_at = message.sent_at || nowIso();
          gate.last_error = null;
        } else {
          gate.status = "suspended";
          gate.last_error = message.reason || "Runtime Worker rejected human-gate control.";
        }
        gate.control_id = message.control_id;
        saveRuntimeHumanGate(gate);
      }
    }
  }

  private sendProtocolError(socket: WebSocket, code: string, message: string): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    socket.send(
      JSON.stringify({
        ...createRuntimeMessageBase(),
        kind: "protocol.error",
        code,
        message,
        related_message_id: null,
      }),
    );
  }

  private resolveWorkerWaiters(workerId: string, record: RuntimeWorkerRecord): void {
    const waiters = this.workerWaiters.get(workerId);
    if (!waiters) {
      return;
    }
    this.workerWaiters.delete(workerId);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(record);
    }
  }

  private removeWorkerWaiter(workerId: string, waiter: WorkerWaiter): void {
    const waiters = this.workerWaiters.get(workerId);
    waiters?.delete(waiter);
    if (waiters?.size === 0) {
      this.workerWaiters.delete(workerId);
    }
  }

  private resetPersistedConnectionState(): void {
    const disconnectedAt = nowIso();
    for (const record of listRuntimeWorkerRecords()) {
      if (!["expected", "connected", "busy", "stale"].includes(record.status)) {
        continue;
      }
      const previousStatus = record.status;
      const recovered = this.recoverPersistedWorkerDispatch(record);
      record.status = "disconnected";
      record.active_job_id = recovered.job?.job_id || null;
      record.disconnected_at = disconnectedAt;
      saveRuntimeWorkerRecord(record);
      journalWorkerStatusChange({ record, previousStatus, createdAt: disconnectedAt });
    }
  }
}

export function runtimeWorkerWebSocketUrl(baseUrl: string, workerId: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = `/ws/runtime-workers/${encodeURIComponent(workerId)}`;
  url.search = "";
  return url.toString();
}

export { RUNTIME_PROTOCOL_VERSION };
