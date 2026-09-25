import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AGENT_DAG_LEASES_DIR } from "./config.js";
import { nowIso } from "./utils.js";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";
import { openRelationalDatabase, type RelationalDatabase } from "./db/sqlite-database.js";

/**
 * Default execution-lease TTL. It must comfortably exceed a slow provider's
 * worst-case first-response latency (DeepSeek has been observed taking 44–64s
 * before the first streaming token); otherwise the Supervisor's periodic
 * reclaim can fence a healthy runner mid-request.
 */
export const DEFAULT_AGENT_DAG_LEASE_TTL_MS = 120_000;

export interface AgentDagExecutionLease {
  schema_version: 1;
  lease_id: string;
  /** Monotonic generation for rejecting writes from an expired owner. */
  fencing_token: number;
  workspace_id: string;
  dag_id: string;
  owner_id: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  status: "active" | "released";
  cancel_requested_at: string | null;
  cancel_reason: string | null;
}

const leasePath = (workspaceId: string, dagId: string): string =>
  path.join(AGENT_DAG_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(dagId)}.json`);

const fencePath = (workspaceId: string, dagId: string): string =>
  path.join(AGENT_DAG_LEASES_DIR, encodeURIComponent(workspaceId), `${encodeURIComponent(dagId)}.fence.json`);

// File JSON remains the compatibility mirror, while this tiny sidecar is the
// cross-process compare-and-swap primitive for its leases.  A lease cannot be
// made safe by deleting an expired JSON file and recreating it: those are two
// independently visible filesystem operations.
const coordinationPath = (): string => path.join(AGENT_DAG_LEASES_DIR, ".lease-coordination.sqlite3");

const TRANSIENT_LEASE_READ_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EAGAIN", "EMFILE", "ENFILE"]);

function readLease(filePath: string): AgentDagExecutionLease | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as AgentDagExecutionLease;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : null;
      // A parse failure or a missing file is definitive. A transient I/O
      // failure (antivirus / search indexer holding the just-renamed file on
      // Windows) is retried before we conclude the lease is gone.
      if (!code || code === "ENOENT" || !TRANSIENT_LEASE_READ_CODES.has(code)) return null;
    }
  }
  return null;
}

function writeLease(filePath: string, lease: AgentDagExecutionLease): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, filePath);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve original error */ }
  }
}

function isActive(lease: AgentDagExecutionLease | null, now = Date.now()): boolean {
  return !!lease && lease.status === "active" && Date.parse(lease.expires_at) > now;
}

function relationalLeaseRow(value: unknown): AgentDagExecutionLease | null {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!row) return null;
  return { schema_version: 1, lease_id: String(row.lease_id), fencing_token: Number(row.fencing_token), workspace_id: String(row.workspace_id), dag_id: String(row.dag_id), owner_id: String(row.owner_id), acquired_at: String(row.acquired_at), heartbeat_at: String(row.heartbeat_at), expires_at: String(row.expires_at), status: String(row.status) as "active" | "released", cancel_requested_at: (row.cancel_requested_at as string | null) || null, cancel_reason: (row.cancel_reason as string | null) || null };
}

function fileFencingToken(workspaceId: string, dagId: string): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(fencePath(workspaceId, dagId), "utf8")) as { fencing_token?: unknown };
    const value = Number(parsed.fencing_token);
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function writeFencingToken(workspaceId: string, dagId: string, fencingToken: number): void {
  const target = fencePath(workspaceId, dagId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, fencing_token: fencingToken, updated_at: nowIso() }, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve original error */ }
  }
}

function withFileLeaseCoordinator<T>(operation: (database: RelationalDatabase) => T): T {
  const target = coordinationPath();
  const database = openRelationalDatabase(target, { busyTimeoutMs: 5_000 });
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS agent_dag_file_leases (
        workspace_id TEXT NOT NULL,
        dag_id TEXT NOT NULL,
        lease_json TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        PRIMARY KEY(workspace_id, dag_id)
      )`);
    return database.transaction(() => operation(database));
  } finally {
    database.close();
  }
}

function readFileLeaseCoordinator<T>(operation: (database: RelationalDatabase) => T): T {
  const database = openRelationalDatabase(coordinationPath(), { readonlyPath: true, busyTimeoutMs: 5_000 });
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

function unreadableCoordinator(workspaceId: string, dagId: string): Error {
  return new Error(`Agent DAG lease coordinator is unreadable for ${workspaceId}/${dagId}.`);
}

function parseCoordinatedLease(value: string, workspaceId: string, dagId: string): AgentDagExecutionLease {
  try {
    return JSON.parse(value) as AgentDagExecutionLease;
  } catch {
    throw unreadableCoordinator(workspaceId, dagId);
  }
}

function readCoordinatedLease(workspaceId: string, dagId: string): AgentDagExecutionLease | null | undefined {
  const target = coordinationPath();
  if (!fs.existsSync(target)) return undefined;
  try {
    const stored = readFileLeaseCoordinator((database) => database.prepare("SELECT lease_json FROM agent_dag_file_leases WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId)) as { lease_json?: unknown } | undefined;
    if (stored) {
      if (typeof stored.lease_json !== "string") throw unreadableCoordinator(workspaceId, dagId);
      return parseCoordinatedLease(stored.lease_json, workspaceId, dagId);
    }
    // An existing coordinator is authoritative, including for a DAG that has
    // not been imported yet. Import its legacy mirror under the same lock.
    return withFileLeaseCoordinator((database) => coordinatedLease(database, workspaceId, dagId));
  } catch {
    throw unreadableCoordinator(workspaceId, dagId);
  }
}

function readCoordinatedFencingToken(workspaceId: string, dagId: string): number | undefined {
  const target = coordinationPath();
  if (!fs.existsSync(target)) return undefined;
  try {
    const row = readFileLeaseCoordinator((database) => database.prepare("SELECT lease_json, fencing_token FROM agent_dag_file_leases WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId)) as { lease_json?: unknown; fencing_token?: unknown } | undefined;
    if (row) {
      if (typeof row.lease_json !== "string") throw unreadableCoordinator(workspaceId, dagId);
      parseCoordinatedLease(row.lease_json, workspaceId, dagId);
      const token = Number(row.fencing_token);
      if (!Number.isInteger(token) || token <= 0) throw unreadableCoordinator(workspaceId, dagId);
      return token;
    }
    return withFileLeaseCoordinator((database) => coordinatedLease(database, workspaceId, dagId)?.fencing_token || 0);
  } catch {
    throw unreadableCoordinator(workspaceId, dagId);
  }
}

function coordinatedLease(database: RelationalDatabase, workspaceId: string, dagId: string): AgentDagExecutionLease | null {
  const stored = database.prepare("SELECT lease_json FROM agent_dag_file_leases WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId) as { lease_json?: unknown } | undefined;
  if (stored) {
    if (typeof stored.lease_json !== "string") throw unreadableCoordinator(workspaceId, dagId);
    return parseCoordinatedLease(stored.lease_json, workspaceId, dagId);
  }
  // Seed once from pre-coordination installations. Concurrent seeders race on
  // the primary key, then all read the same winner within this transaction.
  const legacy = readLease(leasePath(workspaceId, dagId));
  if (!legacy) {
    if (fs.existsSync(leasePath(workspaceId, dagId))) {
      throw new Error(`Agent DAG lease mirror is unreadable for ${workspaceId}/${dagId}.`);
    }
    return null;
  }
  database.prepare("INSERT OR IGNORE INTO agent_dag_file_leases(workspace_id,dag_id,lease_json,fencing_token) VALUES(?,?,?,?)")
    .run(workspaceId, dagId, JSON.stringify(legacy), legacy.fencing_token);
  const winner = database.prepare("SELECT lease_json FROM agent_dag_file_leases WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId) as { lease_json?: unknown } | undefined;
  if (!winner) return null;
  if (typeof winner.lease_json !== "string") throw unreadableCoordinator(workspaceId, dagId);
  return parseCoordinatedLease(winner.lease_json, workspaceId, dagId);
}

function saveCoordinatedLease(database: RelationalDatabase, lease: AgentDagExecutionLease): void {
  database.prepare(`INSERT INTO agent_dag_file_leases(workspace_id,dag_id,lease_json,fencing_token) VALUES(?,?,?,?)
    ON CONFLICT(workspace_id,dag_id) DO UPDATE SET lease_json=excluded.lease_json,fencing_token=excluded.fencing_token`)
    .run(lease.workspace_id, lease.dag_id, JSON.stringify(lease), lease.fencing_token);
}

function mirrorCoordinatedLease(lease: AgentDagExecutionLease): void {
  // Coordination is authoritative. A delayed or blocked compatibility mirror
  // must not turn a committed cross-process claim into an application error.
  try { writeLease(leasePath(lease.workspace_id, lease.dag_id), lease); } catch { /* coordinator remains authoritative */ }
  try { writeFencingToken(lease.workspace_id, lease.dag_id, lease.fencing_token); } catch { /* coordinator remains authoritative */ }
}

export function getAgentDagLease(workspaceId: string, dagId: string): AgentDagExecutionLease | null {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => relationalLeaseRow(database.prepare("SELECT * FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=? AND status='active' ORDER BY fencing_token DESC LIMIT 1").get(workspaceId, dagId)));
  if (relational !== undefined) return relational;
  const coordinated = readCoordinatedLease(workspaceId, dagId);
  return coordinated === undefined ? readLease(leasePath(workspaceId, dagId)) : coordinated;
}

export function acquireAgentDagLease(input: {
  workspaceId: string;
  dagId: string;
  ownerId?: string;
  ttlMs?: number;
}): AgentDagExecutionLease | null {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const current = relationalLeaseRow(database.prepare("SELECT * FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=? AND status='active' ORDER BY fencing_token DESC LIMIT 1").get(input.workspaceId, input.dagId));
    if (current && isActive(current)) return null;
    if (current) database.prepare("UPDATE relational_agent_dag_execution_leases SET status='released', expires_at=?, heartbeat_at=? WHERE lease_id=?").run(nowIso(), nowIso(), current.lease_id);
    const previous = database.prepare("SELECT COALESCE(MAX(fencing_token),0) AS fencing_token FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=?").get(input.workspaceId, input.dagId) as { fencing_token?: unknown };
    const token = Number(previous?.fencing_token || 0) + 1;
    // Keep the relational path identical to the filesystem path.  An omitted
    // caller TTL is normal for production runners; adding `undefined` to
    // Date.now() produced an Invalid Date and silently made every lease
    // unusable after relational-primary cutover.
    const ttlMs = Math.max(100, input.ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
    const acquiredAt = nowIso();
    const lease: AgentDagExecutionLease = { schema_version: 1, lease_id: randomUUID(), fencing_token: token, workspace_id: input.workspaceId, dag_id: input.dagId, owner_id: input.ownerId || `${os.hostname()}:${process.pid}`, acquired_at: acquiredAt, heartbeat_at: acquiredAt, expires_at: new Date(Date.now() + ttlMs).toISOString(), status: "active", cancel_requested_at: null, cancel_reason: null };
    database.prepare(`INSERT INTO relational_agent_dag_execution_leases(lease_id,dag_id,workspace_id,fencing_token,owner_id,status,acquired_at,heartbeat_at,expires_at)
      VALUES(?,?,?,?,?,'active',?,?,?)`).run(lease.lease_id, lease.dag_id, lease.workspace_id, lease.fencing_token, lease.owner_id, lease.acquired_at, lease.heartbeat_at, lease.expires_at);
    return lease;
  }));
  if (relational !== undefined) {
    if (relational) mirrorCoordinatedLease(relational);
    return relational;
  }
  const ttlMs = Math.max(100, input.ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
  const ownerId = input.ownerId || `${os.hostname()}:${process.pid}`;
  const lease = withFileLeaseCoordinator((database) => {
    const current = coordinatedLease(database, input.workspaceId, input.dagId);
    if (isActive(current)) return null;
    const timestamp = nowIso();
    const acquired: AgentDagExecutionLease = {
      schema_version: 1,
      lease_id: randomUUID(),
      fencing_token: Math.max(current?.fencing_token || 0, fileFencingToken(input.workspaceId, input.dagId)) + 1,
      workspace_id: input.workspaceId,
      dag_id: input.dagId,
      owner_id: ownerId,
      acquired_at: timestamp,
      heartbeat_at: timestamp,
      expires_at: new Date(Date.now() + ttlMs).toISOString(),
      status: "active",
      cancel_requested_at: null,
      cancel_reason: null,
    };
    saveCoordinatedLease(database, acquired);
    return acquired;
  });
  if (lease) mirrorCoordinatedLease(lease);
  return lease;
}

export type AgentDagLeaseRenewResult =
  | { ok: true; lease: AgentDagExecutionLease }
  | { ok: false; reason: "unreadable" | "mismatch" };

export function renewAgentDagLease(lease: AgentDagExecutionLease, ttlMs?: number): AgentDagLeaseRenewResult {
  try {
    const relational = withWorkflowRuntimeRelationalPrimary((database) => {
      const current = relationalLeaseRow(database.prepare("SELECT * FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=? AND lease_id=?").get(lease.workspace_id, lease.dag_id, lease.lease_id));
      if (!current) return { ok: false as const, reason: "unreadable" as const };
      if (current.fencing_token !== lease.fencing_token || current.status !== "active") return { ok: false as const, reason: "mismatch" as const };
      const duration = Math.max(100, ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
      const renewed = { ...current, heartbeat_at: nowIso(), expires_at: new Date(Date.now() + duration).toISOString() };
      const updated = database.prepare("UPDATE relational_agent_dag_execution_leases SET heartbeat_at=?, expires_at=? WHERE lease_id=? AND fencing_token=? AND status='active'").run(renewed.heartbeat_at, renewed.expires_at, lease.lease_id, lease.fencing_token) as { changes?: number };
      if (Number(updated.changes || 0) !== 1) return { ok: false as const, reason: "mismatch" as const };
      return { ok: true as const, lease: renewed };
    });
    if (relational !== undefined) { if (relational.ok) mirrorCoordinatedLease(relational.lease); return relational; }
    const duration = Math.max(100, ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
    const renewed = withFileLeaseCoordinator((database): AgentDagLeaseRenewResult => {
      const current = coordinatedLease(database, lease.workspace_id, lease.dag_id);
      if (!current) return { ok: false, reason: "unreadable" };
      if (current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token || current.status !== "active") {
        return { ok: false, reason: "mismatch" };
      }
      const next = { ...current, heartbeat_at: nowIso(), expires_at: new Date(Date.now() + duration).toISOString() };
      saveCoordinatedLease(database, next);
      return { ok: true, lease: next };
    });
    if (renewed.ok) mirrorCoordinatedLease(renewed.lease);
    return renewed;
  } catch (error) {
    // The heartbeat treats coordination I/O like an unreadable lease and uses
    // its existing bounded retry policy instead of throwing from a timer.
    if (process.env.MY_MATE_DEBUG_LEASE === "1") {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[agent-dag-lease] renew failed for ${lease.workspace_id}/${lease.dag_id}: ${message}`);
    }
    return { ok: false, reason: "unreadable" };
  }
}

export function requestAgentDagCancellation(workspaceId: string, dagId: string, reason: string): AgentDagExecutionLease | null {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => {
    const current = relationalLeaseRow(database.prepare("SELECT * FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=? AND status='active'").get(workspaceId, dagId));
    if (!current || !isActive(current)) return null;
    const requested = { ...current, cancel_requested_at: current.cancel_requested_at || nowIso(), cancel_reason: current.cancel_reason || reason.trim().slice(0, 2_000) || "Agent DAG cancellation requested." };
    database.prepare("UPDATE relational_agent_dag_execution_leases SET cancel_requested_at=?, cancel_reason=? WHERE lease_id=? AND status='active'").run(requested.cancel_requested_at, requested.cancel_reason, requested.lease_id);
    return requested;
  });
  if (relational !== undefined) { if (relational) mirrorCoordinatedLease(relational); return relational; }
  const requested = withFileLeaseCoordinator((database) => {
    const current = coordinatedLease(database, workspaceId, dagId);
    if (!isActive(current)) return null;
    const next = { ...current!, cancel_requested_at: current!.cancel_requested_at || nowIso(), cancel_reason: current!.cancel_reason || reason.trim().slice(0, 2_000) || "Agent DAG cancellation requested." };
    saveCoordinatedLease(database, next);
    return next;
  });
  if (requested) mirrorCoordinatedLease(requested);
  return requested;
}

export function releaseAgentDagLease(lease: AgentDagExecutionLease): boolean {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => Number((database.prepare("UPDATE relational_agent_dag_execution_leases SET status='released', heartbeat_at=?, expires_at=? WHERE lease_id=? AND workspace_id=? AND dag_id=? AND fencing_token=? AND status='active'").run(nowIso(), nowIso(), lease.lease_id, lease.workspace_id, lease.dag_id, lease.fencing_token) as { changes?: number }).changes || 0) === 1);
  if (relational !== undefined) { if (relational) mirrorCoordinatedLease({ ...lease, status: "released", expires_at: nowIso(), heartbeat_at: nowIso() }); return relational; }
  const released = withFileLeaseCoordinator((database) => {
    const current = coordinatedLease(database, lease.workspace_id, lease.dag_id);
    if (!current || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return null;
    const next = { ...current, status: "released" as const, heartbeat_at: nowIso(), expires_at: nowIso() };
    saveCoordinatedLease(database, next);
    return next;
  });
  if (released) mirrorCoordinatedLease(released);
  return Boolean(released);
}

/**
 * A runner must present the exact active generation before it mutates durable
 * DAG state.  A newer owner therefore fences an expired runner's late writes.
 */
export function assertAgentDagLeaseFence(input: Pick<AgentDagExecutionLease, "workspace_id" | "dag_id" | "lease_id" | "fencing_token">): boolean {
  const current = getAgentDagLease(input.workspace_id, input.dag_id);
  return Boolean(
    current &&
    current.status === "active" &&
    Date.parse(current.expires_at) > Date.now() &&
    current.lease_id === input.lease_id &&
    current.fencing_token === input.fencing_token,
  );
}

export function getAgentDagFencingToken(workspaceId: string, dagId: string): number {
  const relational = withWorkflowRuntimeRelationalPrimary((database) => Number((database.prepare("SELECT COALESCE(MAX(fencing_token),0) AS fencing_token FROM relational_agent_dag_execution_leases WHERE workspace_id=? AND dag_id=?").get(workspaceId, dagId) as { fencing_token?: unknown })?.fencing_token || 0));
  if (relational !== undefined) return relational;
  const coordinated = readCoordinatedFencingToken(workspaceId, dagId);
  return coordinated === undefined ? fileFencingToken(workspaceId, dagId) : coordinated;
}

export function reclaimExpiredAgentDagLease(workspaceId: string, dagId: string): boolean {
  const current = getAgentDagLease(workspaceId, dagId);
  if (!current || isActive(current)) return false;
  const timestamp = nowIso();
  const relational = withWorkflowRuntimeRelationalPrimary((database) => Number((database.prepare("UPDATE relational_agent_dag_execution_leases SET status='released', heartbeat_at=?, expires_at=? WHERE lease_id=? AND status='active' AND expires_at<=?").run(timestamp, timestamp, current.lease_id, timestamp) as { changes?: number }).changes || 0) === 1);
  if (relational !== undefined) return relational;
  const released = withFileLeaseCoordinator((database) => {
    const latest = coordinatedLease(database, workspaceId, dagId);
    if (!latest || isActive(latest) || latest.status !== "active") return null;
    const next = { ...latest, status: "released" as const, heartbeat_at: nowIso(), expires_at: nowIso() };
    saveCoordinatedLease(database, next);
    return next;
  });
  if (released) mirrorCoordinatedLease(released);
  return Boolean(released);
}
