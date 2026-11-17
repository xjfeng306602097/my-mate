import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { RequestAuthContext } from "@my-mate/shared-types/identity";
import { DATA_DIR } from "./config.js";
import { openRelationalDatabase, type RelationalDatabase } from "./db/sqlite-database.js";
import type { UserScheduleRecord, UserScheduleRunRecord } from "./user-schedule-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import { getSession } from "./session-store.js";

type ExecutionPhase = "queued" | "claimed" | "observing" | "settled";
export interface ScheduleExecution {
  sequence: number;
  run: UserScheduleRunRecord;
  schedule: UserScheduleRecord;
  context: RequestAuthContext | null;
  phase: ExecutionPhase;
  lease_id: string | null;
  dispatched: boolean;
  revision: number;
  occurrence_key: string;
}

let queueDatabase: RelationalDatabase | null = null;
let connectionUsers = 0;
export function retainScheduleExecutionStore(): () => void {
  connectionUsers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--connectionUsers === 0) { queueDatabase?.close(); queueDatabase = null; }
  };
}
function withQueue<T>(operation: (db: RelationalDatabase) => T): T {
  const target = path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage/control-plane.sqlite3"));
  if (queueDatabase?.path !== target) {
    queueDatabase?.close();
    queueDatabase = null;
    const db = openRelationalDatabase(target);
    try {
      // Like the conversation inbox, scheduling needs atomic claims even when
      // the compatibility store uses file-json. No provider secrets enter this table.
      db.exec(`CREATE TABLE IF NOT EXISTS user_schedule_executions (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
        run_json TEXT NOT NULL, schedule_json TEXT NOT NULL, context_json TEXT,
        phase TEXT NOT NULL, available_at TEXT NOT NULL, lease_id TEXT, owner_host TEXT,
        owner_pid INTEGER, expires_at TEXT, dispatched INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0, notified_status TEXT,
        UNIQUE(workspace_id,schedule_id,occurrence_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS user_schedule_execution_queue ON user_schedule_executions(phase,available_at,sequence);
      CREATE INDEX IF NOT EXISTS user_schedule_execution_owner ON user_schedule_executions(workspace_id,schedule_id,phase);
      CREATE TABLE IF NOT EXISTS user_schedule_execution_keys (
        workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES user_schedule_executions(run_id),
        PRIMARY KEY(workspace_id,schedule_id,occurrence_key)
      ) STRICT;`);
      queueDatabase = db;
    } catch (error) { db.close(); throw error; }
  }
  // Calls and transactions are synchronous. One path-bound connection avoids
  // repeating WAL setup and schema probes for every heartbeat/state write.
  try { return operation(queueDatabase!); }
  finally {
    // History reads and administrative exports must not pin a database file.
    if (!connectionUsers) { queueDatabase?.close(); queueDatabase = null; }
  }
}

function execution(value: unknown): ScheduleExecution {
  const row = value as Record<string, unknown>;
  return { sequence: Number(row.sequence), run: JSON.parse(String(row.run_json)), schedule: JSON.parse(String(row.schedule_json)),
    context: row.context_json ? JSON.parse(String(row.context_json)) : null, phase: row.phase as ExecutionPhase,
    lease_id: row.lease_id == null ? null : String(row.lease_id), dispatched: Boolean(row.dispatched), revision: Number(row.revision), occurrence_key: String(row.occurrence_key) };
}

export function enqueueScheduleExecution(input: {
  schedule: UserScheduleRecord; scheduledFor: string; occurrenceKey: string;
  context: RequestAuthContext | null; legacyRun?: UserScheduleRunRecord; now?: Date;
}): ScheduleExecution {
  return withQueue(db => db.transaction(() => {
    const existing = db.prepare(`SELECT e.* FROM user_schedule_execution_keys k JOIN user_schedule_executions e ON e.run_id=k.run_id
      WHERE k.workspace_id=? AND k.schedule_id=? AND k.occurrence_key=?`)
      .get(input.schedule.workspace_id, input.schedule.schedule_id, input.occurrenceKey)
      || db.prepare("SELECT * FROM user_schedule_executions WHERE workspace_id=? AND schedule_id=? AND occurrence_key=?")
        .get(input.schedule.workspace_id, input.schedule.schedule_id, input.occurrenceKey);
    if (existing) return execution(existing);
    const active = db.prepare("SELECT * FROM user_schedule_executions WHERE workspace_id=? AND schedule_id=? AND phase<>'settled' ORDER BY sequence")
      .all(input.schedule.workspace_id, input.schedule.schedule_id).map(execution);
    const reusable = input.legacyRun ? undefined : input.schedule.concurrency_policy.mode === "queue_one" ? active.find(item => item.phase === "queued" && !item.run.cancel_requested_at) : active[0];
    if (reusable) {
      // Coalesced triggers retain their receipt after the shared run settles.
      db.prepare("INSERT INTO user_schedule_execution_keys(workspace_id,schedule_id,occurrence_key,run_id) VALUES(?,?,?,?)")
        .run(input.schedule.workspace_id, input.schedule.schedule_id, input.occurrenceKey, reusable.run.run_id);
      return reusable;
    }
    const now = (input.now || new Date()).toISOString();
    const key = createHash("sha256").update(JSON.stringify([input.schedule.workspace_id, input.schedule.schedule_id, input.occurrenceKey])).digest("hex");
    const run: UserScheduleRunRecord = input.legacyRun || {
      run_id: `schedule_run_${key}`, schedule_id: input.schedule.schedule_id, workspace_id: input.schedule.workspace_id,
      scheduled_for: input.scheduledFor, status: "queued", session_id: null, assistant_message_id: null,
      error_code: null, error_message: null, queued_at: now, started_at: null, finished_at: null, attempt: 0,
    };
    const phase: ExecutionPhase = input.legacyRun
      ? ["completed", "failed", "cancelled"].includes(run.status) ? "settled" : "observing"
      : "queued";
    db.prepare(`INSERT INTO user_schedule_executions(run_id,workspace_id,schedule_id,occurrence_key,run_json,schedule_json,context_json,phase,available_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(run.run_id, run.workspace_id, run.schedule_id, input.occurrenceKey,
      JSON.stringify(run), JSON.stringify(input.schedule), input.context ? JSON.stringify({ ...input.context, memberships: [input.context.selected_workspace] }) : null, phase, now);
    return execution(db.prepare("SELECT * FROM user_schedule_executions WHERE run_id=?").get(run.run_id));
  }));
}

export function listScheduleExecutions(input: { workspaceId?: string; scheduleId?: string; activeOnly?: boolean } = {}): ScheduleExecution[] {
  return withQueue(db => db.prepare(`SELECT * FROM user_schedule_executions WHERE (? IS NULL OR workspace_id=?)
    AND (? IS NULL OR schedule_id=?) AND (?=0 OR phase<>'settled') ORDER BY sequence DESC LIMIT ?`)
    .all(input.workspaceId ?? null, input.workspaceId ?? null, input.scheduleId ?? null, input.scheduleId ?? null, input.activeOnly ? 1 : 0, input.activeOnly ? -1 : 500).map(execution));
}

export function getScheduleExecution(workspaceId: string, runId: string): ScheduleExecution | null {
  return withQueue(db => {
    const row = db.prepare("SELECT * FROM user_schedule_executions WHERE workspace_id=? AND run_id=?").get(workspaceId, runId);
    return row ? execution(row) : null;
  });
}

/** Cancellation is an independent durable intent; it must not fence a draining owner. */
export function requestScheduleExecutionCancellation(workspaceId: string, scheduleId: string, runId: string, reason: string): ScheduleExecution | null {
  return withQueue(db => db.transaction(() => {
    const row = db.prepare("SELECT * FROM user_schedule_executions WHERE workspace_id=? AND schedule_id=? AND run_id=?").get(workspaceId, scheduleId, runId);
    if (!row) return null;
    const entry = execution(row);
    if (entry.phase === "settled" || entry.run.cancel_requested_at) return entry;
    entry.run = { ...entry.run, cancel_requested_at: new Date().toISOString(), cancel_reason: reason.trim().slice(0, 2_000) || "Task cancelled by the user." };
    db.prepare("UPDATE user_schedule_executions SET run_json=? WHERE sequence=?").run(JSON.stringify(entry.run), entry.sequence);
    return entry;
  }));
}

function hasActiveTurn(entry: ScheduleExecution): boolean {
  if (!entry.run.session_id || !isConversationTurnLeaseActive(getConversationTurnLease(entry.run.workspace_id, entry.run.session_id))) return false;
  const session = entry.run.session_id ? getSession(entry.run.session_id) : null;
  return !!session && session.workspace_id === entry.run.workspace_id
    && (!session.metadata.schedule_run_id || session.metadata.schedule_run_id === entry.run.run_id);
}

export function claimScheduleExecution(owner: string, concurrency: number, now = new Date(), ttlMs = 30_000): ScheduleExecution | null {
  return withQueue(db => db.transaction(() => {
    // A stale owner may finish late; clearing its lease fences every later write.
    for (const raw of db.prepare("SELECT * FROM user_schedule_executions WHERE phase='claimed'").all()) {
      const row = raw as Record<string, unknown>;
      let dead = false;
      if (row.owner_host === os.hostname() && Number(row.owner_pid) !== process.pid) {
        try { process.kill(Number(row.owner_pid), 0); } catch (error) { dead = (error as NodeJS.ErrnoException).code === "ESRCH"; }
      }
      if (!dead && String(row.expires_at) > now.toISOString()) continue;
      const entry = execution(row);
      // A queue heartbeat can expire while the independently owned turn is
      // still running. Keep its claim (and capacity) until that turn releases.
      if (entry.dispatched && hasActiveTurn(entry)) continue;
      const run = { ...entry.run, status: entry.dispatched ? "recovery_required" as const : "queued" as const,
        error_code: entry.dispatched ? "schedule_execution_interrupted" : null,
        error_message: entry.dispatched ? "Execution was interrupted. Reconcile the saved session before continuing." : null };
      db.prepare("UPDATE user_schedule_executions SET phase=?,run_json=?,lease_id=NULL,expires_at=NULL,revision=revision+1 WHERE sequence=?")
        .run(entry.dispatched ? "observing" : "queued", JSON.stringify(run), entry.sequence);
    }
    const occupied = (db.prepare("SELECT count(*) AS n FROM user_schedule_executions WHERE phase='claimed'").get() as { n: number }).n
      // Previously recovered or explicitly resumed turns may already be in
      // observing; their live execution still consumes dispatch capacity.
      // ponytail: scan outstanding observers; index active turns if this backlog grows large.
      + db.prepare("SELECT * FROM user_schedule_executions WHERE phase='observing' AND json_extract(run_json,'$.session_id') IS NOT NULL")
        .all().map(execution).filter(hasActiveTurn).length;
    if (occupied >= concurrency) return null;
    const row = db.prepare(`SELECT q.* FROM user_schedule_executions q WHERE q.phase='queued' AND q.available_at<=?
      AND json_extract(q.run_json,'$.cancel_requested_at') IS NULL
      AND NOT EXISTS (SELECT 1 FROM user_schedule_executions p WHERE p.workspace_id=q.workspace_id AND p.schedule_id=q.schedule_id
      AND p.sequence<q.sequence AND p.phase<>'settled') ORDER BY q.sequence LIMIT 1`).get(now.toISOString());
    if (!row) return null;
    const entry = execution(row);
    entry.lease_id = `${owner}:${randomUUID()}`;
    entry.phase = "claimed";
    entry.revision++;
    entry.run = { ...entry.run, status: "running", started_at: now.toISOString(), finished_at: null,
      attempt: (entry.run.attempt || 0) + 1, next_attempt_at: null };
    db.prepare("UPDATE user_schedule_executions SET phase='claimed',lease_id=?,owner_host=?,owner_pid=?,expires_at=?,run_json=?,revision=revision+1 WHERE sequence=?")
      .run(entry.lease_id, os.hostname(), process.pid, new Date(now.getTime() + ttlMs).toISOString(), JSON.stringify(entry.run), entry.sequence);
    return entry;
  }));
}

export function renewScheduleExecution(entry: ScheduleExecution, ttlMs = 30_000): boolean {
  return withQueue(db => {
    db.prepare("UPDATE user_schedule_executions SET expires_at=? WHERE sequence=? AND phase='claimed' AND lease_id=?")
      .run(new Date(Date.now() + ttlMs).toISOString(), entry.sequence, entry.lease_id);
    return (db.prepare("SELECT changes() AS n").get() as { n: number }).n === 1;
  });
}

export function saveScheduleExecution(entry: ScheduleExecution, patch: {
  run?: UserScheduleRunRecord; phase?: ExecutionPhase; dispatched?: boolean; availableAt?: string;
}): boolean {
  return withQueue(db => db.transaction(() => {
    const current = db.prepare("SELECT * FROM user_schedule_executions WHERE sequence=? AND phase=? AND lease_id IS ? AND revision=?")
      .get(entry.sequence, entry.phase, entry.lease_id, entry.revision);
    if (!current) return false;
    let phase = patch.phase || entry.phase;
    let run = patch.run || entry.run;
    const saved = execution(current).run;
    if (saved.cancel_requested_at) {
      run = { ...run, cancel_requested_at: saved.cancel_requested_at, cancel_reason: saved.cancel_reason };
      // A completion racing a cancellation must first reconcile the actual turn
      // exit. Only cancellation settlement may release the execution ordering.
      if (phase === "settled" && run.status !== "cancelled") {
        phase = "observing"; run = { ...run, status: "running", finished_at: null };
      }
    }
    db.prepare(`UPDATE user_schedule_executions SET phase=?,run_json=?,dispatched=?,lease_id=?,expires_at=CASE WHEN ?='claimed' THEN expires_at ELSE NULL END,
      available_at=COALESCE(?,available_at),revision=revision+1 WHERE sequence=?`).run(phase, JSON.stringify(run), (patch.dispatched ?? entry.dispatched) ? 1 : 0,
      phase === "claimed" ? entry.lease_id : null, phase, patch.availableAt ?? null, entry.sequence);
    entry.phase = phase; entry.run = run; entry.dispatched = patch.dispatched ?? entry.dispatched;
    entry.revision++;
    if (phase !== "claimed") entry.lease_id = null;
    return true;
  }));
}

export function pendingScheduleNotifications(scope?: { workspaceId: string; runId: string }): ScheduleExecution[] {
  return withQueue(db => db.prepare(`SELECT * FROM user_schedule_executions WHERE notified_status IS NOT json_extract(run_json,'$.status')
    AND (? IS NULL OR workspace_id=?) AND (? IS NULL OR run_id=?) ORDER BY sequence LIMIT 100`)
    .all(scope?.workspaceId ?? null, scope?.workspaceId ?? null, scope?.runId ?? null, scope?.runId ?? null).map(execution));
}

export function acknowledgeScheduleNotification(entry: ScheduleExecution): void {
  withQueue(db => db.prepare("UPDATE user_schedule_executions SET notified_status=? WHERE sequence=? AND revision=?")
    .run(entry.run.status, entry.sequence, entry.revision));
}
