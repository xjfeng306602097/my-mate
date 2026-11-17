import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CONVERSATION_RELATIONAL_SCHEMA_DDL } from "../src/relational/conversation/schema.js";
import { createConversationRelationalRepository } from "../src/relational/conversation/repository.js";

const ISO = "2026-08-17T08:00:00.000Z";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function openRepository() {
  const database = new DatabaseSync(":memory:");
  const repository = createConversationRelationalRepository(database);
  repository.createSession({
    sessionId: "session-1",
    workspaceId: "workspace-1",
    status: "active",
    executionPreference: "auto",
    createdAt: ISO,
  });
  return { database, repository };
}

test("conversation relational schema is explicit and applies foreign keys", () => {
  assert.ok(CONVERSATION_RELATIONAL_SCHEMA_DDL.some((statement) => statement.includes("CREATE TABLE IF NOT EXISTS sessions")));
  assert.ok(CONVERSATION_RELATIONAL_SCHEMA_DDL.some((statement) => statement.includes("conversation_turn_lease_events")));
  const { database } = openRepository();
  assert.equal((database.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
  assert.throws(
    () => database.prepare("INSERT INTO session_messages(message_id, session_id, sequence, role, content, created_at) VALUES ('orphan', 'missing', 1, 'user', 'nope', ?)").run(ISO),
    /FOREIGN KEY constraint failed/,
  );
  database.close();
});

test("sessions and messages preserve caller IDs, sequence, ISO timestamps, and idempotency", () => {
  const { database, repository } = openRepository();
  const first = repository.appendMessage({
    messageId: "message-1",
    sessionId: "session-1",
    sequence: 7,
    role: "user",
    content: "Persist this exactly",
    idempotencyKey: "message:request-1",
    createdAt: ISO,
  });
  const duplicate = repository.appendMessage({
    messageId: "message-replay-would-be-new",
    sessionId: "session-1",
    sequence: 8,
    role: "user",
    content: "ignored replay payload",
    idempotencyKey: "message:request-1",
    createdAt: "2026-08-17T08:01:00.000Z",
  });
  assert.equal(first.message_id, "message-1");
  assert.equal(first.sequence, 7);
  assert.equal(first.created_at, ISO);
  assert.deepEqual(duplicate, first);
  assert.deepEqual(repository.listMessages("session-1").map((message) => message.sequence), [7]);
  assert.throws(
    () => repository.appendMessage({ messageId: "message-duplicate-sequence", sessionId: "session-1", sequence: 7, role: "assistant", content: "bad", createdAt: ISO }),
    /UNIQUE constraint failed: session_messages\.session_id, session_messages\.sequence/,
  );
  database.close();
});

test("actions and events are append-only, ordered, and replay idempotently", () => {
  const { database, repository } = openRepository();
  const action = repository.appendAction({
    actionId: "action-1",
    sessionId: "session-1",
    actionKind: "tool.call",
    status: "completed",
    argumentsDigest: DIGEST_A,
    resultDigest: DIGEST_B,
    idempotencyKey: "action:call-1",
    createdAt: ISO,
    terminalAt: ISO,
  });
  const replay = repository.appendAction({
    actionId: "action-ignored",
    sessionId: "session-1",
    actionKind: "tool.call",
    status: "completed",
    argumentsDigest: DIGEST_A,
    idempotencyKey: "action:call-1",
    createdAt: ISO,
  });
  assert.equal(replay.action_id, action.action_id);
  const distinctTool = repository.appendAction({
    actionId: "action-2",
    sessionId: "session-1",
    actionKind: "browser.fetch",
    status: "completed",
    argumentsDigest: DIGEST_A,
    idempotencyKey: "action:call-1",
    createdAt: ISO,
  });
  assert.equal(distinctTool.action_id, "action-2");
  const first = repository.appendEvent({
    eventId: "event-1",
    sessionId: "session-1",
    sequence: 1,
    eventType: "conversation.action.completed",
    actionId: action.action_id,
    idempotencyKey: "event:call-1",
    payloadJson: "{\"ok\":true}",
    createdAt: ISO,
  });
  const sameEvent = repository.appendEvent({
    eventId: "event-replay-would-be-new",
    sessionId: "session-1",
    sequence: 2,
    eventType: "ignored",
    idempotencyKey: "event:call-1",
    createdAt: ISO,
  });
  assert.equal(sameEvent.event_id, first.event_id);
  repository.appendEvent({ eventId: "event-3", sessionId: "session-1", sequence: 3, eventType: "conversation.done", createdAt: ISO });
  assert.deepEqual(repository.listEvents("session-1").map((event) => event.sequence), [1, 3]);
  assert.throws(
    () => repository.appendEvent({ eventId: "event-duplicate-sequence", sessionId: "session-1", sequence: 3, eventType: "bad", createdAt: ISO }),
    /UNIQUE constraint failed: conversation_events\.session_id, conversation_events\.sequence/,
  );
  assert.throws(
    () => repository.appendAction({ actionId: "invalid-digest", sessionId: "session-1", actionKind: "tool.call", status: "pending", argumentsDigest: "not-a-sha", createdAt: ISO }),
    /CHECK constraint failed/,
  );
  database.close();
});

test("turn leases have a single active owner, immutable evidence, and fencing", () => {
  const { database, repository } = openRepository();
  const first = repository.acquireTurnLease({
    leaseId: "lease-1",
    sessionId: "session-1",
    leaseGeneration: 1,
    fencingToken: 10,
    ownerId: "runtime-a",
    requestId: "request-a",
    acquiredAt: ISO,
    expiresAt: "2026-08-17T08:30:00.000Z",
  });
  assert.ok(first);
  assert.equal(repository.assertTurnLeaseFence({ sessionId: "session-1", leaseId: "lease-1", fencingToken: 10 }), true);
  assert.equal(repository.acquireTurnLease({
    leaseId: "lease-2", sessionId: "session-1", leaseGeneration: 2, fencingToken: 11,
    ownerId: "runtime-b", acquiredAt: ISO, expiresAt: "2026-08-17T08:30:00.000Z",
  }), null);
  assert.equal(repository.releaseTurnLease({ leaseId: "lease-1", fencingToken: 9, releasedAt: ISO }), false);
  assert.equal(repository.releaseTurnLease({ leaseId: "lease-1", fencingToken: 10, releasedAt: "2026-08-17T08:05:00.000Z" }), true);
  assert.equal(repository.assertTurnLeaseFence({ sessionId: "session-1", leaseId: "lease-1", fencingToken: 10 }), false);
  const second = repository.acquireTurnLease({
    leaseId: "lease-2", sessionId: "session-1", leaseGeneration: 2, fencingToken: 11,
    ownerId: "runtime-b", acquiredAt: "2026-08-17T08:06:00.000Z", expiresAt: "2026-08-17T08:30:00.000Z",
  });
  assert.equal(second?.fencing_token, 11);
  assert.equal((database.prepare("SELECT count(*) AS count FROM conversation_turn_lease_events WHERE lease_id = 'lease-1'").get() as { count: number }).count, 2);
  database.close();
});
