import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  appendConversationEvent,
  compactConversationEvents,
  getConversationEventRetentionStatus,
  listConversationEventPage,
  listConversationEvents,
} from "../src/conversation-event-store.js";
import { resetTestRoot } from "./helpers.js";
import { CONVERSATION_EVENTS_DIR } from "../src/config.js";
import {
  claimConversationRequestReceipt,
  completeConversationRequestReceipt,
  readConversationRequestReceipt,
} from "../src/conversation-request-receipt-store.js";

test("Conversation events persist monotonic sequence, cursor replay, and idempotency", () => {
  resetTestRoot();
  const first = appendConversationEvent({
    workspaceId: "default",
    sessionId: "conversation-event-test",
    type: "conversation.started",
    payload: { request_id: "request-1" },
    orchestrationEventId: "orchestration-parent-1",
    idempotencyKey: "started:request-1",
  });
  const second = appendConversationEvent({
    workspaceId: "default",
    sessionId: "conversation-event-test",
    type: "conversation.delta",
    payload: { request_id: "request-1", delta: "hello" },
  });
  const duplicate = appendConversationEvent({
    workspaceId: "default",
    sessionId: "conversation-event-test",
    type: "conversation.started",
    payload: { request_id: "request-1", changed: true },
    idempotencyKey: "started:request-1",
  });
  assert.equal(first.sequence, 1);
  assert.equal(first.orchestration_event_id, "orchestration-parent-1");
  assert.equal(second.sequence, 2);
  assert.equal(duplicate.event_id, first.event_id);
  assert.deepEqual(listConversationEvents({ workspaceId: "default", sessionId: "conversation-event-test", afterSequence: 1 }).map((event) => event.sequence), [2]);
});

test("Conversation event pages expose a stable continuation cursor beyond 1000 events", () => {
  resetTestRoot();
  const sessionId = "conversation-event-page-test";
  for (let index = 1; index <= 1_005; index += 1) {
    appendConversationEvent({
      workspaceId: "default",
      sessionId,
      type: "conversation.delta",
      payload: { request_id: "page-request", delta: String(index) },
    });
  }
  const first = listConversationEventPage({ workspaceId: "default", sessionId, afterSequence: 0, limit: 1_000 });
  assert.equal(first.events.length, 1_000);
  assert.equal(first.next_after_sequence, 1_000);
  assert.equal(first.latest_sequence, 1_005);
  assert.equal(first.has_more, true);
  assert.equal(first.sequence_gap, null);

  const second = listConversationEventPage({ workspaceId: "default", sessionId, afterSequence: first.next_after_sequence, limit: 1_000 });
  assert.deepEqual(second.events.map((event) => event.sequence), [1_001, 1_002, 1_003, 1_004, 1_005]);
  assert.equal(second.next_after_sequence, 1_005);
  assert.equal(second.has_more, false);
  assert.equal(second.sequence_gap, null);
});

test("Conversation event pages report a durable sequence gap instead of silently skipping history", () => {
  resetTestRoot();
  const sessionId = "conversation-event-gap-test";
  for (let index = 0; index < 3; index += 1) {
    appendConversationEvent({
      workspaceId: "default",
      sessionId,
      type: "conversation.delta",
      payload: { request_id: "gap-request", delta: String(index) },
    });
  }
  const sessionDir = path.join(CONVERSATION_EVENTS_DIR, encodeURIComponent(sessionId));
  const missing = fs.readdirSync(sessionDir).find((name) => name.startsWith("0000000002-"));
  assert.ok(missing);
  fs.rmSync(path.join(sessionDir, missing), { force: true });
  const page = listConversationEventPage({ workspaceId: "default", sessionId, afterSequence: 0 });
  assert.deepEqual(page.events.map((event) => event.sequence), [1, 3]);
  assert.deepEqual(page.sequence_gap, { expected_sequence: 2, actual_sequence: 3 });
});

test("Conversation event compaction keeps replay and idempotency intact across hot and cold tiers", () => {
  resetTestRoot();
  const sessionId = "conversation-event-tier-test";
  const first = appendConversationEvent({
    workspaceId: "default",
    sessionId,
    type: "conversation.started",
    payload: { request_id: "tier-request" },
    idempotencyKey: "tier-started",
  });
  for (let index = 2; index <= 6; index += 1) {
    appendConversationEvent({
      workspaceId: "default",
      sessionId,
      type: "conversation.delta",
      payload: { request_id: "tier-request", delta: String(index) },
    });
  }

  const compacted = compactConversationEvents({
    workspaceId: "default",
    sessionId,
    policy: { hotMaxEvents: 2, archiveBatchEvents: 4 },
  });
  assert.deepEqual(compacted, {
    archived_events: 4,
    archived_segments: 1,
    pruned_events: 0,
    pruned_segments: 0,
    latest_sequence: 6,
  });
  assert.deepEqual(listConversationEvents({ workspaceId: "default", sessionId }).map((event) => event.sequence), [1, 2, 3, 4, 5, 6]);
  const duplicate = appendConversationEvent({
    workspaceId: "default",
    sessionId,
    type: "conversation.started",
    payload: { changed: true },
    idempotencyKey: "tier-started",
  });
  assert.equal(duplicate.event_id, first.event_id);
  const status = getConversationEventRetentionStatus({ workspaceId: "default", sessionId, policy: { hotMaxEvents: 2, archiveBatchEvents: 4 } });
  assert.equal(status.hot_event_count, 2);
  assert.equal(status.cold_event_count, 4);
  assert.equal(status.cold_segment_count, 1);
  assert.equal(status.earliest_replayable_sequence, 1);
});

test("Conversation event expiry is opt-in and exposes an explicit retention gap", () => {
  resetTestRoot();
  const sessionId = "conversation-event-expiry-test";
  for (let index = 1; index <= 6; index += 1) {
    appendConversationEvent({
      workspaceId: "default",
      sessionId,
      type: "conversation.delta",
      payload: { request_id: "expiry-request", delta: String(index) },
    });
  }
  compactConversationEvents({ workspaceId: "default", sessionId, policy: { hotMaxEvents: 2, archiveBatchEvents: 4 } });
  const expired = compactConversationEvents({
    workspaceId: "default",
    sessionId,
    now: new Date(Date.now() + 2 * 60 * 60 * 1_000),
    policy: { hotMaxEvents: 2, archiveBatchEvents: 4, coldRetentionHours: 1, allowDestructivePurge: true },
  });
  assert.equal(expired.pruned_events, 4);
  const page = listConversationEventPage({ workspaceId: "default", sessionId, afterSequence: 0 });
  assert.deepEqual(page.events.map((event) => event.sequence), [5, 6]);
  assert.equal(page.sequence_gap, null);
  assert.deepEqual(page.retention_gap, { from_sequence: 1, through_sequence: 4, reason: "cold_retention_expired" });
});

test("request receipts retain the terminal outcome after destructive event expiry", () => {
  resetTestRoot();
  const sessionId = "conversation-request-receipt-retention";
  const requestId = "receipt-retention-request";
  const claimed = claimConversationRequestReceipt({
    workspaceId: "default",
    sessionId,
    requestId,
    requestDigest: "a".repeat(64),
    leaseId: "lease-retention",
  });
  assert.equal(claimed.claimed, true);
  completeConversationRequestReceipt({
    receipt: claimed.receipt,
    leaseId: "lease-retention",
    checkpointId: "checkpoint-retention",
    terminalType: "conversation.completed",
    terminalPayload: { type: "conversation.completed", request_id: requestId, session_id: sessionId },
  });
  for (let index = 1; index <= 6; index += 1) {
    appendConversationEvent({ workspaceId: "default", sessionId, type: "conversation.delta", payload: { request_id: requestId, delta: String(index) } });
  }
  compactConversationEvents({ workspaceId: "default", sessionId, policy: { hotMaxEvents: 2, archiveBatchEvents: 4 } });
  compactConversationEvents({
    workspaceId: "default",
    sessionId,
    now: new Date(Date.now() + 2 * 60 * 60 * 1_000),
    policy: { hotMaxEvents: 2, archiveBatchEvents: 4, coldRetentionHours: 1, allowDestructivePurge: true },
  });
  const retained = readConversationRequestReceipt({ workspaceId: "default", sessionId, requestId });
  assert.equal(retained?.status, "terminal");
  assert.equal(retained?.terminal_type, "conversation.completed");
  assert.equal(retained?.terminal_payload?.request_id, requestId);
});
