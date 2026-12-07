import { EVENTS_DIR, RUNS_DIR } from "../../config.js";
import path from "node:path";
import type { JsonStorageBackend } from "../../storage-backend.js";
import { getJsonStorageBackend } from "../../storage-backend.js";
import type { WorkflowSqlDatabase } from "../../relational/workflow/repository.js";
import { installWorkflowLegacyRunSchema } from "../../relational/workflow/legacy-run-schema.js";

export type WorkflowRunEventsCollection = "runs" | "events";
export interface WorkflowRunEventsRecord { collection: WorkflowRunEventsCollection; path: string; value: unknown; }
export interface WorkflowRunEventsIssue { collection: WorkflowRunEventsCollection; path: string; code: "malformed" | "write_failed"; detail: string; }
export interface WorkflowRunEventsBackfillReport { domain: "workflow-runtime"; mode: "backfill" | "parity"; sourceRecords: number; migrated: Record<string, number>; alreadyPresent: Record<string, number>; quarantined: WorkflowRunEventsIssue[]; mismatches: string[]; }

function object(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function text(value: unknown): string | null { return typeof value === "string" && value.trim() ? value.trim() : null; }
function timestamp(value: unknown): string { return text(value) || "1970-01-01T00:00:00.000Z"; }
function read(storage: JsonStorageBackend, collection: WorkflowRunEventsCollection, root: string): WorkflowRunEventsRecord[] {
  const files = storage.listJsonFiles(root);
  return files.flatMap((file) => { try { return [{ collection, path: file, value: storage.readJson(file) }]; } catch { return []; } });
}
function source(storage: JsonStorageBackend): WorkflowRunEventsRecord[] {
  const runs = read(storage, "runs", RUNS_DIR);
  const dirs = [...storage.listDirs(EVENTS_DIR), ...storage.listDirs(path.join(EVENTS_DIR, "_encoded"))];
  const events = dirs.flatMap((runDir) => read(storage, "events", runDir));
  return [...runs, ...events];
}
function bump(report: WorkflowRunEventsBackfillReport, collection: string, changed: number): void {
  const bucket = changed ? report.migrated : report.alreadyPresent;
  bucket[collection] = (bucket[collection] || 0) + 1;
}
function json(value: unknown): string { return JSON.stringify(value ?? {}); }

/**
 * Resolve the sequence used by the relational projection without changing the
 * legacy DTO.  Early versions of the JSON event writer did not persist
 * run_sequence at all, while a few retries wrote the same sequence twice.  A
 * relational UNIQUE(run_id, run_sequence) constraint quite correctly rejects
 * those values, so allocate deterministic gaps for only the malformed or
 * colliding rows.  The source path is part of the sort key to make repeated
 * cutovers stable even when the filesystem enumeration order changes.
 */
function resolveEventSequences(records: WorkflowRunEventsRecord[]): Map<WorkflowRunEventsRecord, number> {
  const resolved = new Map<WorkflowRunEventsRecord, number>();
  const byRun = new Map<string, WorkflowRunEventsRecord[]>();
  for (const record of records) {
    if (record.collection !== "events") continue;
    const value = object(record.value);
    const runId = value ? text(value.run_id) : null;
    if (!runId) continue;
    const bucket = byRun.get(runId) || [];
    bucket.push(record);
    byRun.set(runId, bucket);
  }
  for (const bucket of byRun.values()) {
    bucket.sort((left, right) => {
      const leftValue = object(left.value) || {};
      const rightValue = object(right.value) || {};
      const createdCompare = timestamp(leftValue.created_at).localeCompare(timestamp(rightValue.created_at));
      if (createdCompare !== 0) return createdCompare;
      const pathCompare = left.path.localeCompare(right.path);
      if (pathCompare !== 0) return pathCompare;
      return (text(leftValue.event_id) || "").localeCompare(text(rightValue.event_id) || "");
    });
    const occupied = new Set<number>();
    const pending: WorkflowRunEventsRecord[] = [];
    for (const record of bucket) {
      const value = object(record.value) || {};
      const candidate = Number(value.run_sequence);
      if (Number.isInteger(candidate) && candidate > 0 && !occupied.has(candidate)) {
        occupied.add(candidate);
        resolved.set(record, candidate);
      } else {
        pending.push(record);
      }
    }
    let next = 1;
    for (const record of pending) {
      while (occupied.has(next)) next += 1;
      occupied.add(next);
      resolved.set(record, next);
      next += 1;
    }
  }
  return resolved;
}

export function readWorkflowRunEventsJsonSource(storage: JsonStorageBackend = getJsonStorageBackend()): WorkflowRunEventsRecord[] { return source(storage); }

/** Backfill runs/events without changing the legacy JSON mirror. */
export function backfillWorkflowRunEvents(input: { database: WorkflowSqlDatabase; source?: WorkflowRunEventsRecord[]; mode?: "backfill" | "parity" }): WorkflowRunEventsBackfillReport {
  installWorkflowLegacyRunSchema(input.database);
  const records = input.source || source(getJsonStorageBackend());
  const eventSequences = resolveEventSequences(records);
  const report: WorkflowRunEventsBackfillReport = { domain: "workflow-runtime", mode: input.mode || "backfill", sourceRecords: records.length, migrated: {}, alreadyPresent: {}, quarantined: [], mismatches: [] };
  // Event files can survive retention of their run envelope. Materialize an
  // archived placeholder parent first so the append-only FK remains valid and
  // the original event payload stays queryable.
  const knownRuns = new Set(records.filter((record) => record.collection === "runs").map((record) => text(object(record.value)?.run_id)).filter((id): id is string => !!id));
  for (const raw of records.filter((record) => record.collection === "events")) {
    const value = object(raw.value); const runId = text(value?.run_id);
    if (!runId || knownRuns.has(runId)) continue;
    const createdAt = timestamp(value?.created_at);
    input.database.prepare(`INSERT OR IGNORE INTO relational_runs(run_id,workspace_id,status,created_at,updated_at,finished_at,last_event_id,record_json)
      VALUES(?,?,?,?,?,?,?,?)`).run(runId, text(value?.workspace_id) || "default", "completed", createdAt, createdAt, createdAt, text(value?.event_id), json({ run_id: runId, workspace_id: text(value?.workspace_id) || "default", status: "completed", created_at: createdAt, updated_at: createdAt, legacy_placeholder: true }));
    knownRuns.add(runId);
  }
  for (const raw of records) {
    const value = object(raw.value);
    if (!value) { report.quarantined.push({ collection: raw.collection, path: raw.path, code: "malformed", detail: "Legacy record must be an object." }); continue; }
    try {
      if (raw.collection === "runs") {
        const runId = text(value.run_id); if (!runId) throw new Error("run_id is required");
        const workspaceId = text(value.workspace_id) || "default";
        const created = timestamp(value.created_at); const updated = timestamp(value.updated_at || value.created_at);
        const result = input.database.prepare(`INSERT OR IGNORE INTO relational_runs(run_id,workspace_id,status,created_at,updated_at,finished_at,last_event_id,record_json) VALUES(?,?,?,?,?,?,?,?)`).run(runId, workspaceId, text(value.status) || "queued", created, updated, text(value.finished_at), text(value.last_event_id), json(value));
        bump(report, raw.collection, Number(result.changes || 0));
      } else {
        const eventId = text(value.event_id); const runId = text(value.run_id); if (!eventId || !runId) throw new Error("event_id and run_id are required");
        const sequence = eventSequences.get(raw);
        if (!sequence) throw new Error("run_sequence could not be resolved");
        const baseKey = text(value.idempotency_key) || eventId;
        const keyCollision = input.database.prepare("SELECT event_id FROM relational_events WHERE run_id=? AND idempotency_key=?").get(runId, baseKey) as { event_id?: unknown } | undefined;
        const key = keyCollision && String(keyCollision.event_id) !== eventId ? `${baseKey}:legacy:${eventId}` : baseKey;
        const result = input.database.prepare(`INSERT OR IGNORE INTO relational_events(event_id,run_id,run_sequence,idempotency_key,type,created_at,record_json) VALUES(?,?,?,?,?,?,?)`).run(eventId, runId, sequence, key, text(value.type) || "unknown", timestamp(value.created_at), json(value));
        bump(report, raw.collection, Number(result.changes || 0));
      }
    } catch (error) { report.quarantined.push({ collection: raw.collection, path: raw.path, code: "write_failed", detail: error instanceof Error ? error.message : String(error) }); }
  }
  if (report.mode === "parity") {
    for (const raw of records) {
      const value = object(raw.value); if (!value) continue;
      const key = raw.collection === "runs" ? text(value.run_id) : text(value.event_id);
      if (!key) continue;
      const row = raw.collection === "runs"
        ? input.database.prepare("SELECT record_json FROM relational_runs WHERE run_id=?").get(key) as { record_json?: unknown } | undefined
        : input.database.prepare("SELECT record_json FROM relational_events WHERE event_id=?").get(key) as { record_json?: unknown } | undefined;
      if (!row || JSON.stringify(JSON.parse(String(row.record_json))) !== JSON.stringify(value)) report.mismatches.push(`${raw.collection}:${key}`);
    }
  }
  return report;
}

export function parityWorkflowRunEvents(input: { database: WorkflowSqlDatabase; source?: WorkflowRunEventsRecord[] }): WorkflowRunEventsBackfillReport { return backfillWorkflowRunEvents({ ...input, mode: "parity" }); }
