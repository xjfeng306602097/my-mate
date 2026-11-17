import { randomUUID } from "node:crypto";

import { installWorkflowRuntimeSchema } from "./schema.js";

/** Minimal structural types keep this preparation slice independent of the DB core. */
export interface WorkflowSqlStatement {
  run(...parameters: unknown[]): { changes?: number | bigint };
  get(...parameters: unknown[]): Record<string, unknown> | undefined;
  all(...parameters: unknown[]): Array<Record<string, unknown>>;
}

export interface WorkflowSqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): WorkflowSqlStatement;
}

export class WorkflowInvariantError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowInvariantError";
    this.code = code;
  }
}

export interface WorkflowRunInput {
  workflowRunId: string;
  workspaceId: string;
  status: string;
  revision?: number;
  sessionId?: string | null;
  metadata?: unknown;
  createdAt?: string;
}

export interface AgentDagInput {
  dagId: string;
  workflowRunId: string;
  workspaceId: string;
  status: string;
  revision: number;
  state?: unknown;
  createdAt?: string;
}

export interface AgentDagNodeInput {
  dagId: string;
  nodeId: string;
  ordinal: number;
  status: string;
  agentBindingSnapshotId?: string | null;
  input?: unknown;
  createdAt?: string;
}

export interface AgentDagEdgeInput {
  dagId: string;
  fromNodeId: string;
  toNodeId: string;
  edgeKind: string;
  joinPolicy?: string | null;
  condition?: unknown;
  createdAt?: string;
}

export interface AgentDagEventInput {
  eventId?: string;
  dagId: string;
  nodeId: string;
  stateRevision: number;
  type: string;
  payload: unknown;
  idempotencyKey: string;
  createdAt?: string;
  fence?: { leaseId: string; fencingToken: number };
}

export interface AgentRunInput {
  agentRunId: string;
  workflowRunId?: string | null;
  dagId?: string | null;
  nodeId?: string | null;
  workspaceId: string;
  kind: string;
  status: string;
  attempt: number;
  parentAgentRunId?: string | null;
  bindingSnapshotId?: string | null;
  metadata?: unknown;
  createdAt?: string;
}

export interface AgentDagExecutionLeaseInput {
  leaseId?: string;
  workspaceId: string;
  dagId: string;
  ownerId: string;
  ttlMs: number;
  acquiredAt?: string;
}

export interface AgentDagEvidenceInput {
  evidenceId?: string;
  workspaceId: string;
  dagId: string;
  nodeId: string;
  kind: "input" | "output";
  captureStatus: "captured" | "externalized";
  contentDigest: string;
  contentRef?: string | null;
  serializedValue: string;
  inlineValue?: unknown;
  sizeBytes: number;
  redactionStatus: "not_required" | "redacted" | "blocked";
  capturedAt?: string;
}

export interface NodeRunInput {
  nodeRunId: string;
  workflowRunId: string;
  dagId: string;
  nodeId: string;
  attempt: number;
  status: string;
  metadata?: unknown;
  createdAt?: string;
}

export interface RuntimeJobInput {
  jobId: string;
  nodeRunId: string;
  workflowRunId: string;
  dagId: string;
  nodeId: string;
  dispatchSequence: number;
  status: string;
  providerRequestId?: string | null;
  externalIdempotencyKey?: string | null;
  payload?: unknown;
  createdAt?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function json(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function requireText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new WorkflowInvariantError("invalid_input", `${field} must be a non-empty string.`);
  return normalized;
}

function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function withTransaction<T>(database: WorkflowSqlDatabase, action: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* transaction may already have been rolled back */ }
    throw error;
  }
}

/**
 * Repository for the new tables only.  It intentionally does not know about
 * JSON-backed stores, state reducers, HTTP routes, or live runners.
 */
export class WorkflowRuntimeRepository {
  constructor(private readonly database: WorkflowSqlDatabase) {
    installWorkflowRuntimeSchema(database);
  }

  transaction<T>(action: () => T): T {
    return withTransaction(this.database, action);
  }

  createWorkflowRun(input: WorkflowRunInput): void {
    const timestamp = input.createdAt || nowIso();
    this.database.prepare(`
      INSERT INTO relational_workflow_runs
        (workflow_run_id, workspace_id, session_id, status, revision, created_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requireText(input.workflowRunId, "workflowRunId"), requireText(input.workspaceId, "workspaceId"),
      input.sessionId || null, requireText(input.status, "status"), Math.max(1, Math.floor(input.revision || 1)),
      timestamp, timestamp, json(input.metadata),
    );
  }

  createDag(input: AgentDagInput): void {
    const timestamp = input.createdAt || nowIso();
    this.database.prepare(`
      INSERT INTO relational_agent_dags
        (dag_id, workflow_run_id, workspace_id, status, revision, state_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requireText(input.dagId, "dagId"), requireText(input.workflowRunId, "workflowRunId"),
      requireText(input.workspaceId, "workspaceId"), requireText(input.status, "status"),
      Math.max(1, Math.floor(input.revision)), json(input.state), timestamp, timestamp,
    );
  }

  addDagNode(input: AgentDagNodeInput): void {
    const timestamp = input.createdAt || nowIso();
    this.database.prepare(`
      INSERT INTO relational_agent_dag_nodes
        (dag_id, node_id, ordinal, status, agent_binding_snapshot_id, input_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requireText(input.dagId, "dagId"), requireText(input.nodeId, "nodeId"), input.ordinal,
      requireText(input.status, "status"), input.agentBindingSnapshotId || null, json(input.input), timestamp, timestamp,
    );
  }

  addDagEdge(input: AgentDagEdgeInput): void {
    this.database.prepare(`
      INSERT INTO relational_agent_dag_edges
        (dag_id, from_node_id, to_node_id, edge_kind, join_policy, condition_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      requireText(input.dagId, "dagId"), requireText(input.fromNodeId, "fromNodeId"),
      requireText(input.toNodeId, "toNodeId"), requireText(input.edgeKind, "edgeKind"),
      input.joinPolicy || null, input.condition === undefined ? null : json(input.condition), input.createdAt || nowIso(),
    );
  }

  /** Acquires a monotonically fenced lease. Returns null when a live owner exists. */
  acquireDagNodeLease(input: {
    leaseId?: string;
    dagId: string;
    nodeId: string;
    ownerId: string;
    expiresAt: string;
    acquiredAt?: string;
  }): { leaseId: string; generation: number; fencingToken: number } | null {
    return this.transaction(() => {
      const dagId = requireText(input.dagId, "dagId");
      const nodeId = requireText(input.nodeId, "nodeId");
      const current = this.database.prepare(`
        SELECT lease_id, expires_at FROM relational_agent_dag_leases
        WHERE dag_id = ? AND node_id = ? AND status = 'active'
      `).get(dagId, nodeId);
      if (current && Date.parse(String(current.expires_at)) > Date.now()) return null;
      if (current) {
        this.database.prepare(`
          UPDATE relational_agent_dag_leases SET status = 'expired', released_at = ?
          WHERE lease_id = ? AND status = 'active'
        `).run(nowIso(), current.lease_id);
      }
      const previous = this.database.prepare(`
        SELECT COALESCE(MAX(generation), 0) AS generation, COALESCE(MAX(fencing_token), 0) AS fencing_token
        FROM relational_agent_dag_leases WHERE dag_id = ? AND node_id = ?
      `).get(dagId, nodeId)!;
      const generation = asNumber(previous.generation) + 1;
      const fencingToken = asNumber(previous.fencing_token) + 1;
      const timestamp = input.acquiredAt || nowIso();
      const leaseId = input.leaseId || `dag_lease_${randomUUID()}`;
      this.database.prepare(`
        INSERT INTO relational_agent_dag_leases
          (lease_id, dag_id, node_id, generation, fencing_token, owner_id, status, acquired_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
      `).run(leaseId, dagId, nodeId, generation, fencingToken, requireText(input.ownerId, "ownerId"), timestamp, timestamp, input.expiresAt);
      return { leaseId, generation, fencingToken };
    });
  }

  releaseDagNodeLease(input: { leaseId: string; dagId: string; nodeId: string; fencingToken: number; releasedAt?: string }): boolean {
    const result = this.database.prepare(`
      UPDATE relational_agent_dag_leases SET status = 'released', released_at = ?, heartbeat_at = ?
      WHERE lease_id = ? AND dag_id = ? AND node_id = ? AND fencing_token = ? AND status = 'active'
    `).run(input.releasedAt || nowIso(), input.releasedAt || nowIso(), input.leaseId, input.dagId, input.nodeId, input.fencingToken);
    return asNumber(result.changes || 0) === 1;
  }

  /** Acquires the production DAG-scoped execution lease (distinct from node leases). */
  acquireDagExecutionLease(input: AgentDagExecutionLeaseInput): { leaseId: string; fencingToken: number; expiresAt: string } | null {
    return this.transaction(() => {
      const dagId = requireText(input.dagId, "dagId");
      const current = this.database.prepare(`
        SELECT lease_id, expires_at FROM relational_agent_dag_execution_leases
        WHERE dag_id = ? AND status = 'active'
      `).get(dagId);
      if (current && Date.parse(String(current.expires_at)) > Date.now()) return null;
      if (current) {
        this.database.prepare(`
          UPDATE relational_agent_dag_execution_leases SET status = 'released', expires_at = ?, heartbeat_at = ?
          WHERE lease_id = ? AND status = 'active'
        `).run(nowIso(), nowIso(), current.lease_id);
      }
      const previous = this.database.prepare(`
        SELECT COALESCE(MAX(fencing_token), 0) AS fencing_token
        FROM relational_agent_dag_execution_leases WHERE dag_id = ?
      `).get(dagId)!;
      const fencingToken = asNumber(previous.fencing_token) + 1;
      const timestamp = input.acquiredAt || nowIso();
      const leaseId = input.leaseId || `dag_execution_lease_${randomUUID()}`;
      const expiresAt = new Date(Date.parse(timestamp) + Math.max(100, Math.floor(input.ttlMs))).toISOString();
      this.database.prepare(`
        INSERT INTO relational_agent_dag_execution_leases
          (lease_id, workspace_id, dag_id, fencing_token, owner_id, status, acquired_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
      `).run(leaseId, requireText(input.workspaceId, "workspaceId"), dagId, fencingToken, requireText(input.ownerId, "ownerId"), timestamp, timestamp, expiresAt);
      return { leaseId, fencingToken, expiresAt };
    });
  }

  renewDagExecutionLease(input: { leaseId: string; dagId: string; fencingToken: number; ttlMs: number; at?: string }): { expiresAt: string } | null {
    const timestamp = input.at || nowIso();
    const expiresAt = new Date(Date.parse(timestamp) + Math.max(100, Math.floor(input.ttlMs))).toISOString();
    const result = this.database.prepare(`
      UPDATE relational_agent_dag_execution_leases SET heartbeat_at = ?, expires_at = ?
      WHERE lease_id = ? AND dag_id = ? AND fencing_token = ? AND status = 'active'
    `).run(timestamp, expiresAt, input.leaseId, input.dagId, input.fencingToken);
    return asNumber(result.changes || 0) === 1 ? { expiresAt } : null;
  }

  releaseDagExecutionLease(input: { leaseId: string; dagId: string; fencingToken: number; at?: string }): boolean {
    const timestamp = input.at || nowIso();
    const result = this.database.prepare(`
      UPDATE relational_agent_dag_execution_leases SET status = 'released', heartbeat_at = ?, expires_at = ?
      WHERE lease_id = ? AND dag_id = ? AND fencing_token = ? AND status = 'active'
    `).run(timestamp, timestamp, input.leaseId, input.dagId, input.fencingToken);
    return asNumber(result.changes || 0) === 1;
  }

  requestDagExecutionCancellation(input: { leaseId: string; dagId: string; reason: string; at?: string }): boolean {
    const timestamp = input.at || nowIso();
    const result = this.database.prepare(`
      UPDATE relational_agent_dag_execution_leases
      SET cancel_requested_at = COALESCE(cancel_requested_at, ?), cancel_reason = ?
      WHERE lease_id = ? AND dag_id = ? AND status = 'active' AND expires_at > ?
    `).run(timestamp, input.reason.trim().slice(0, 2_000) || "Agent DAG cancellation requested.", input.leaseId, input.dagId, timestamp);
    return asNumber(result.changes || 0) === 1;
  }

  assertDagExecutionLeaseFence(input: { leaseId: string; dagId: string; fencingToken: number; at?: string }): boolean {
    const timestamp = input.at || nowIso();
    return Boolean(this.database.prepare(`
      SELECT 1 FROM relational_agent_dag_execution_leases
      WHERE lease_id = ? AND dag_id = ? AND fencing_token = ? AND status = 'active' AND expires_at > ?
    `).get(input.leaseId, input.dagId, input.fencingToken, timestamp));
  }

  appendDagEvidence(input: AgentDagEvidenceInput): { evidenceId: string; reused: boolean } {
    return this.transaction(() => {
      const existing = this.database.prepare(`
        SELECT evidence_id FROM relational_agent_dag_evidence WHERE dag_id = ? AND content_digest = ?
      `).get(input.dagId, input.contentDigest);
      if (existing) return { evidenceId: String(existing.evidence_id), reused: true };
      const evidenceId = input.evidenceId || `dag_evidence_${randomUUID()}`;
      this.database.prepare(`
        INSERT INTO relational_agent_dag_evidence
          (evidence_id, workspace_id, dag_id, node_id, kind, capture_status, content_digest, content_ref,
           serialized_value, inline_value_json, size_bytes, redaction_status, captured_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        evidenceId, requireText(input.workspaceId, "workspaceId"), requireText(input.dagId, "dagId"), requireText(input.nodeId, "nodeId"),
        input.kind, input.captureStatus, input.contentDigest, input.contentRef || null, input.serializedValue,
        input.inlineValue === undefined ? null : json(input.inlineValue), Math.max(0, Math.floor(input.sizeBytes)), input.redactionStatus,
        input.capturedAt || nowIso(), input.capturedAt || nowIso(),
      );
      return { evidenceId, reused: false };
    });
  }

  getDagEvidence(dagId: string, contentDigest: string): Record<string, unknown> | null {
    return this.database.prepare(`
      SELECT * FROM relational_agent_dag_evidence WHERE dag_id = ? AND content_digest = ?
    `).get(dagId, contentDigest) || null;
  }

  createDagGate(input: {
    gateId: string;
    dagId: string;
    nodeId: string;
    gateType: string;
    idempotencyKey: string;
    requestedAt?: string;
  }): { gateId: string; reused: boolean } {
    return this.transaction(() => {
      const existing = this.database.prepare(`
        SELECT gate_id FROM relational_agent_dag_gates WHERE dag_id = ? AND idempotency_key = ?
      `).get(input.dagId, input.idempotencyKey);
      if (existing) return { gateId: String(existing.gate_id), reused: true };
      this.database.prepare(`
        INSERT INTO relational_agent_dag_gates
          (gate_id, dag_id, node_id, gate_type, status, idempotency_key, requested_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        requireText(input.gateId, "gateId"), requireText(input.dagId, "dagId"), requireText(input.nodeId, "nodeId"),
        requireText(input.gateType, "gateType"), requireText(input.idempotencyKey, "idempotencyKey"), input.requestedAt || nowIso(),
      );
      return { gateId: input.gateId, reused: false };
    });
  }

  resolveDagGate(input: {
    gateId: string;
    decision: "approved" | "rejected" | "cancelled";
    resolvedBy: string;
    decisionPayload?: unknown;
    resolvedAt?: string;
  }): boolean {
    const timestamp = input.resolvedAt || nowIso();
    const result = this.database.prepare(`
      UPDATE relational_agent_dag_gates
      SET status = ?, decision_json = ?, resolved_by = ?, resolved_at = ?
      WHERE gate_id = ? AND status = 'pending'
    `).run(input.decision, json(input.decisionPayload), requireText(input.resolvedBy, "resolvedBy"), timestamp, input.gateId);
    return asNumber(result.changes || 0) === 1;
  }

  appendDagEvent(input: AgentDagEventInput): { eventId: string; sequence: number; reused: boolean } {
    return this.transaction(() => {
      const dagId = requireText(input.dagId, "dagId");
      const idempotencyKey = requireText(input.idempotencyKey, "idempotencyKey");
      const replay = this.database.prepare(`
        SELECT event_id, sequence FROM relational_agent_dag_events WHERE dag_id = ? AND idempotency_key = ?
      `).get(dagId, idempotencyKey);
      if (replay) return { eventId: String(replay.event_id), sequence: asNumber(replay.sequence), reused: true };
      if (input.fence && !this.hasActiveDagFence(dagId, input.nodeId, input.fence)) {
        throw new WorkflowInvariantError("dag_lease_fenced", "DAG event write was fenced by a newer lease owner.");
      }
      const cursor = this.database.prepare(`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM relational_agent_dag_events WHERE dag_id = ?
      `).get(dagId)!;
      const sequence = asNumber(cursor.sequence) + 1;
      const eventId = input.eventId || `dag_event_${randomUUID()}`;
      this.database.prepare(`
        INSERT INTO relational_agent_dag_events
          (event_id, dag_id, node_id, sequence, state_revision, type, payload_json, idempotency_key, lease_id, fencing_token, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId, dagId, requireText(input.nodeId, "nodeId"), sequence, Math.max(0, Math.floor(input.stateRevision)),
        requireText(input.type, "type"), json(input.payload), idempotencyKey,
        input.fence?.leaseId || null, input.fence?.fencingToken || null, input.createdAt || nowIso(),
      );
      return { eventId, sequence, reused: false };
    });
  }

  createAgentRun(input: AgentRunInput): void {
    this.database.prepare(`
      INSERT INTO relational_agent_runs
        (agent_run_id, workflow_run_id, dag_id, node_id, workspace_id, parent_agent_run_id, attempt, kind, status, binding_snapshot_id, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requireText(input.agentRunId, "agentRunId"), input.workflowRunId || null, input.dagId || null, input.nodeId || null,
      requireText(input.workspaceId, "workspaceId"), input.parentAgentRunId || null, Math.max(1, Math.floor(input.attempt)),
      requireText(input.kind, "kind"), requireText(input.status, "status"), input.bindingSnapshotId || null,
      json(input.metadata), input.createdAt || nowIso(),
    );
  }

  appendAgentRunEvent(input: { eventId?: string; agentRunId: string; type: string; payload: unknown; idempotencyKey: string; createdAt?: string }): { eventId: string; sequence: number; reused: boolean } {
    return this.transaction(() => {
      const agentRunId = requireText(input.agentRunId, "agentRunId");
      const existing = this.database.prepare(`
        SELECT event_id, sequence FROM relational_agent_run_events WHERE agent_run_id = ? AND idempotency_key = ?
      `).get(agentRunId, requireText(input.idempotencyKey, "idempotencyKey"));
      if (existing) return { eventId: String(existing.event_id), sequence: asNumber(existing.sequence), reused: true };
      const sequence = asNumber(this.database.prepare(`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM relational_agent_run_events WHERE agent_run_id = ?
      `).get(agentRunId)!.sequence) + 1;
      const eventId = input.eventId || `agent_run_event_${randomUUID()}`;
      this.database.prepare(`
        INSERT INTO relational_agent_run_events (event_id, agent_run_id, sequence, type, payload_json, idempotency_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(eventId, agentRunId, sequence, requireText(input.type, "type"), json(input.payload), input.idempotencyKey, input.createdAt || nowIso());
      return { eventId, sequence, reused: false };
    });
  }

  createNodeRun(input: NodeRunInput): void {
    this.database.prepare(`
      INSERT INTO relational_node_runs
        (node_run_id, workflow_run_id, dag_id, node_id, attempt, status, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.nodeRunId, input.workflowRunId, input.dagId, input.nodeId, Math.max(1, Math.floor(input.attempt)), input.status, json(input.metadata), input.createdAt || nowIso());
  }

  registerRuntimeWorker(input: { workerId: string; status: string; capacity: number; metadata?: unknown; at?: string }): void {
    const timestamp = input.at || nowIso();
    this.database.prepare(`
      INSERT INTO relational_runtime_workers (worker_id, status, capacity, last_heartbeat_at, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET status = excluded.status, capacity = excluded.capacity,
        last_heartbeat_at = excluded.last_heartbeat_at, metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
    `).run(input.workerId, input.status, Math.max(0, Math.floor(input.capacity)), timestamp, json(input.metadata), timestamp, timestamp);
  }

  createRuntimeJob(input: RuntimeJobInput): void {
    this.database.prepare(`
      INSERT INTO relational_runtime_jobs
        (job_id, node_run_id, workflow_run_id, dag_id, node_id, dispatch_sequence, status, provider_request_id, external_idempotency_key, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.jobId, input.nodeRunId, input.workflowRunId, input.dagId, input.nodeId,
      Math.max(1, Math.floor(input.dispatchSequence)), input.status, input.providerRequestId || null,
      input.externalIdempotencyKey || null, json(input.payload), input.createdAt || nowIso(),
    );
  }

  acquireWorkerLease(input: { leaseId?: string; jobId: string; workerId: string; expiresAt: string; acquiredAt?: string }): { leaseId: string; generation: number; fencingToken: number } | null {
    return this.transaction(() => {
      const current = this.database.prepare("SELECT lease_id, expires_at FROM relational_worker_leases WHERE job_id = ? AND status = 'active'").get(input.jobId);
      if (current && Date.parse(String(current.expires_at)) > Date.now()) return null;
      if (current) this.database.prepare("UPDATE relational_worker_leases SET status = 'expired', released_at = ? WHERE lease_id = ?").run(nowIso(), current.lease_id);
      const previous = this.database.prepare("SELECT COALESCE(MAX(generation), 0) AS generation, COALESCE(MAX(fencing_token), 0) AS fencing_token FROM relational_worker_leases WHERE job_id = ?").get(input.jobId)!;
      const generation = asNumber(previous.generation) + 1;
      const fencingToken = asNumber(previous.fencing_token) + 1;
      const leaseId = input.leaseId || `worker_lease_${randomUUID()}`;
      const timestamp = input.acquiredAt || nowIso();
      this.database.prepare(`
        INSERT INTO relational_worker_leases (lease_id, job_id, worker_id, generation, fencing_token, status, acquired_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
      `).run(leaseId, input.jobId, input.workerId, generation, fencingToken, timestamp, timestamp, input.expiresAt);
      return { leaseId, generation, fencingToken };
    });
  }

  releaseWorkerLease(input: { leaseId: string; jobId: string; fencingToken: number; releasedAt?: string }): boolean {
    const timestamp = input.releasedAt || nowIso();
    const result = this.database.prepare(`
      UPDATE relational_worker_leases SET status = 'released', released_at = ?, heartbeat_at = ?
      WHERE lease_id = ? AND job_id = ? AND fencing_token = ? AND status = 'active'
    `).run(timestamp, timestamp, input.leaseId, input.jobId, input.fencingToken);
    return asNumber(result.changes || 0) === 1;
  }

  appendWorkerEvidence(input: { evidenceId?: string; jobId: string; agentRunId?: string | null; kind: string; digest?: string | null; payload?: unknown; idempotencyKey: string; createdAt?: string }): { evidenceId: string; reused: boolean } {
    return this.transaction(() => {
      const existing = this.database.prepare("SELECT evidence_id FROM relational_worker_evidence WHERE job_id = ? AND idempotency_key = ?").get(input.jobId, input.idempotencyKey);
      if (existing) return { evidenceId: String(existing.evidence_id), reused: true };
      const evidenceId = input.evidenceId || `evidence_${randomUUID()}`;
      this.database.prepare(`
        INSERT INTO relational_worker_evidence (evidence_id, job_id, agent_run_id, kind, digest, payload_json, idempotency_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(evidenceId, input.jobId, input.agentRunId || null, input.kind, input.digest || null, json(input.payload), input.idempotencyKey, input.createdAt || nowIso());
      return { evidenceId, reused: false };
    });
  }

  recordRuntimeSourceEvent(input: { cursorId?: string; jobId: string; sourceKind: string; sourceEventId: string; sourceSequence?: number | null; payloadDigest?: string | null; receivedAt?: string }): boolean {
    const result = this.database.prepare(`
      INSERT INTO relational_runtime_event_cursors
        (cursor_id, job_id, source_kind, source_event_id, source_sequence, received_at, payload_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id, source_kind, source_event_id) DO NOTHING
    `).run(input.cursorId || `runtime_cursor_${randomUUID()}`, input.jobId, input.sourceKind, input.sourceEventId, input.sourceSequence || null, input.receivedAt || nowIso(), input.payloadDigest || null);
    return asNumber(result.changes || 0) === 1;
  }

  createRuntimeHumanGate(input: {
    gateId: string;
    jobId?: string | null;
    nodeRunId?: string | null;
    requestedAt?: string;
  }): void {
    if (!input.jobId && !input.nodeRunId) {
      throw new WorkflowInvariantError("invalid_input", "A runtime human gate must target a job or node run.");
    }
    this.database.prepare(`
      INSERT INTO relational_runtime_human_gates (gate_id, job_id, node_run_id, status, requested_at)
      VALUES (?, ?, ?, 'pending', ?)
    `).run(input.gateId, input.jobId || null, input.nodeRunId || null, input.requestedAt || nowIso());
  }

  resolveRuntimeHumanGate(input: {
    gateId: string;
    decision: "approved" | "rejected" | "cancelled";
    resolvedBy: string;
    decisionPayload?: unknown;
    resolvedAt?: string;
  }): boolean {
    const timestamp = input.resolvedAt || nowIso();
    const result = this.database.prepare(`
      UPDATE relational_runtime_human_gates
      SET status = ?, decision_json = ?, resolved_by = ?, resolved_at = ?
      WHERE gate_id = ? AND status = 'pending'
    `).run(input.decision, json(input.decisionPayload), requireText(input.resolvedBy, "resolvedBy"), timestamp, input.gateId);
    return asNumber(result.changes || 0) === 1;
  }

  /** Cross-row state checks that SQLite FKs cannot express without hidden triggers. */
  assertDagCanBecomeTerminal(dagId: string): void {
    const active = this.database.prepare(`
      SELECT lease_id FROM relational_agent_dag_leases WHERE dag_id = ? AND status = 'active'
    `).get(dagId);
    if (active) throw new WorkflowInvariantError("dag_has_active_lease", "A terminal DAG cannot retain an active node lease.");
  }

  listDagEvents(dagId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM relational_agent_dag_events WHERE dag_id = ? ORDER BY sequence ASC").all(dagId);
  }

  private hasActiveDagFence(dagId: string, nodeId: string, fence: { leaseId: string; fencingToken: number }): boolean {
    return Boolean(this.database.prepare(`
      SELECT 1 FROM relational_agent_dag_leases
      WHERE dag_id = ? AND node_id = ? AND lease_id = ? AND fencing_token = ? AND status = 'active' AND expires_at > ?
    `).get(dagId, nodeId, fence.leaseId, fence.fencingToken, nowIso()));
  }
}
