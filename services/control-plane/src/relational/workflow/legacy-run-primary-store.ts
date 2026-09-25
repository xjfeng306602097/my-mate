import { withWorkflowRuntimeRelationalPrimary } from "./primary-store.js";
import type { RelationalDatabase } from "../../db/sqlite-database.js";
import type { EventRecord, RunRecord } from "../../types.js";

type Row = Record<string, unknown>;
const TABLES = ["relational_runs", "relational_events"];
function ready(database: { prepare(sql: string): { get(...args: unknown[]): unknown } }): boolean {
  return TABLES.every((name) => Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)));
}
function decode<T>(value: unknown, entity: string): T {
  try { return JSON.parse(String(value)) as T; } catch (error) { throw new Error(`Workflow relational ${entity} record is invalid: ${error instanceof Error ? error.message : String(error)}`); }
}
function withRuns<T>(operation: (database: RelationalDatabase) => T): T | undefined {
  return withWorkflowRuntimeRelationalPrimary((database) => { if (!ready(database)) throw new Error("WORKFLOW_RUNTIME_RELATIONAL_CUTOVER_INCOMPLETE: run/event tables are missing."); return operation(database); });
}

export function readPrimaryRun(runId: string): RunRecord | null | undefined {
  return withRuns((db) => { const row = db.prepare("SELECT record_json FROM relational_runs WHERE run_id=?").get(runId) as Row | undefined; return row ? decode<RunRecord>(row.record_json, "run") : null; });
}
export function listPrimaryRuns(workspaceId?: string): RunRecord[] | undefined {
  return withRuns((db) => {
    const rows = workspaceId ? db.prepare("SELECT record_json FROM relational_runs WHERE workspace_id=? ORDER BY created_at DESC, run_id DESC").all(workspaceId) : db.prepare("SELECT record_json FROM relational_runs ORDER BY created_at DESC, run_id DESC").all();
    return rows.map((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Workflow relational run query returned an invalid row.");
      return decode<RunRecord>((row as Row).record_json, "run");
    });
  });
}
export function writePrimaryRun(run: RunRecord): boolean {
  return withRuns((db) => { db.prepare(`INSERT INTO relational_runs(run_id,workspace_id,status,created_at,updated_at,finished_at,last_event_id,record_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET workspace_id=excluded.workspace_id,status=excluded.status,updated_at=excluded.updated_at,finished_at=excluded.finished_at,last_event_id=excluded.last_event_id,record_json=excluded.record_json`).run(run.run_id, run.workspace_id, run.status, run.created_at, run.updated_at, run.finished_at, run.last_event_id, JSON.stringify(run)); return true; }) === true;
}
export function readPrimaryRunEvent(runId: string, eventId: string): EventRecord | null | undefined {
  return withRuns((db) => { const row = db.prepare("SELECT record_json FROM relational_events WHERE run_id=? AND event_id=?").get(runId, eventId) as Row | undefined; return row ? decode<EventRecord>(row.record_json, "event") : null; });
}
export function listPrimaryRunEvents(runId: string): EventRecord[] | undefined {
  return withRuns((db) => db.prepare("SELECT record_json FROM relational_events WHERE run_id=? ORDER BY run_sequence ASC, created_at ASC, event_id ASC").all(runId).map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Workflow relational event query returned an invalid row.");
    return decode<EventRecord>((row as Row).record_json, "event");
  }));
}
export function writePrimaryRunEvent(event: EventRecord): EventRecord | undefined {
  return withRuns((db) => db.transaction(() => {
    const existing = db.prepare("SELECT record_json FROM relational_events WHERE run_id=? AND idempotency_key=?").get(event.run_id, event.idempotency_key || event.event_id) as Row | undefined;
    if (existing) return decode<EventRecord>(existing.record_json, "event");
    db.prepare("INSERT INTO relational_events(event_id,run_id,run_sequence,idempotency_key,type,created_at,record_json) VALUES(?,?,?,?,?,?,?)").run(event.event_id, event.run_id, event.run_sequence || 1, event.idempotency_key || event.event_id, event.type, event.created_at, JSON.stringify(event));
    return event;
  }));
}
