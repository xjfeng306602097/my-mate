import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AGENT_DAG_LEASES_DIR } from "./config.js";
import { nowIso } from "./utils.js";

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

function nextFencingToken(workspaceId: string, dagId: string): number {
  const target = fencePath(workspaceId, dagId);
  let current = 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { fencing_token?: unknown };
    const value = Number(parsed.fencing_token);
    if (Number.isInteger(value) && value > 0) current = value;
  } catch {
    // The first lease has no persisted generation yet.
  }
  const fencingToken = current + 1;
  const temporary = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, fencing_token: fencingToken, updated_at: nowIso() }, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve original error */ }
  }
  return fencingToken;
}

export function getAgentDagLease(workspaceId: string, dagId: string): AgentDagExecutionLease | null {
  return readLease(leasePath(workspaceId, dagId));
}

export function acquireAgentDagLease(input: {
  workspaceId: string;
  dagId: string;
  ownerId?: string;
  ttlMs?: number;
}): AgentDagExecutionLease | null {
  const filePath = leasePath(input.workspaceId, input.dagId);
  const ttlMs = Math.max(100, input.ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
  const ownerId = input.ownerId || `${os.hostname()}:${process.pid}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = readLease(filePath);
    if (isActive(current)) return null;
    // Only delete when we positively read an expired/inactive lease. A
    // transient read failure (current === null while the file still exists)
    // must NOT delete a healthy lease; instead let openSync("wx") below fail
    // with EEXIST and re-read the winner.
    if (current && !isActive(current)) {
      try { fs.rmSync(filePath, { force: true }); } catch { /* retry below */ }
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let fd: number | null = null;
    let committed = false;
    try {
      try {
        fd = fs.openSync(filePath, "wx");
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : null;
        if (code !== "EEXIST") throw error;
        const winner = readLease(filePath);
        if (isActive(winner)) return null;
        continue;
      }
      const timestamp = nowIso();
      const lease: AgentDagExecutionLease = {
        schema_version: 1,
        lease_id: randomUUID(),
        // Advance the fencing generation only after the file is exclusively
        // claimed, so a failed acquire never leaves a spurious token behind.
        fencing_token: nextFencingToken(input.workspaceId, input.dagId),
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
      fs.writeFileSync(fd, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
      committed = true;
      return lease;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        if (!committed) { try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ } }
      }
    }
  }
  return null;
}

export type AgentDagLeaseRenewResult =
  | { ok: true; lease: AgentDagExecutionLease }
  | { ok: false; reason: "unreadable" | "mismatch" };

export function renewAgentDagLease(lease: AgentDagExecutionLease, ttlMs?: number): AgentDagLeaseRenewResult {
  const filePath = leasePath(lease.workspace_id, lease.dag_id);
  const current = readLease(filePath);
  if (!current) return { ok: false, reason: "unreadable" };
  if (current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token || current.status !== "active") {
    return { ok: false, reason: "mismatch" };
  }
  const duration = Math.max(100, ttlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
  const renewed = { ...current, heartbeat_at: nowIso(), expires_at: new Date(Date.now() + duration).toISOString() };
  writeLease(filePath, renewed);
  return { ok: true, lease: renewed };
}

export function requestAgentDagCancellation(workspaceId: string, dagId: string, reason: string): AgentDagExecutionLease | null {
  const filePath = leasePath(workspaceId, dagId);
  const current = readLease(filePath);
  if (!isActive(current)) return null;
  const requested = {
    ...current!,
    cancel_requested_at: current!.cancel_requested_at || nowIso(),
    cancel_reason: reason.trim().slice(0, 2_000) || "Agent DAG cancellation requested.",
  };
  writeLease(filePath, requested);
  return requested;
}

export function releaseAgentDagLease(lease: AgentDagExecutionLease): boolean {
  const filePath = leasePath(lease.workspace_id, lease.dag_id);
  const current = readLease(filePath);
  if (!current || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return false;
  writeLease(filePath, { ...current, status: "released", heartbeat_at: nowIso(), expires_at: nowIso() });
  return true;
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
  try {
    const parsed = JSON.parse(fs.readFileSync(fencePath(workspaceId, dagId), "utf8")) as { fencing_token?: unknown };
    const value = Number(parsed.fencing_token);
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export function reclaimExpiredAgentDagLease(workspaceId: string, dagId: string): boolean {
  const current = getAgentDagLease(workspaceId, dagId);
  if (!current || isActive(current)) return false;
  try { fs.rmSync(leasePath(workspaceId, dagId), { force: true }); return true; } catch { return false; }
}
