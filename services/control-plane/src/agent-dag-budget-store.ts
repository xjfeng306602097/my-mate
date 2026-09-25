import { randomUUID } from "node:crypto";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";
import { installWorkflowAgentDagBudgetReservationSchema } from "./relational/workflow/schema.js";

export type AgentDagBudgetReservationStatus = "reserved" | "committed" | "released" | "expired";

export interface AgentDagBudgetVector {
  agent_runs: number;
  tool_rounds: number;
  runtime_seconds: number;
  tokens: number;
}

export interface AgentDagBudgetReservation {
  reservation_id: string;
  workspace_id: string;
  dag_id: string;
  owner_id: string;
  idempotency_key: string;
  node_id: string | null;
  execution_generation: number | null;
  claimed_at: string | null;
  dispatched_at: string | null;
  dispatch_binding: AgentDagDispatchBinding | null;
  status: AgentDagBudgetReservationStatus;
  reserved: AgentDagBudgetVector;
  actual: AgentDagBudgetVector | null;
  created_at: string;
  expires_at: string;
  committed_at: string | null;
  released_at: string | null;
  release_reason: string | null;
}

/** One immutable identity spanning admission, the child Session, and dispatch. */
export interface AgentDagDispatchBinding {
  reservation_id: string;
  agent_run_id: string;
  child_session_id: string;
  execution_generation: number;
  execution_boundary: string;
  checkpoint_id: string | null;
  runtime_job_id: string | null;
  runtime_run_id: string | null;
  runtime_node_run_id: string | null;
  provider_request_key: string;
}

export interface AgentDagBudgetReservationInput {
  workspaceId: string;
  dagId: string;
  ownerId: string;
  idempotencyKey: string;
  reserved: Partial<AgentDagBudgetVector>;
  /** Consumed counters already persisted on the DAG. */
  usage?: Partial<AgentDagBudgetVector>;
  limits: AgentDagBudgetVector;
  ttlMs?: number;
  now?: string;
  reservationId?: string;
  nodeId?: string;
  executionGeneration?: number;
}

interface BudgetDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...parameters: unknown[]): unknown;
    get(...parameters: unknown[]): unknown;
    all(...parameters: unknown[]): unknown[];
  };
  transaction<T>(callback: () => T): T;
}

function text(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw Object.assign(new Error(`${field} must be a non-empty string.`), { code: "agent_dag_budget_invalid_input" });
  return normalized;
}

function nonNegative(value: unknown): number {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function vector(value: Partial<AgentDagBudgetVector> | null | undefined): AgentDagBudgetVector {
  return {
    agent_runs: nonNegative(value?.agent_runs),
    tool_rounds: nonNegative(value?.tool_rounds),
    runtime_seconds: nonNegative(value?.runtime_seconds),
    tokens: nonNegative(value?.tokens),
  };
}

function asRow(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return asRow(parsed);
  } catch {
    return {};
  }
}

function dispatchBinding(value: unknown): AgentDagDispatchBinding | null {
  const binding = jsonObject(value);
  const required = ["reservation_id", "agent_run_id", "child_session_id", "execution_boundary", "provider_request_key"];
  if (required.some((key) => typeof binding[key] !== "string" || !String(binding[key]).trim()) ||
    !Number.isInteger(binding.execution_generation) || Number(binding.execution_generation) < 1) return null;
  const nullable = (key: string) => binding[key] == null ? null : typeof binding[key] === "string" && binding[key].trim() ? binding[key] as string : null;
  return {
    reservation_id: binding.reservation_id as string, agent_run_id: binding.agent_run_id as string,
    child_session_id: binding.child_session_id as string, execution_generation: Number(binding.execution_generation),
    execution_boundary: binding.execution_boundary as string, checkpoint_id: nullable("checkpoint_id"),
    runtime_job_id: nullable("runtime_job_id"), runtime_run_id: nullable("runtime_run_id"),
    runtime_node_run_id: nullable("runtime_node_run_id"), provider_request_key: binding.provider_request_key as string,
  };
}

/**
 * The relational AgentRun row persists the complete public AgentRun envelope
 * in metadata_json. Older backfill fixtures stored the runtime metadata
 * directly, so recovery must read both shapes without treating a real run as
 * absent after a process restart.
 */
function agentRunRuntimeMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const envelope = jsonObject(row.metadata_json);
  const nested = asRow(envelope.metadata);
  return nested && Object.keys(nested).length ? nested : envelope;
}

function isoNow(value?: string): string {
  const normalized = value || new Date().toISOString();
  if (!Number.isFinite(Date.parse(normalized))) throw Object.assign(new Error("Budget reservation timestamp is invalid."), { code: "agent_dag_budget_invalid_input" });
  return normalized;
}

function rowToReservation(row: Record<string, unknown>): AgentDagBudgetReservation {
  const actualPresent = row.actual_agent_runs !== null && row.actual_agent_runs !== undefined;
  return {
    reservation_id: String(row.reservation_id),
    workspace_id: String(row.workspace_id),
    dag_id: String(row.dag_id),
    owner_id: String(row.owner_id),
    idempotency_key: String(row.idempotency_key),
    node_id: row.node_id == null ? null : String(row.node_id),
    execution_generation: row.execution_generation == null ? null : nonNegative(row.execution_generation),
    claimed_at: row.claimed_at == null ? null : String(row.claimed_at),
    dispatched_at: row.dispatched_at == null ? null : String(row.dispatched_at),
    dispatch_binding: dispatchBinding(row.dispatch_binding_json),
    status: String(row.status) as AgentDagBudgetReservationStatus,
    reserved: {
      agent_runs: nonNegative(row.reserved_agent_runs),
      tool_rounds: nonNegative(row.reserved_tool_rounds),
      runtime_seconds: nonNegative(row.reserved_runtime_seconds),
      tokens: nonNegative(row.reserved_tokens),
    },
    actual: actualPresent ? {
      agent_runs: nonNegative(row.actual_agent_runs),
      tool_rounds: nonNegative(row.actual_tool_rounds),
      runtime_seconds: nonNegative(row.actual_runtime_seconds),
      tokens: nonNegative(row.actual_tokens),
    } : null,
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    committed_at: row.committed_at == null ? null : String(row.committed_at),
    released_at: row.released_at == null ? null : String(row.released_at),
    release_reason: row.release_reason == null ? null : String(row.release_reason),
  };
}

function sameDispatchBinding(left: AgentDagDispatchBinding, right: AgentDagDispatchBinding): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertSameRequest(existing: AgentDagBudgetReservation, input: AgentDagBudgetReservationInput): void {
  const requested = vector(input.reserved);
  if (existing.owner_id !== input.ownerId || existing.node_id !== (input.nodeId || null) || existing.execution_generation !== (input.executionGeneration == null ? null : nonNegative(input.executionGeneration)) || Object.keys(existing.reserved).some((key) => existing.reserved[key as keyof AgentDagBudgetVector] !== requested[key as keyof AgentDagBudgetVector])) {
    throw Object.assign(new Error("Budget reservation idempotency key was reused with a different request."), { code: "agent_dag_budget_idempotency_conflict" });
  }
}

function assertSameRequestShape(existing: AgentDagBudgetReservation, input: AgentDagBudgetReservationInput): void {
  const requested = vector(input.reserved);
  if (existing.node_id !== (input.nodeId || null) || existing.execution_generation !== (input.executionGeneration == null ? null : nonNegative(input.executionGeneration)) ||
    Object.keys(existing.reserved).some((key) => existing.reserved[key as keyof AgentDagBudgetVector] !== requested[key as keyof AgentDagBudgetVector])) {
    throw Object.assign(new Error("Budget reservation idempotency key was reused with a different request."), { code: "agent_dag_budget_idempotency_conflict" });
  }
}

function hasDurableAgentRun(database: BudgetDatabase, dagId: string, nodeId: string | null, executionGeneration: number | null): boolean {
  if (!nodeId || executionGeneration === null) return false;
  return database.prepare(`SELECT metadata_json FROM relational_agent_runs
    WHERE workflow_run_id=? AND dag_id=? AND node_id=?`).all(dagId, dagId, nodeId)
    .some((candidate) => Number(agentRunRuntimeMetadata(asRow(candidate)).execution_generation || 0) === executionGeneration);
}

function reclaimInDatabase(database: BudgetDatabase, now: string): number {
  const rows = database.prepare(`SELECT reservation_id,dag_id,node_id,execution_generation FROM relational_agent_dag_budget_reservations
    WHERE status='reserved' AND dispatched_at IS NULL AND expires_at <= ?`).all(now);
  let reclaimed = 0;
  for (const row of rows) {
    const record = asRow(row);
    // An AgentRun is not proof that a Provider call reached its boundary, but
    // it does prove that a replacement runner cannot safely replay this
    // reservation after TTL. Keep this ambiguous recovery state fail-closed
    // until a fenced recovery path can reconcile a durable turn receipt.
    if (hasDurableAgentRun(database, String(record.dag_id), record.node_id == null ? null : String(record.node_id), record.execution_generation == null ? null : nonNegative(record.execution_generation))) continue;
    const result = database.prepare(`UPDATE relational_agent_dag_budget_reservations
      SET status='expired', released_at=?, release_reason='reservation_ttl_expired'
      WHERE reservation_id=? AND status='reserved' AND dispatched_at IS NULL`).run(now, String(record.reservation_id));
    reclaimed += Number((result as { changes?: number | bigint }).changes || 0);
  }
  return reclaimed;
}

/**
 * AgentRun creation and the DAG budget projection are separate durable writes.
 * A process can die after the former but before the latter or the dispatch
 * mark. Reconcile only the accounting-safe subset before another admission is
 * calculated; ambiguous Provider execution is kept fail-closed for recovery.
 */
function reconcileDurableDispatches(database: BudgetDatabase, dagId: string, state: Record<string, unknown>, now: string): void {
  const nodes = Array.isArray(state.nodes) ? state.nodes : [];
  const durableUsage = vector(asRow(state.budget_usage));
  // `createAgentRun` and the DAG budget projection currently use separate
  // durable writes. Do not turn a reservation into dispatched merely because
  // its local AgentRun exists: a crash between those writes would otherwise
  // remove the reservation from admission while budget_usage is still zero.
  // The projection is sufficient only after it covers every node-owned run
  // already visible in the relational primary.
  const durableNodeRunCount = Number(asRow(database.prepare(`SELECT COUNT(*) AS count FROM relational_agent_runs
    WHERE workflow_run_id=? AND dag_id=? AND node_id IS NOT NULL`).get(dagId, dagId)).count || 0);
  const usageCoversDurableRuns = durableUsage.agent_runs >= durableNodeRunCount;
  const reserved = database.prepare(`SELECT reservation_id,node_id,execution_generation FROM relational_agent_dag_budget_reservations
    WHERE dag_id=? AND status='reserved' AND dispatched_at IS NULL AND node_id IS NOT NULL AND execution_generation IS NOT NULL`).all(dagId);
  for (const row of reserved) {
    const record = asRow(row);
    const node = nodes.find((candidate) => asRow(candidate).node_id === record.node_id);
    const metadata = asRow(asRow(node).metadata);
    const generation = Number(metadata.execution_generation || 0);
    const status = String(asRow(node).status || "queued");
    // The AgentRun can exist before the JSON DAG projection has caught up.
    // Once the projection covers every durable run, it is safe to move this
    // reservation out of the in-flight agent-run admission counter. This is
    // accounting reconciliation only, not evidence that a Provider call ran.
    const durableRun = hasDurableAgentRun(database, dagId, String(record.node_id), Number(record.execution_generation));
    if ((generation === Number(record.execution_generation) && status !== "queued") || (durableRun && usageCoversDurableRuns)) {
      database.prepare(`UPDATE relational_agent_dag_budget_reservations SET dispatched_at=?
        WHERE reservation_id=? AND status='reserved' AND dispatched_at IS NULL`).run(now, String(record.reservation_id));
    }
  }
}

/** Atomic reserve against the active in-flight reservations for one DAG. */
export function reserveAgentDagBudgetInDatabase(database: BudgetDatabase, input: AgentDagBudgetReservationInput): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const workspaceId = text(input.workspaceId, "workspaceId");
    const dagId = text(input.dagId, "dagId");
    const ownerId = text(input.ownerId, "ownerId");
    const idempotencyKey = text(input.idempotencyKey, "idempotencyKey");
    const now = isoNow(input.now);
    // Never make admission from a caller's in-memory projection: another
    // runner may have persisted a newer completed turn. The DAG envelope is
    // the durable consumed counter; active reservations add the in-flight
    // portion that has not yet been reconciled into that envelope.
    const dagRow = database.prepare(`SELECT state_json FROM relational_agent_dags WHERE dag_id=? AND workspace_id=?`).get(dagId, workspaceId) as Record<string, unknown> | undefined;
    if (!dagRow || typeof dagRow.state_json !== "string") {
      throw Object.assign(new Error("DAG budget reservation requires a durable DAG state."), { code: "agent_dag_budget_dag_missing" });
    }
    let state: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dagRow.state_json) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      state = parsed as Record<string, unknown>;
    } catch {
      throw Object.assign(new Error("DAG budget reservation found invalid durable DAG state."), { code: "agent_dag_budget_state_invalid" });
    }
    const used = vector(state.budget_usage && typeof state.budget_usage === "object" && !Array.isArray(state.budget_usage)
      ? state.budget_usage as Partial<AgentDagBudgetVector>
      : undefined);
    const limits = vector(input.limits);
    reconcileDurableDispatches(database, dagId, state, now);
    reclaimInDatabase(database, now);
    const requested = vector(input.reserved);
    const currentActive = (): AgentDagBudgetVector => vector(asRow(database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN dispatched_at IS NULL THEN reserved_agent_runs ELSE 0 END),0) AS agent_runs,
      COALESCE(SUM(reserved_tool_rounds),0) AS tool_rounds,
      COALESCE(SUM(reserved_runtime_seconds),0) AS runtime_seconds,
      COALESCE(SUM(reserved_tokens),0) AS tokens
      FROM relational_agent_dag_budget_reservations WHERE dag_id=? AND status='reserved'`).get(dagId)));
    const exceedsWith = (active: AgentDagBudgetVector): boolean =>
      (Object.keys(limits) as Array<keyof AgentDagBudgetVector>).some((key) => used[key] + active[key] + requested[key] > limits[key]);
    const existingRow = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE dag_id=? AND idempotency_key=?`).get(dagId, idempotencyKey) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = rowToReservation(existingRow);
      const reclaimable = existing.status === "expired" && existing.dispatched_at === null;
      if (reclaimable) {
        assertSameRequestShape(existing, input);
        if (exceedsWith(currentActive())) return null;
        const ttlMs = Math.max(1_000, Math.min(86_400_000, Math.floor(input.ttlMs || 120_000)));
        const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString();
        database.prepare(`UPDATE relational_agent_dag_budget_reservations
          SET owner_id=?, status='reserved', claimed_at=?, expires_at=?, released_at=NULL, release_reason=NULL
          WHERE reservation_id=? AND status='expired' AND dispatched_at IS NULL`).run(ownerId, now, expiresAt, existing.reservation_id);
        return rowToReservation(asRow(database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(existing.reservation_id)));
      }
      assertSameRequest(existing, input);
      return existing.status === "reserved" ? existing : null;
    }
    const activeRow = asRow(database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN dispatched_at IS NULL THEN reserved_agent_runs ELSE 0 END),0) AS agent_runs,
      COALESCE(SUM(reserved_tool_rounds),0) AS tool_rounds,
      COALESCE(SUM(reserved_runtime_seconds),0) AS runtime_seconds,
      COALESCE(SUM(reserved_tokens),0) AS tokens
      FROM relational_agent_dag_budget_reservations WHERE dag_id=? AND status='reserved'`).get(dagId));
    const active = vector(activeRow);
    if (exceedsWith(active)) return null;
    const ttlMs = Math.max(1_000, Math.min(86_400_000, Math.floor(input.ttlMs || 120_000)));
    const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString();
    const reservationId = text(input.reservationId || `dag_budget_${randomUUID()}`, "reservationId");
    database.prepare(`INSERT INTO relational_agent_dag_budget_reservations(
      reservation_id,workspace_id,dag_id,owner_id,idempotency_key,node_id,execution_generation,claimed_at,status,
      reserved_agent_runs,reserved_tool_rounds,reserved_runtime_seconds,reserved_tokens,
      created_at,expires_at
    ) VALUES(?,?,?,?,?,?,?,?,'reserved',?,?,?,?,?,?)`).run(
      reservationId, workspaceId, dagId, ownerId, idempotencyKey,
      input.nodeId ? text(input.nodeId, "nodeId") : null,
      input.executionGeneration == null ? null : nonNegative(input.executionGeneration), now,
      requested.agent_runs, requested.tool_rounds, requested.runtime_seconds, requested.tokens,
      now, expiresAt,
    );
    return rowToReservation(asRow(database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(reservationId)));
  });
}

/** Marks a reservation dispatched only after its AgentRun and DAG usage are durable. */
export function dispatchAgentDagBudgetReservationInDatabase(database: BudgetDatabase, input: { reservationId: string; ownerId: string; now?: string }): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const row = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(text(input.reservationId, "reservationId")) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = rowToReservation(row);
    if (existing.owner_id !== input.ownerId) throw Object.assign(new Error("Budget reservation owner mismatch."), { code: "agent_dag_budget_owner_mismatch" });
    if (existing.status !== "reserved") return existing;
    database.prepare(`UPDATE relational_agent_dag_budget_reservations SET dispatched_at=? WHERE reservation_id=? AND status='reserved'`).run(now, existing.reservation_id);
    return rowToReservation(asRow(database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(existing.reservation_id)));
  });
}

/** Bind the durable AgentRun and child Session before the dispatcher may start a Provider request. */
export function bindAgentDagBudgetReservationInDatabase(database: BudgetDatabase, input: { reservationId: string; ownerId: string; binding: AgentDagDispatchBinding }): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const row = database.prepare("SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(text(input.reservationId, "reservationId")) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = rowToReservation(row);
    if (existing.owner_id !== input.ownerId) throw Object.assign(new Error("Budget reservation owner mismatch."), { code: "agent_dag_budget_owner_mismatch" });
    const binding = dispatchBinding(JSON.stringify(input.binding));
    if (!binding || binding.reservation_id !== existing.reservation_id || binding.execution_generation !== existing.execution_generation) {
      throw Object.assign(new Error("Dispatch binding does not match the reserved generation."), { code: "agent_dag_budget_dispatch_binding_invalid" });
    }
    if (existing.dispatch_binding) {
      if (!sameDispatchBinding(existing.dispatch_binding, binding)) {
        throw Object.assign(new Error("Dispatch binding is immutable once persisted."), { code: "agent_dag_budget_dispatch_binding_conflict" });
      }
      return existing;
    }
    database.prepare("UPDATE relational_agent_dag_budget_reservations SET dispatch_binding_json=? WHERE reservation_id=? AND dispatch_binding_json IS NULL").run(JSON.stringify(binding), existing.reservation_id);
    return rowToReservation(asRow(database.prepare("SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(existing.reservation_id)));
  });
}

/** Add Runtime Worker receipt IDs without allowing the durable dispatch identity to change. */
export function enrichAgentDagBudgetDispatchBindingInDatabase(database: BudgetDatabase, input: {
  workspaceId: string;
  dagId: string;
  reservationId: string;
  ownerId: string;
  leaseId: string;
  fencingToken: number;
  binding: AgentDagDispatchBinding;
  now?: string;
}): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const workspaceId = text(input.workspaceId, "workspaceId");
    const dagId = text(input.dagId, "dagId");
    const ownerId = text(input.ownerId, "ownerId");
    const lease = database.prepare(`SELECT 1 FROM relational_agent_dag_execution_leases
      WHERE workspace_id=? AND dag_id=? AND owner_id=? AND lease_id=? AND fencing_token=?
        AND status='active' AND expires_at>?`).get(
      workspaceId, dagId, ownerId, text(input.leaseId, "leaseId"), nonNegative(input.fencingToken), now,
    );
    if (!lease) throw Object.assign(new Error("Dispatch receipt update was fenced by a newer DAG lease owner."), { code: "agent_dag_lease_fenced" });
    const row = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations
      WHERE reservation_id=? AND workspace_id=? AND dag_id=?`).get(text(input.reservationId, "reservationId"), workspaceId, dagId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const reservation = rowToReservation(row);
    if (reservation.owner_id !== ownerId) throw Object.assign(new Error("Budget reservation owner mismatch."), { code: "agent_dag_budget_owner_mismatch" });
    if (reservation.status !== "reserved" || !reservation.dispatch_binding) {
      throw Object.assign(new Error("Dispatch receipt requires a bound reserved generation."), { code: "agent_dag_budget_dispatch_binding_invalid" });
    }
    const next = dispatchBinding(JSON.stringify(input.binding));
    if (!next || [next.checkpoint_id, next.runtime_job_id, next.runtime_run_id, next.runtime_node_run_id].some((value) => value === null)) {
      throw Object.assign(new Error("Runtime Worker acceptance is missing a durable receipt identity."), { code: "agent_dag_budget_dispatch_binding_invalid" });
    }
    const current = reservation.dispatch_binding;
    const identityFields: Array<keyof AgentDagDispatchBinding> = [
      "reservation_id", "agent_run_id", "child_session_id", "execution_generation", "execution_boundary", "provider_request_key",
    ];
    if (identityFields.some((field) => current[field] !== next[field])) {
      throw Object.assign(new Error("Dispatch receipt does not match the bound generation."), { code: "agent_dag_budget_dispatch_binding_conflict" });
    }
    const receiptFields: Array<keyof AgentDagDispatchBinding> = ["checkpoint_id", "runtime_job_id", "runtime_run_id", "runtime_node_run_id"];
    if (receiptFields.some((field) => current[field] !== null && current[field] !== next[field])) {
      throw Object.assign(new Error("Dispatch receipt conflicts with an earlier accepted Runtime Worker job."), { code: "agent_dag_budget_dispatch_binding_conflict" });
    }
    const binding = { ...current, ...Object.fromEntries(receiptFields.map((field) => [field, current[field] || next[field]])) } as AgentDagDispatchBinding;
    database.prepare(`UPDATE relational_agent_dag_budget_reservations SET dispatch_binding_json=?
      WHERE reservation_id=? AND owner_id=? AND status='reserved'`).run(JSON.stringify(binding), reservation.reservation_id, ownerId);
    return rowToReservation(asRow(database.prepare("SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id)));
  });
}

export function commitAgentDagBudgetReservationInDatabase(database: BudgetDatabase, input: { reservationId: string; ownerId: string; actual?: Partial<AgentDagBudgetVector>; now?: string }): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const row = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(text(input.reservationId, "reservationId")) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = rowToReservation(row);
    if (existing.owner_id !== input.ownerId) throw Object.assign(new Error("Budget reservation owner mismatch."), { code: "agent_dag_budget_owner_mismatch" });
    if (existing.status === "committed") return existing;
    if (existing.status !== "reserved" || Date.parse(existing.expires_at) <= Date.parse(now)) return null;
    const actual = vector(input.actual || existing.reserved);
    database.prepare(`UPDATE relational_agent_dag_budget_reservations SET status='committed', actual_agent_runs=?, actual_tool_rounds=?, actual_runtime_seconds=?, actual_tokens=?, committed_at=? WHERE reservation_id=? AND status='reserved'`).run(actual.agent_runs, actual.tool_rounds, actual.runtime_seconds, actual.tokens, now, existing.reservation_id);
    return rowToReservation(asRow(database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(existing.reservation_id)));
  });
}

export function releaseAgentDagBudgetReservationInDatabase(database: BudgetDatabase, input: { reservationId: string; ownerId: string; reason?: string; now?: string }): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const row = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(text(input.reservationId, "reservationId")) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = rowToReservation(row);
    if (existing.owner_id !== input.ownerId) throw Object.assign(new Error("Budget reservation owner mismatch."), { code: "agent_dag_budget_owner_mismatch" });
    if (existing.status !== "reserved") return existing;
    database.prepare(`UPDATE relational_agent_dag_budget_reservations SET status='released', released_at=?, release_reason=? WHERE reservation_id=? AND status='reserved'`).run(now, (input.reason || "released").trim().slice(0, 2_000) || "released", existing.reservation_id);
    return rowToReservation(asRow(database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?`).get(existing.reservation_id)));
  });
}

export function reclaimExpiredAgentDagBudgetReservationsInDatabase(database: BudgetDatabase, now?: string): number {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => reclaimInDatabase(database, isoNow(now)));
}

export interface AgentDagBudgetRecoveryReconciliation {
  settled_reservation_ids: string[];
  unknown_reservation_ids: string[];
  reattach_reservation_ids?: string[];
}

function hasAcceptedRuntimeWorkerReceipt(binding: AgentDagDispatchBinding | null): boolean {
  return binding?.execution_boundary === "runtime-worker" &&
    binding.checkpoint_id !== null && binding.runtime_job_id !== null &&
    binding.runtime_run_id !== null && binding.runtime_node_run_id !== null;
}

/**
 * Reconcile a dead owner's dispatched reservations under the replacement
 * runner's exact lease fence.  TTL is deliberately irrelevant here: a
 * dispatched record can represent a provider call.  We only release a record
 * when the durable AgentRun was never created, which proves dispatch did not
 * reach the provider boundary, or when the exact generation has a terminal
 * durable usage receipt already reflected by the DAG envelope. A running run,
 * a missing receipt, or a receipt not yet reflected by the DAG remains an
 * explicit unknown instead of being silently replayed.
 */
export function reconcileDispatchedAgentDagBudgetReservationsInDatabase(
  database: BudgetDatabase,
  input: { workspaceId: string; dagId: string; ownerId: string; leaseId: string; fencingToken: number; ttlMs?: number; now?: string },
): AgentDagBudgetRecoveryReconciliation {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const workspaceId = text(input.workspaceId, "workspaceId");
    const dagId = text(input.dagId, "dagId");
    const ownerId = text(input.ownerId, "ownerId");
    const reattachExpiresAt = new Date(Date.parse(now) + Math.max(1_000, Math.min(86_400_000, Math.floor(input.ttlMs || 120_000)))).toISOString();
    const lease = database.prepare(`SELECT 1 FROM relational_agent_dag_execution_leases
      WHERE workspace_id=? AND dag_id=? AND owner_id=? AND lease_id=? AND fencing_token=?
        AND status='active' AND expires_at>?`).get(
      workspaceId, dagId, ownerId, text(input.leaseId, "leaseId"), nonNegative(input.fencingToken), now,
    );
    if (!lease) throw Object.assign(new Error("Budget recovery was fenced by a newer DAG lease owner."), { code: "agent_dag_lease_fenced" });
    const rows = database.prepare(`SELECT * FROM relational_agent_dag_budget_reservations
      WHERE workspace_id=? AND dag_id=? AND status='reserved'
        AND (dispatched_at IS NOT NULL OR dispatch_binding_json IS NOT NULL)`).all(workspaceId, dagId);
    const dagRow = asRow(database.prepare("SELECT state_json FROM relational_agent_dags WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId));
    const state = jsonObject(dagRow.state_json);
    const durableUsage = vector(asRow(state.budget_usage));
    const released: string[] = [];
    const unknown: string[] = [];
    const reattach: string[] = [];
    for (const row of rows) {
      const reservation = rowToReservation(asRow(row));
      const durableRuns = reservation.node_id
        ? database.prepare(`SELECT agent_run_id,status,error_code,metadata_json,started_at,finished_at FROM relational_agent_runs
            WHERE workspace_id=? AND workflow_run_id=? AND dag_id=? AND node_id=?`).all(workspaceId, dagId, dagId, reservation.node_id)
        : [];
      const generationRuns = durableRuns.filter((row) =>
        Number(agentRunRuntimeMetadata(asRow(row)).execution_generation || 0) === reservation.execution_generation,
      );
      if (!generationRuns.length) {
        if (reservation.dispatch_binding) {
          unknown.push(reservation.reservation_id);
          continue;
        }
        const result = database.prepare(`UPDATE relational_agent_dag_budget_reservations
          SET status='released', released_at=?, release_reason=?
          WHERE reservation_id=? AND status='reserved' AND dispatched_at IS NOT NULL AND dispatch_binding_json IS NULL`).run(
          now, "recovery_confirmed_no_durable_agent_run", reservation.reservation_id,
        );
        if (Number((result as { changes?: number | bigint }).changes || 0) === 1) released.push(reservation.reservation_id);
        continue;
      }
      const terminal = generationRuns.every((row) => ["completed", "failed", "cancelled", "waiting_human"].includes(String(asRow(row).status)));
      const receipts = generationRuns.map((row) => agentRunRuntimeMetadata(asRow(row)).usage_summary).filter((receipt) => receipt && typeof receipt === "object" && !Array.isArray(receipt)) as Record<string, unknown>[];
      if (!terminal || receipts.length !== generationRuns.length) {
        // A Runtime Worker can outlive this Control Plane process, so only its
        // accepted dispatch needs an explicit receipt before it may resume.
        // An in-process turn ends with the process and resumes from its durable
        // checkpoint under the same execution generation.
        if (reservation.dispatch_binding?.execution_boundary === "control-plane-in-process") {
          database.prepare("UPDATE relational_agent_dag_budget_reservations SET owner_id=?, expires_at=? WHERE reservation_id=? AND status='reserved'").run(ownerId, reattachExpiresAt, reservation.reservation_id);
          reattach.push(reservation.reservation_id);
          continue;
        }
        if (hasAcceptedRuntimeWorkerReceipt(reservation.dispatch_binding) && generationRuns.some((row) => String(asRow(row).agent_run_id) === reservation.dispatch_binding!.agent_run_id)) {
          database.prepare("UPDATE relational_agent_dag_budget_reservations SET owner_id=?, expires_at=? WHERE reservation_id=? AND status='reserved'").run(ownerId, reattachExpiresAt, reservation.reservation_id);
          reattach.push(reservation.reservation_id);
          continue;
        }
        unknown.push(reservation.reservation_id);
        continue;
      }
      const actual = receipts.reduce<AgentDagBudgetVector>((total, receipt) => ({
        agent_runs: total.agent_runs + 1,
        tool_rounds: total.tool_rounds + nonNegative(receipt.tool_rounds),
        runtime_seconds: total.runtime_seconds + nonNegative(receipt.runtime_seconds),
        tokens: total.tokens + nonNegative(receipt.total_tokens),
      }), { agent_runs: 0, tool_rounds: 0, runtime_seconds: 0, tokens: 0 });
      if ((Object.keys(actual) as Array<keyof AgentDagBudgetVector>).some((key) => durableUsage[key] < actual[key])) {
        unknown.push(reservation.reservation_id);
        continue;
      }
      const result = database.prepare(`UPDATE relational_agent_dag_budget_reservations
        SET status='committed', actual_agent_runs=?, actual_tool_rounds=?, actual_runtime_seconds=?, actual_tokens=?, committed_at=?
        WHERE reservation_id=? AND status='reserved' AND dispatched_at IS NOT NULL`).run(
        actual.agent_runs, actual.tool_rounds, actual.runtime_seconds, actual.tokens, now, reservation.reservation_id,
      );
      if (Number((result as { changes?: number | bigint }).changes || 0) === 1) released.push(reservation.reservation_id);
    }
    return reattach.length
      ? { settled_reservation_ids: released, unknown_reservation_ids: unknown, reattach_reservation_ids: reattach }
      : { settled_reservation_ids: released, unknown_reservation_ids: unknown };
  });
}

/** A human-approved replacement owner may abandon an ambiguous, bound request. */
export function abandonAgentDagBudgetReservationInDatabase(database: BudgetDatabase, input: { workspaceId: string; dagId: string; reservationId: string; ownerId: string; leaseId: string; fencingToken: number; now?: string }): AgentDagBudgetReservation | null {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const lease = database.prepare(`SELECT 1 FROM relational_agent_dag_execution_leases
      WHERE workspace_id=? AND dag_id=? AND owner_id=? AND lease_id=? AND fencing_token=? AND status='active' AND expires_at>?`).get(
      text(input.workspaceId, "workspaceId"), text(input.dagId, "dagId"), text(input.ownerId, "ownerId"), text(input.leaseId, "leaseId"), nonNegative(input.fencingToken), now,
    );
    if (!lease) throw Object.assign(new Error("Dispatch abandonment was fenced by a newer DAG lease owner."), { code: "agent_dag_lease_fenced" });
    const row = database.prepare("SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=? AND workspace_id=? AND dag_id=?").get(text(input.reservationId, "reservationId"), input.workspaceId, input.dagId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const reservation = rowToReservation(row);
    if (reservation.status !== "reserved" || !reservation.dispatch_binding) return reservation;
    database.prepare("UPDATE relational_agent_dag_budget_reservations SET status='released', released_at=?, release_reason='human_abandoned_ambiguous_dispatch' WHERE reservation_id=? AND status='reserved'").run(now, reservation.reservation_id);
    return rowToReservation(asRow(database.prepare("SELECT * FROM relational_agent_dag_budget_reservations WHERE reservation_id=?").get(reservation.reservation_id)));
  });
}

/** Extend reservations only while the same owner still holds the live DAG lease. */
export function renewAgentDagBudgetReservationsInDatabase(database: BudgetDatabase, input: { dagId: string; ownerId: string; ttlMs: number; now?: string }): number {
  installWorkflowAgentDagBudgetReservationSchema(database);
  return database.transaction(() => {
    const now = isoNow(input.now);
    const expiresAt = new Date(Date.parse(now) + Math.max(1_000, Math.min(86_400_000, Math.floor(input.ttlMs)))).toISOString();
    const result = database.prepare(`UPDATE relational_agent_dag_budget_reservations
      SET expires_at=? WHERE dag_id=? AND owner_id=? AND status='reserved'
      AND EXISTS (SELECT 1 FROM relational_agent_dag_execution_leases l
        WHERE l.dag_id=relational_agent_dag_budget_reservations.dag_id
          AND l.owner_id=relational_agent_dag_budget_reservations.owner_id
          AND l.status='active' AND l.expires_at > ?)`)
      .run(expiresAt, text(input.dagId, "dagId"), text(input.ownerId, "ownerId"), now);
    return Number((result as { changes?: number | bigint }).changes || 0);
  });
}

/** Production adapter. Undefined means the workflow relational primary is not active. */
export function reserveAgentDagBudget(input: AgentDagBudgetReservationInput): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => reserveAgentDagBudgetInDatabase(database, input));
}

export function commitAgentDagBudgetReservation(input: { reservationId: string; ownerId: string; actual?: Partial<AgentDagBudgetVector>; now?: string }): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => commitAgentDagBudgetReservationInDatabase(database, input));
}

export function releaseAgentDagBudgetReservation(input: { reservationId: string; ownerId: string; reason?: string; now?: string }): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => releaseAgentDagBudgetReservationInDatabase(database, input));
}

export function reclaimExpiredAgentDagBudgetReservations(now?: string): number | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => reclaimExpiredAgentDagBudgetReservationsInDatabase(database, now));
}

export function reconcileDispatchedAgentDagBudgetReservations(input: {
  workspaceId: string;
  dagId: string;
  ownerId: string;
  leaseId: string;
  fencingToken: number;
  ttlMs?: number;
  now?: string;
}): AgentDagBudgetRecoveryReconciliation | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => reconcileDispatchedAgentDagBudgetReservationsInDatabase(database, input));
}

export function renewAgentDagBudgetReservations(input: { dagId: string; ownerId: string; ttlMs: number; now?: string }): number | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => renewAgentDagBudgetReservationsInDatabase(database, input));
}

export function dispatchAgentDagBudgetReservation(input: { reservationId: string; ownerId: string; now?: string }): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => dispatchAgentDagBudgetReservationInDatabase(database, input));
}

export function bindAgentDagBudgetReservation(input: { reservationId: string; ownerId: string; binding: AgentDagDispatchBinding }): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => bindAgentDagBudgetReservationInDatabase(database, input));
}

export function enrichAgentDagBudgetDispatchBinding(input: {
  workspaceId: string;
  dagId: string;
  reservationId: string;
  ownerId: string;
  leaseId: string;
  fencingToken: number;
  binding: AgentDagDispatchBinding;
  now?: string;
}): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => enrichAgentDagBudgetDispatchBindingInDatabase(database, input));
}

export function abandonAgentDagBudgetReservation(input: { workspaceId: string; dagId: string; reservationId: string; ownerId: string; leaseId: string; fencingToken: number; now?: string }): AgentDagBudgetReservation | null | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => abandonAgentDagBudgetReservationInDatabase(database, input));
}
