import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  backfillConversationDomain,
  checkConversationDomainParity,
} from "../src/data-migrations/domain-backfills/conversation-backfill.js";

const ISO = "2026-08-17T08:00:00.000Z";
const digest = "a".repeat(64);

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL) STRICT`);
  return db;
}

function insert(db: DatabaseSync, path: string, value: unknown): void {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const parent = path.slice(0, path.lastIndexOf("/"));
  db.prepare("INSERT INTO json_records(path, parent_path, name, json_text) VALUES (?, ?, ?, ?)").run(path, parent, name, JSON.stringify(value));
}

function seedCurrentShapes(db: DatabaseSync): void {
  insert(db, "sessions/sess-1.json", {
    session_id: "sess-1", workspace_id: "workspace-1", title: "Current session", status: "draft", created_by: "user-1",
    created_at: ISO, updated_at: "2026-08-17T08:03:00.000Z", current_goal: "Backfill", current_plan_summary: null,
    latest_run_id: null, active_run_ids: [], last_orchestrator_message_id: null, confirmed_plan_revision: null,
    confirmed_plan_option: null, confirmed_proposal_id: null, archived: false, archived_at: null, archived_by: null,
    hidden: false, hidden_at: null, hidden_by: null,
    metadata: { task_execution_route: { schema_version: 1, mode: "direct", template_id: null, template_version: null, source: "user", reason: "test", updated_at: ISO } },
  });
  // Current session-message-store has no sequence; source ordering is created_at then message_id.
  insert(db, "session-messages/sess-1/msg-b.json", { message_id: "msg-b", session_id: "sess-1", role: "assistant", kind: "text", content: { text: "second" }, created_at: "2026-08-17T08:02:00.000Z", linked_run_id: null, linked_node_run_id: null });
  insert(db, "session-messages/sess-1/msg-a.json", { message_id: "msg-a", session_id: "sess-1", role: "user", kind: "text", content: { text: "first" }, created_at: ISO, linked_run_id: null, linked_node_run_id: null });
  insert(db, "conversation-actions/sess-1/action-1.json", {
    action_id: "action-1", workspace_id: "workspace-1", session_id: "sess-1", tool_call_id: "tool-call-1", tool_name: "workspace.list",
    turn_request_id: "turn-1", arguments: { path: "." }, idempotency_key: "tool-call-1", arguments_digest: digest, risk_level: "T1",
    executor: "control-plane", status: "succeeded", approval_id: null, result: { files: [] }, error_code: null,
    created_at: ISO, started_at: ISO, completed_at: "2026-08-17T08:01:00.000Z", updated_at: "2026-08-17T08:01:00.000Z",
  });
  insert(db, "conversation-events/sess-1/0000000002-event-2.json", {
    event_id: "event-2", workspace_id: "workspace-1", session_id: "sess-1", orchestration_event_id: null,
    sequence: 2, type: "conversation.action.completed", payload: { action_id: "action-1" }, idempotency_key: "event:2", created_at: "2026-08-17T08:02:00.000Z",
  });
  // Compacted historical events are a distinct current path shape and must not be lost.
  insert(db, "conversation-events/sess-1/_cold/0000000001-0000000001.json", {
    schema_version: 1, workspace_id: "workspace-1", session_id: "sess-1", from_sequence: 1, through_sequence: 1,
    event_count: 1, first_created_at: ISO, last_created_at: ISO, archived_at: "2026-08-17T08:03:00.000Z", events_sha256: digest,
    events: [{ event_id: "event-1", workspace_id: "workspace-1", session_id: "sess-1", orchestration_event_id: null, sequence: 1, type: "conversation.started", payload: { request_id: "turn-1" }, idempotency_key: "event:1", created_at: ISO }],
  });
  // These are current event-store supporting records, not canonical events.
  insert(db, "conversation-events/sess-1/_cursor.json", { workspace_id: "workspace-1", session_id: "sess-1", last_sequence: 2, updated_at: ISO });
  insert(db, "conversation-events/sess-1/_tier-state.json", { schema_version: 1, workspace_id: "workspace-1", session_id: "sess-1", cold_segments: [], pruned_ranges: [], last_compaction_sequence: 1, updated_at: ISO });
}

test("conversation backfill imports actual JSON-store shapes, including cold events, idempotently", () => {
  const db = database();
  seedCurrentShapes(db);
  const first = backfillConversationDomain(db);
  assert.equal(first.audit_persistence.kind, "report_only");
  assert.equal(first.sessions.imported, 1);
  assert.equal(first.messages.imported, 2);
  assert.equal(first.actions.imported, 1);
  assert.equal(first.events.imported, 2);
  assert.equal(first.turn_leases.imported, 0);
  assert.equal(first.quarantine.length, 0);
  assert.equal(first.parity.ok, true);
  assert.deepEqual(db.prepare("SELECT message_id, sequence FROM session_messages ORDER BY sequence").all().map((value) => ({ ...value })), [{ message_id: "msg-a", sequence: 1 }, { message_id: "msg-b", sequence: 2 }]);
  assert.deepEqual(db.prepare("SELECT sequence FROM conversation_events ORDER BY sequence").all().map((value) => ({ ...value })), [{ sequence: 1 }, { sequence: 2 }]);
  assert.equal((db.prepare("SELECT execution_preference FROM sessions WHERE session_id = 'sess-1'").get() as { execution_preference: string }).execution_preference, "direct");
  const second = backfillConversationDomain(db);
  assert.equal(second.sessions.skipped_existing, 1);
  assert.equal(second.messages.skipped_existing, 2);
  assert.equal(second.actions.skipped_existing, 1);
  assert.equal(second.events.skipped_existing, 2);
  assert.equal(checkConversationDomainParity(db).ok, true);
  db.close();
});

test("conversation backfill quarantines malformed and orphan records without polluting relational data", () => {
  const db = database();
  insert(db, "sessions/bad.json", "not a session object");
  insert(db, "session-messages/missing/msg-1.json", { message_id: "msg-1", session_id: "missing", role: "user", kind: "text", content: { text: "orphan" }, created_at: ISO, linked_run_id: null, linked_node_run_id: null });
  insert(db, "conversation-actions/missing/action-1.json", { action_id: "action-1", session_id: "missing", tool_name: "x", status: "running", arguments: {}, arguments_digest: digest, created_at: ISO, completed_at: null });
  insert(db, "conversation-events/missing/0000000001-event.json", { event_id: "event-1", session_id: "missing", sequence: 1, type: "started", payload: {}, created_at: ISO });
  const report = backfillConversationDomain(db);
  assert.equal(report.sessions.quarantined, 1);
  assert.equal(report.messages.quarantined, 1);
  assert.equal(report.actions.quarantined, 1);
  assert.equal(report.events.quarantined, 1);
  assert.equal((db.prepare("SELECT count(*) AS count FROM session_messages").get() as { count: number }).count, 0);
  assert.equal((db.prepare("SELECT count(*) AS count FROM conversation_events").get() as { count: number }).count, 0);
  assert.ok(report.quarantine.some((item) => item.reason === "orphan_session"));
  db.close();
});

test("conversation backfill materializes orphan parents as complete archived session envelopes", () => {
  const db = database();
  insert(db, "conversation-events/orphan-session/0000000001-event.json", {
    event_id: "event-orphan", session_id: "orphan-session", workspace_id: "workspace-1", sequence: 1,
    type: "conversation.started", payload: {}, created_at: ISO,
  });
  const report = backfillConversationDomain(db, { materializeOrphanSessions: true });
  assert.equal(report.sessions.imported, 1);
  const row = db.prepare("SELECT status, workspace_id, metadata_json FROM sessions WHERE session_id = 'orphan-session'").get() as { status: string; workspace_id: string; metadata_json: string };
  const envelope = JSON.parse(row.metadata_json) as Record<string, unknown>;
  assert.equal(row.status, "completed");
  assert.equal(envelope.session_id, "orphan-session");
  assert.equal(envelope.workspace_id, "workspace-1");
  assert.equal(envelope.archived, true);
  assert.equal(envelope.hidden, true);
  assert.equal((envelope.metadata as Record<string, unknown>).legacy_orphan_session, true);
  db.close();
});

test("dry run is read-only and reports missing relational parity", () => {
  const db = database();
  seedCurrentShapes(db);
  const report = backfillConversationDomain(db, { dryRun: true });
  assert.equal(report.dry_run, true);
  assert.equal(report.sessions.imported, 0);
  assert.equal(report.parity.ok, false);
  assert.equal((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as { name: string }).name, "sessions");
  assert.equal((db.prepare("SELECT count(*) AS count FROM sessions").get() as { count: number }).count, 0);
  db.close();
});
