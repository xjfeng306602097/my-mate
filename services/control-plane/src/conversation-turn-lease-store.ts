import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { CONVERSATION_TURN_LEASES_DIR } from "./config.js";
import { isConversationCompatibilityWriteDisabled } from "./relational/compatibility-write-gate.js";
import { nowIso } from "./utils.js";
import {
  acquirePrimaryConversationTurnLease,
  readPrimaryConversationTurnLease,
  updatePrimaryConversationTurnLease,
} from "./relational/conversation/primary-store.js";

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
  /** Canonical request payload digest binds a retry to the original command. */
  request_digest?: string | null;
  acquired_at: string;
  heartbeat_at: string;
  heartbeat_sequence?: number;
  ttl_ms?: number;
  expires_at: string;
  status: "active" | "released";
  cancel_requested_at?: string | null;
  cancel_reason?: string | null;
}

/** A Turn may spend several minutes inside a bounded Workspace command. Keep
 * the lease longer than the command budget; dead local owners are still
 * reclaimed immediately by reclaimableDeadLocalOwner(). */
export const DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS = 30 * 60_000;
const INSTANCE_EPOCH = randomUUID();
const heartbeatObservations = new Map<string, {
  heartbeat: string;
  observed_at_ns: bigint;
}>();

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
    replaceFileWithRetry(temporary, filePath);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original error */ }
  }
}

function replaceFileWithRetry(temporary: string, target: string): void {
  // Windows can briefly hold the destination while another test/runtime
  // snapshot is closing it. Keep the write atomic and retry only transient
  // replacement errors; never delete the target before a successful rename.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temporary, target);
      return;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code || "")
        : "";
      if (!new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]).has(code) || attempt === 5) {
        throw error;
      }
      const delay = 5 * (attempt + 1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function observedHeartbeat(lease: ConversationTurnLease): string {
  return `${lease.heartbeat_sequence ?? 0}:${lease.heartbeat_at}`;
}

function observedTtlMs(lease: ConversationTurnLease): number {
  if (typeof lease.ttl_ms === "number" && Number.isFinite(lease.ttl_ms) && lease.ttl_ms >= 1_000) {
    return lease.ttl_ms;
  }
  const inferred = Date.parse(lease.expires_at) - Date.parse(lease.heartbeat_at);
  return Math.max(1_000, Number.isFinite(inferred) && inferred > 0 ? inferred : DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS);
}

function active(lease: ConversationTurnLease | null, legacyNow = Date.now()): boolean {
  if (!lease || lease.status !== "active") {
    if (lease) heartbeatObservations.delete(lease.lease_id);
    return false;
  }
  if (lease.schema_version === 1) return Date.parse(lease.expires_at) > legacyNow;
  const nowNs = process.hrtime.bigint();
  const heartbeat = observedHeartbeat(lease);
  const observed = heartbeatObservations.get(lease.lease_id);
  if (!observed || observed.heartbeat !== heartbeat) {
    heartbeatObservations.set(lease.lease_id, { heartbeat, observed_at_ns: nowNs });
    return true;
  }
  const elapsedMs = Number(nowNs - observed.observed_at_ns) / 1_000_000;
  if (elapsedMs < observedTtlMs(lease)) return true;
  // Keep the expired observation until a heartbeat changes or the lease is
  // released; deleting it makes the next reader treat this same stale lease
  // as newly observed and alive for another TTL.
  return false;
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

export function currentConversationTurnLeaseInstanceEpoch(): string {
  return INSTANCE_EPOCH;
}

/**
 * Reclaiming an active lease before its TTL is safe only when it was written by
 * this host and the owning process has exited. When a container or host restarts
 * and reuses the same PID (e.g. Docker PID 1), a persisted non-empty
 * instance_epoch different from this process's INSTANCE_EPOCH proves the prior
 * owner exited, since only one live process on this host can hold process.pid.
 * Remote and legacy/opaque owners remain governed by the TTL so a shared data
 * directory stays safe.
 */
function reclaimableDeadLocalOwner(lease: ConversationTurnLease | null): boolean {
  if (!lease || !active(lease) || !sameHost(lease.owner_host)) return false;
  const ownerPid = lease.owner_pid;
  if (typeof ownerPid !== "number" || !Number.isInteger(ownerPid) || ownerPid <= 0) return false;
  if (ownerPid === process.pid) {
    const priorEpoch = typeof lease.instance_epoch === "string" ? lease.instance_epoch.trim() : "";
    return Boolean(priorEpoch) && priorEpoch !== INSTANCE_EPOCH;
  }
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
    replaceFileWithRetry(temporary, target);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original error */ }
  }
  return fencingToken;
}

function leaseTtlMs(input?: number): number {
  const configured = Number(process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS || DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS);
  return Math.max(1_000, Number.isFinite(input) && input ? input : configured);
}

export function resolveConversationTurnLeaseTtlMs(value = process.env.MY_MATE_CONVERSATION_TURN_LEASE_TTL_MS): number {
  const configured = Number(value);
  return Math.max(
    1_000,
    Number.isFinite(configured) && configured > 0
      ? Math.trunc(configured)
      : DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS,
  );
}

export function getConversationTurnLease(workspaceId: string, sessionId: string): ConversationTurnLease | null {
  const relational = readPrimaryConversationTurnLease(sessionId);
  if (relational !== undefined) return relational?.workspace_id === workspaceId ? relational : null;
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
  requestDigest?: string | null;
  ttlMs?: number;
}): ConversationTurnLease | null {
  const ownerId = input.ownerId || `${os.hostname()}:${process.pid}:${randomUUID()}`;
  const ttlMs = leaseTtlMs(input.ttlMs);
  const relationalCurrent = readPrimaryConversationTurnLease(input.sessionId);
  if (relationalCurrent !== undefined) {
    if (active(relationalCurrent) && !reclaimableDeadLocalOwner(relationalCurrent)) return null;
    const timestamp = nowIso();
    const acquired = acquirePrimaryConversationTurnLease({
      lease: {
        schema_version: 2,
        workspace_id: input.workspaceId,
        session_id: input.sessionId,
        owner_id: ownerId,
        owner_host: os.hostname(),
        owner_pid: process.pid,
        instance_epoch: INSTANCE_EPOCH,
        request_id: input.requestId?.trim() || null,
        request_digest: input.requestDigest?.trim() || null,
        acquired_at: timestamp,
        heartbeat_at: timestamp,
        heartbeat_sequence: 1,
        ttl_ms: ttlMs,
        expires_at: new Date(Date.now() + ttlMs).toISOString(),
        status: "active",
        cancel_requested_at: null,
        cancel_reason: null,
      },
      replace: relationalCurrent ? {
        lease_id: relationalCurrent.lease_id,
        fencing_token: relationalCurrent.fencing_token,
        heartbeat_sequence: relationalCurrent.heartbeat_sequence,
      } : null,
    }) || null;
    if (acquired && !isConversationCompatibilityWriteDisabled()) writeLease(leasePath(input.workspaceId, input.sessionId), acquired);
    return acquired;
  }
  const filePath = leasePath(input.workspaceId, input.sessionId);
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
      request_digest: input.requestDigest?.trim() || null,
      acquired_at: timestamp,
      heartbeat_at: timestamp,
      heartbeat_sequence: 1,
      ttl_ms: ttlMs,
      expires_at: new Date(Date.now() + ttlMs).toISOString(),
      status: "active",
      cancel_requested_at: null,
      cancel_reason: null,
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
  const relationalCurrent = readPrimaryConversationTurnLease(lease.session_id);
  if (relationalCurrent !== undefined) {
    if (!relationalCurrent || !active(relationalCurrent) || relationalCurrent.lease_id !== lease.lease_id ||
        relationalCurrent.fencing_token !== lease.fencing_token) return null;
    const renewedTtlMs = leaseTtlMs(ttlMs);
    const renewed: ConversationTurnLease = {
      ...relationalCurrent,
      heartbeat_at: nowIso(),
      heartbeat_sequence: (relationalCurrent.heartbeat_sequence || 0) + 1,
      ttl_ms: renewedTtlMs,
      expires_at: new Date(Date.now() + renewedTtlMs).toISOString(),
    };
    if (!updatePrimaryConversationTurnLease(renewed)) return null;
    if (!isConversationCompatibilityWriteDisabled()) writeLease(leasePath(renewed.workspace_id, renewed.session_id), renewed);
    return renewed;
  }
  const filePath = leasePath(lease.workspace_id, lease.session_id);
  const current = readLease(filePath);
  if (!current || !active(current) || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return null;
  const renewedTtlMs = leaseTtlMs(ttlMs);
  const renewed: ConversationTurnLease = {
    ...current,
    heartbeat_at: nowIso(),
    heartbeat_sequence: (current.heartbeat_sequence || 0) + 1,
    ttl_ms: renewedTtlMs,
    expires_at: new Date(Date.now() + renewedTtlMs).toISOString(),
  };
  writeLease(filePath, renewed);
  return renewed;
}

const cancellationEvents = new EventEmitter();

/** Local wakeup follows durable cancellation; other processes still poll the lease. */
export function subscribeConversationTurnCancellation(lease: ConversationTurnLease, listener: (current: ConversationTurnLease) => void): () => void {
  const receive = (current: ConversationTurnLease) => {
    if (current.workspace_id === lease.workspace_id && current.session_id === lease.session_id
      && current.fencing_token === lease.fencing_token && current.cancel_requested_at) listener(current);
  };
  cancellationEvents.on(lease.lease_id, receive);
  try {
    const current = getConversationTurnLease(lease.workspace_id, lease.session_id);
    if (current?.lease_id === lease.lease_id) receive(current);
  } catch (error) { cancellationEvents.off(lease.lease_id, receive); throw error; }
  // Cancellation latency must not scale with the 30-minute ownership TTL.
  // Reads only; durable heartbeat writes retain their existing cadence.
  const poll = setInterval(() => {
    try {
      const current = getConversationTurnLease(lease.workspace_id, lease.session_id);
      if (current?.lease_id === lease.lease_id) receive(current);
    } catch { /* The ownership heartbeat still fences unavailable leases. */ }
  }, 1_000);
  poll.unref();
  return () => { clearInterval(poll); cancellationEvents.off(lease.lease_id, receive); };
}

export function requestConversationTurnCancellation(input: {
  workspaceId: string;
  sessionId: string;
  reason: string;
  requestId?: string | null;
}): ConversationTurnLease | null {
  const relationalCurrent = readPrimaryConversationTurnLease(input.sessionId);
  if (relationalCurrent !== undefined) {
    if (relationalCurrent?.workspace_id !== input.workspaceId || !isConversationTurnLeaseActive(relationalCurrent)) return null;
    if (input.requestId?.trim() && relationalCurrent!.request_id !== input.requestId.trim()) return null;
    const requested: ConversationTurnLease = {
      ...relationalCurrent!,
      cancel_requested_at: relationalCurrent!.cancel_requested_at || nowIso(),
      cancel_reason: input.reason.trim().slice(0, 2_000) || "Conversation interruption requested.",
    };
    if (!updatePrimaryConversationTurnLease(requested)) return null;
    if (!isConversationCompatibilityWriteDisabled()) writeLease(leasePath(requested.workspace_id, requested.session_id), requested);
    cancellationEvents.emit(requested.lease_id, requested);
    return requested;
  }
  const filePath = leasePath(input.workspaceId, input.sessionId);
  const current = readLease(filePath);
  if (!isConversationTurnLeaseActive(current)) return null;
  if (input.requestId?.trim() && current!.request_id !== input.requestId.trim()) return null;
  const requested: ConversationTurnLease = {
    ...current!,
    cancel_requested_at: current!.cancel_requested_at || nowIso(),
    cancel_reason: input.reason.trim().slice(0, 2_000) || "Conversation interruption requested.",
  };
  writeLease(filePath, requested);
  cancellationEvents.emit(requested.lease_id, requested);
  return requested;
}

export function releaseConversationTurnLease(lease: ConversationTurnLease): boolean {
  const relationalCurrent = readPrimaryConversationTurnLease(lease.session_id);
  if (relationalCurrent !== undefined) {
    if (!relationalCurrent || relationalCurrent.lease_id !== lease.lease_id || relationalCurrent.fencing_token !== lease.fencing_token) return false;
    const timestamp = nowIso();
    const released = { ...relationalCurrent, status: "released" as const, heartbeat_at: timestamp, expires_at: timestamp };
    const updated = updatePrimaryConversationTurnLease(released);
    if (updated) {
      if (!isConversationCompatibilityWriteDisabled()) writeLease(leasePath(released.workspace_id, released.session_id), released);
      heartbeatObservations.delete(relationalCurrent.lease_id);
    }
    return updated;
  }
  const filePath = leasePath(lease.workspace_id, lease.session_id);
  const current = readLease(filePath);
  if (!current || current.lease_id !== lease.lease_id || current.fencing_token !== lease.fencing_token) return false;
  writeLease(filePath, { ...current, status: "released", heartbeat_at: nowIso(), expires_at: nowIso() });
  heartbeatObservations.delete(current.lease_id);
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
