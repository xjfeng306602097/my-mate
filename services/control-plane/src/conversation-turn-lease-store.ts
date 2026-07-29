import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CONVERSATION_TURN_LEASES_DIR } from "./config.js";
import { nowIso } from "./utils.js";

export interface ConversationTurnLease {
  schema_version: 1 | 2;
  lease_id: string;
  fencing_token: number;
  workspace_id: string;
  session_id: string;
  owner_id: string;
  /** Host and PID are deliberately explicit: opaque owner IDs are never reclaimed early. */
  owner_host?: string | null;
  owner_pid?: number | null;
  /** Process generation prevents a persisted lease from being mistaken for a new runtime instance. */
  instance_epoch?: string | null;
  request_id: string | null;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  status: "active" | "released";
}

const DEFAULT_TTL_MS = 120_000;
const INSTANCE_EPOCH = randomUUID();

function leasePath(workspaceId: string, sessionId: string): string {
  return path.join(
    CONVERSATION_TURN_LEASES_DIR,
    encodeURIComponent(workspaceId),
    `${encodeURIComponent(sessionId)}.json`,
  );
}

function fencePath(workspaceId: string, sessionId: string): string {
  return path.join(
    CONVERSATION_TURN_LEASES_DIR,
    encodeURIComponent(workspaceId),
    `${encodeURIComponent(sessionId)}.fence.json`,
  );
}

function readLease(filePath: string): ConversationTurnLease | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as ConversationTurnLease;
  } catch {
    return null;
  }
}

function writeLease(filePath: string, lease: ConversationTurnLease): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, filePath);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original error */ }
  }
}

function active(lease: ConversationTurnLease | null, now = Date.now()): boolean {
  return !!lease && lease.status === "active" && Date.parse(lease.expires_at) > now;
}

function sameHost(host: string | null | undefined): boolean {
  return typeof host === "string" && host.trim().toLowerCase() === os.hostname().trim().toLowerCase();
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means that the process exists but this account cannot signal it.
    // Any unrecognised platform error is kept exclusive rather than risking a
    // duplicate turn. ESRCH is the only positive evidence of a dead owner.
    return !(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ESRCH");
  }
}

/**
 * Reclaiming an active lease before its TTL is safe only when it was written by
 * this host and the owning PID has exited. Remote and legacy/opaque owners are
 * intentionally left to the TTL so a shared data directory remains safe.
 */
function reclaimableDeadLocalOwner(lease: ConversationTurnLease | null): boolean {
  if (!lease || !active(lease) || !sameHost(lease.owner_host)) return false;
  const ownerPid = lease.owner_pid;
  if (typeof ownerPid !== "number" || !Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) return false;
  return !processIsAlive(ownerPid);
}

function nextFencingToken(workspaceId: string, sessionId: string): number {
  const target = fencePath(workspaceId, sessionId);
  let current = 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { fencing_token?: unknown };
    const value = Number(parsed.fencing_token);
    if (Number.isInteger(value) && value > 0) current = value;
  } catch {
    // The first turn has no persisted generation yet.
  }
  const fencingToken = current + 1;
  const temporary = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, fencing_token: fencingToken, updated_at: nowIso() }, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original error */ }
  }
  return fencingToken;
}

function leaseTtlMs(input?: number): number {
  const configured = Number(process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS || DEFAULT_TTL_MS);
  return Math.max(1_000, Number.isFinite(input) && input ? input : configured);
}

export function getConversationTurnLease(workspaceId: string, sessionId: string): ConversationTurnLease | null {
  return readLease(leasePath(workspaceId, sessionId));
}

export function isConversationTurnLeaseActive(lease: ConversationTurnLease | null, now = Date.now()): boolean {
  return active(lease, now) && !reclaimableDeadLocalOwner(lease);
}

export function acquireConversationTurnLease(input: {
  workspaceId: string;
  sessionId: string;
  ownerId?: string;
  requestId?: string | null;
  ttlMs?: number;
}): ConversationTurnLease | null {
  const filePath = leasePath(input.workspaceId, input.sessionId);
  const ownerId = input.ownerId || `${os.hostname()}:${process.pid}:${randomUUID()}`;
  const ttlMs = leaseTtlMs(input.ttlMs);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = readLease(filePath);
    if (active(current) && !reclaimableDeadLocalOwner(current)) return null;
    if (fs.existsSync(filePath) && (!current || !active(current))) {
      try { fs.rmSync(filePath, { force: true }); } catch { /* retry below */ }
    }
    if (fs.existsSync(filePath) && reclaimableDeadLocalOwner(current)) {
      try { fs.rmSync(filePath, { force: true }); } catch { /* retry below */ }
    }
    const timestamp = nowIso();
    const lease: ConversationTurnLease = {
      schema_version: 2,
      lease_id: randomUUID(),
      fencing_token: nextFencingToken(input.workspaceId, input.sessionId),
      workspace_id: input.workspaceId,
      session_id: input.sessionId,
      owner_id: ownerId,
      owner_host: os.hostname(),
      owner_pid: process.pid,
      instance_epoch: INSTANCE_EPOCH,
      request_id: input.requestId?.trim() || null,
      acquired_at: timestamp,
      heartbeat_at: timestamp,
      expires_at: new Date(Date.now() + ttlMs).toISOString(),
      status: "active",
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      const fd = fs.openSync(filePath, "wx");
      try { fs.writeFileSync(fd, `${JSON.stringify(lease, null, 2)}\n`, "utf8"); } finally { fs.closeSync(fd); }
      return lease;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && String((error as { code?: unknown }).code) === "EEXIST")) throw error;
      if (active(readLease(filePath))) return null;
    }
  }
  return null;
}

export function renewConversationTurnLease(lease: ConversationTurnLease, ttlMs?: number): ConversationTurnLease | null {
  const filePath = leasePath(lease.workspace_id, lease.session_id);
  const current = readLease(filePath);
  if (!current || current.status !== "active" || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return null;
  const renewed: ConversationTurnLease = {
    ...current,
    heartbeat_at: nowIso(),
    expires_at: new Date(Date.now() + leaseTtlMs(ttlMs)).toISOString(),
  };
  writeLease(filePath, renewed);
  return renewed;
}

export function releaseConversationTurnLease(lease: ConversationTurnLease): boolean {
  const filePath = leasePath(lease.workspace_id, lease.session_id);
  const current = readLease(filePath);
  if (!current || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return false;
  writeLease(filePath, { ...current, status: "released", heartbeat_at: nowIso(), expires_at: nowIso() });
  return true;
}

/** Return false when a newer owner has fenced this turn. */
export function assertConversationTurnLeaseFence(lease: ConversationTurnLease): boolean {
  const current = getConversationTurnLease(lease.workspace_id, lease.session_id);
  return Boolean(
    current &&
    active(current) &&
    current.lease_id === lease.lease_id &&
    current.fencing_token === lease.fencing_token,
  );
}
