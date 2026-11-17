import path from "node:path";
import {
  RUNTIME_WORKER_SPOOL_ACK_RETENTION_MS,
  RUNTIME_WORKER_SPOOL_DIR,
  RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS,
  RUNTIME_WORKER_SPOOL_MAX_RECORDS,
} from "../config.js";
import { getJsonStorageBackend } from "../storage-backend.js";
import { ensureDir, nowIso } from "../utils.js";
import type { ConversationTurnMessage, WorkerEvidence, WorkerEvent } from "../runtime-protocol.js";

export type RuntimeWorkerSpoolMessageKind = "worker.event" | "worker.evidence" | ConversationTurnMessage["kind"];
export type RuntimeWorkerSpoolPayload = WorkerEvent | WorkerEvidence | ConversationTurnMessage;

export interface RuntimeWorkerSpoolRecord {
  schema_version: 1;
  message_id: string;
  worker_id: string;
  kind: RuntimeWorkerSpoolMessageKind;
  job_id: string;
  run_id: string | null;
  node_run_id: string | null;
  turn_id?: string | null;
  sequence: number | null;
  payload: RuntimeWorkerSpoolPayload;
  created_at: string;
  attempts: number;
  acknowledged_at: string | null;
  replayed_at: string | null;
  status?: "pending" | "quarantined";
  last_error?: string | null;
  quarantined_at?: string | null;
}

function normalizeRecord(record: RuntimeWorkerSpoolRecord): RuntimeWorkerSpoolRecord {
  return {
    ...record,
    status: record.status === "quarantined" ? "quarantined" : "pending",
    last_error: typeof record.last_error === "string" ? record.last_error : null,
    quarantined_at: typeof record.quarantined_at === "string" ? record.quarantined_at : null,
  };
}

function recordPath(messageId: string): string {
  return path.join(RUNTIME_WORKER_SPOOL_DIR, `${encodeURIComponent(messageId)}.json`);
}

function listRecords(): RuntimeWorkerSpoolRecord[] {
  const storage = getJsonStorageBackend();
  ensureDir(RUNTIME_WORKER_SPOOL_DIR);
  return storage
    .listJsonFiles(RUNTIME_WORKER_SPOOL_DIR)
    .map((file) => normalizeRecord(storage.readJson<RuntimeWorkerSpoolRecord>(file)))
    .filter((record) => record.schema_version === 1 && typeof record.message_id === "string");
}

function samePayload(left: RuntimeWorkerSpoolPayload, right: RuntimeWorkerSpoolPayload): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Remove acknowledged records first, while never evicting an unacknowledged message. */
export function pruneRuntimeWorkerSpool(now = Date.now()): number {
  const storage = getJsonStorageBackend();
  const records = listRecords();
  const removable = records
    .filter((record) => record.acknowledged_at)
    .filter((record) => {
      const acknowledgedAt = Date.parse(record.acknowledged_at || "");
      return Number.isFinite(acknowledgedAt) && now - acknowledgedAt >= RUNTIME_WORKER_SPOOL_ACK_RETENTION_MS;
    })
    .sort((a, b) => (a.acknowledged_at || "").localeCompare(b.acknowledged_at || ""));
  let removed = 0;
  for (const record of removable) {
    storage.removeJson(recordPath(record.message_id));
    removed += 1;
  }
  return removed;
}

export function saveRuntimeWorkerSpoolRecord(
  record: RuntimeWorkerSpoolRecord,
): RuntimeWorkerSpoolRecord {
  const storage = getJsonStorageBackend();
  ensureDir(RUNTIME_WORKER_SPOOL_DIR);
  const filePath = recordPath(record.message_id);
  if (storage.exists(filePath)) {
    const existing = normalizeRecord(storage.readJson<RuntimeWorkerSpoolRecord>(filePath));
    if (
      existing.worker_id !== record.worker_id ||
      existing.kind !== record.kind ||
      existing.job_id !== record.job_id ||
      !samePayload(existing.payload, record.payload)
    ) {
      throw new Error(`Runtime worker spool message ${record.message_id} conflicts with an existing record.`);
    }
    return existing;
  }

  pruneRuntimeWorkerSpool();
  const count = listRecords().length;
  if (count >= RUNTIME_WORKER_SPOOL_MAX_RECORDS) {
    throw new Error(
      `Runtime worker spool capacity exhausted (${RUNTIME_WORKER_SPOOL_MAX_RECORDS} records); acknowledged records must be pruned before accepting more messages.`,
    );
  }
  storage.writeJson(filePath, record);
  return record;
}

export function getRuntimeWorkerSpoolRecord(messageId: string): RuntimeWorkerSpoolRecord | null {
  const storage = getJsonStorageBackend();
  const filePath = recordPath(messageId);
  return storage.exists(filePath)
    ? normalizeRecord(storage.readJson<RuntimeWorkerSpoolRecord>(filePath))
    : null;
}

export function listPendingRuntimeWorkerSpool(workerId?: string): RuntimeWorkerSpoolRecord[] {
  return listRecords()
    .filter((record) => !record.acknowledged_at && record.status !== "quarantined" && (!workerId || record.worker_id === workerId))
    .sort((a, b) => {
      const sameStream = a.worker_id === b.worker_id &&
        a.job_id === b.job_id &&
        a.kind === b.kind;
      return (sameStream ? (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) : 0) ||
        a.created_at.localeCompare(b.created_at) ||
        (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) ||
        a.message_id.localeCompare(b.message_id);
    });
}

export function acknowledgeRuntimeWorkerSpoolRecord(
  messageId: string,
  options: { replayed?: boolean; acknowledgedAt?: string } = {},
): RuntimeWorkerSpoolRecord | null {
  const record = getRuntimeWorkerSpoolRecord(messageId);
  if (!record) return null;
  const acknowledgedAt = options.acknowledgedAt || nowIso();
  const next: RuntimeWorkerSpoolRecord = {
    ...record,
    acknowledged_at: record.acknowledged_at || acknowledgedAt,
    replayed_at: options.replayed ? record.replayed_at || acknowledgedAt : record.replayed_at,
  };
  getJsonStorageBackend().writeJson(recordPath(messageId), next);
  return next;
}

export function recordRuntimeWorkerSpoolAttempt(
  messageId: string,
  options: { replayed?: boolean } = {},
): RuntimeWorkerSpoolRecord | null {
  const record = getRuntimeWorkerSpoolRecord(messageId);
  if (!record) return null;
  const attempts = record.attempts + 1;
  const exhausted = attempts >= RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS;
  const next: RuntimeWorkerSpoolRecord = {
    ...record,
    attempts,
    replayed_at: options.replayed ? record.replayed_at || nowIso() : record.replayed_at,
    // A sequence gap is retried on reconnect, so it does not pass through
    // recordRuntimeWorkerSpoolFailure. Bound those retries here as well;
    // otherwise a permanently missing message can keep a Worker in a
    // reconnect loop forever.
    status: exhausted ? "quarantined" : record.status,
    last_error: exhausted
      ? record.last_error || `Runtime worker spool sequence gap exceeded ${RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS} attempts.`
      : record.last_error,
    quarantined_at: exhausted ? record.quarantined_at || nowIso() : record.quarantined_at,
  };
  getJsonStorageBackend().writeJson(recordPath(messageId), next);
  return next;
}

/** Record a handler failure and quarantine a poison message after bounded delivery attempts. */
export function recordRuntimeWorkerSpoolFailure(
  messageId: string,
  error: unknown,
): RuntimeWorkerSpoolRecord | null {
  const record = getRuntimeWorkerSpoolRecord(messageId);
  if (!record) return null;
  const message = error instanceof Error ? error.message : String(error || "Unknown spool handler failure.");
  const next: RuntimeWorkerSpoolRecord = {
    ...record,
    last_error: message.slice(0, 2_000),
    status: record.attempts >= RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS ? "quarantined" : "pending",
    quarantined_at: record.attempts >= RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS
      ? record.quarantined_at || nowIso()
      : record.quarantined_at || null,
  };
  getJsonStorageBackend().writeJson(recordPath(messageId), next);
  return next;
}

export function listQuarantinedRuntimeWorkerSpool(workerId?: string): RuntimeWorkerSpoolRecord[] {
  return listRecords()
    .filter((record) => record.status === "quarantined" && (!workerId || record.worker_id === workerId))
    .sort((a, b) => (a.quarantined_at || a.created_at).localeCompare(b.quarantined_at || b.created_at));
}

export function clearAcknowledgedRuntimeWorkerSpool(): number {
  return pruneRuntimeWorkerSpool(Date.now() + RUNTIME_WORKER_SPOOL_ACK_RETENTION_MS);
}
