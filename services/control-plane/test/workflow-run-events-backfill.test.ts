import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { appendRunEvent, listRunEvents } from "../src/event-store.js";
import { resetTestRoot } from "./helpers.js";

import { backfillWorkflowRunEvents, parityWorkflowRunEvents, type WorkflowRunEventsRecord } from "../src/data-migrations/domain-backfills/workflow-run-events-backfill.js";
import type { WorkflowSqlDatabase } from "../src/relational/workflow/repository.js";

test("conversation Worker events with native run IDs remain readable and migrate once", () => {
  resetTestRoot();
  const runId = "conversation-worker:session:activity";
  const input = { run_id: runId, type: "lease.acquired" as const, actor_type: "system" as const,
    actor_id: "test", idempotency_key: "lease-1" };
  const saved = appendRunEvent(input);
  assert.equal(appendRunEvent(input).event_id, saved.event_id);
  assert.deepEqual(listRunEvents(runId).map(e => e.event_id), [saved.event_id]);
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  try {
    const report = backfillWorkflowRunEvents({ database });
    assert.deepEqual(report.quarantined, []);
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_events WHERE run_id=?").get(runId)?.count, 1);
  } finally { database.close(); }
});

test("legacy runs/events backfill is lossless, idempotent, and parity detects changed DTOs", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  const source: WorkflowRunEventsRecord[] = [
    { collection: "runs", path: "runs/run-1.json", value: { run_id: "run-1", workspace_id: "default", status: "queued", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", finished_at: null, last_event_id: null, inputs: { q: "x" } } },
    { collection: "events", path: "events/run-1/event-1.json", value: { event_id: "event-1", run_id: "run-1", run_sequence: 1, idempotency_key: "run-1:start", type: "run.started", created_at: "2026-08-18T00:00:01.000Z", payload: { ok: true } } },
  ];
  try {
    const first = backfillWorkflowRunEvents({ database, source });
    assert.equal(first.quarantined.length, 0);
    assert.equal(first.migrated.runs, 1);
    assert.equal(first.migrated.events, 1);
    const second = backfillWorkflowRunEvents({ database, source });
    assert.equal(Object.values(second.migrated).reduce((sum, value) => sum + value, 0), 0);
    assert.equal(second.alreadyPresent.runs, 1);
    assert.equal(parityWorkflowRunEvents({ database, source }).mismatches.length, 0);
    const changed = parityWorkflowRunEvents({ database, source: [{ ...source[0]!, value: { ...(source[0]!.value as Record<string, unknown>), status: "running" } }, source[1]!] });
    assert.deepEqual(changed.mismatches, ["runs:run-1"]);
  } finally { database.close(); }
});

test("legacy events without a sequence receive deterministic relational ordering", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  const source: WorkflowRunEventsRecord[] = [
    { collection: "runs", path: "runs/run-legacy.json", value: { run_id: "run-legacy", workspace_id: "default", status: "completed", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:03.000Z" } },
    { collection: "events", path: "events/run-legacy/late.json", value: { event_id: "event-late", run_id: "run-legacy", type: "run.completed", created_at: "2026-08-18T00:00:03.000Z" } },
    { collection: "events", path: "events/run-legacy/early.json", value: { event_id: "event-early", run_id: "run-legacy", type: "run.started", created_at: "2026-08-18T00:00:01.000Z" } },
    { collection: "events", path: "events/run-legacy/explicit.json", value: { event_id: "event-explicit", run_id: "run-legacy", run_sequence: 3, type: "run.progress", created_at: "2026-08-18T00:00:02.000Z" } },
  ];
  try {
    const report = backfillWorkflowRunEvents({ database, source });
    assert.equal(report.quarantined.length, 0);
    const rows = (database.prepare("SELECT event_id, run_sequence FROM relational_events WHERE run_id=? ORDER BY run_sequence").all("run-legacy") as Array<{ event_id: string; run_sequence: number }>).map((row) => ({ event_id: row.event_id, run_sequence: row.run_sequence }));
    assert.deepEqual(rows, [
      { event_id: "event-early", run_sequence: 1 },
      { event_id: "event-late", run_sequence: 2 },
      { event_id: "event-explicit", run_sequence: 3 },
    ]);
    assert.equal(parityWorkflowRunEvents({ database, source }).mismatches.length, 0);
  } finally { database.close(); }
});

test("legacy events survive after their run envelope was retained only by the event log", () => {
  const database = new DatabaseSync(":memory:") as unknown as WorkflowSqlDatabase & { close(): void };
  const source: WorkflowRunEventsRecord[] = [
    { collection: "events", path: "events/pruned-run/event.json", value: { event_id: "event-pruned-run", run_id: "pruned-run", type: "run.completed", created_at: "2026-08-18T00:00:00.000Z" } },
  ];
  try {
    const report = backfillWorkflowRunEvents({ database, source });
    assert.equal(report.quarantined.length, 0);
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_runs").get()?.count, 1);
    assert.equal(database.prepare("SELECT count(*) AS count FROM relational_events").get()?.count, 1);
    assert.equal(parityWorkflowRunEvents({ database, source }).mismatches.length, 0);
  } finally { database.close(); }
});
