import assert from "node:assert/strict";
import test from "node:test";
import {
  cloneWorkspaceSnapshot,
  isSameWorkspaceRun,
  isSameWorkspaceSession,
  mergeWorkspaceSessionForActiveTurn,
  mergeWorkspaceMessages,
  shouldAcceptWorkspaceSnapshot,
} from "../src/workspace-snapshot-model.js";

function snapshot(sessionId, runId, artifactId = "") {
  return {
    session: { session_id: sessionId },
    selected_run_id: runId,
    artifacts: artifactId ? [{ artifact_id: artifactId }] : [],
  };
}

test("workspace snapshots never reuse state across Sessions", () => {
  const alpha = snapshot("session-alpha", "run-alpha", "artifact-alpha");
  const beta = snapshot("session-beta", "run-beta");
  assert.equal(shouldAcceptWorkspaceSnapshot(alpha, beta), false);
  assert.equal(isSameWorkspaceSession(alpha, beta), false);
  assert.equal(isSameWorkspaceRun(alpha, beta), false);
});

test("run-scoped state is reusable only for the same Session and Run", () => {
  const current = snapshot("session-alpha", "run-1", "artifact-1");
  assert.equal(isSameWorkspaceRun(current, snapshot("session-alpha", "run-1")), true);
  assert.equal(isSameWorkspaceRun(current, snapshot("session-alpha", "run-2")), false);
});

test("cached workspace snapshots are detached from live state", () => {
  const live = snapshot("session-alpha", "run-1", "artifact-1");
  const cached = cloneWorkspaceSnapshot(live);
  live.artifacts.push({ artifact_id: "artifact-2" });
  assert.deepEqual(cached.artifacts.map((item) => item.artifact_id), ["artifact-1"]);
});

test("older cached snapshots cannot roll a live Task back", () => {
  const current = {
    session: { session_id: "session-alpha", updated_at: "2026-08-02T10:00:02.000Z" },
    messages: Array.from({ length: 9 }, (_, index) => ({ message_id: `message-${index + 1}` })),
  };
  const stale = {
    session: { session_id: "session-alpha", updated_at: "2026-08-02T10:00:01.000Z" },
    messages: current.messages.slice(0, 6),
  };
  assert.equal(shouldAcceptWorkspaceSnapshot(current, stale), false);
});

test("an older waiting snapshot cannot overwrite an active Conversation turn", () => {
  const incoming = {
    session_id: "session-active",
    status: "waiting_human",
    metadata: { pending_decision: "Confirm the old plan" },
  };
  const merged = mergeWorkspaceSessionForActiveTurn(null, incoming, {
    activeSessionId: "session-active",
    hasActiveTurn: true,
  });
  assert.equal(merged.status, "running");
  assert.equal(merged.metadata.pending_decision, null);
  assert.equal(merged.metadata.transient_turn_active, true);
  assert.equal(mergeWorkspaceSessionForActiveTurn(null, { ...incoming, status: "failed" }, {
    activeSessionId: "session-active",
    hasActiveTurn: true,
  }).status, "failed");
});

test("message refreshes are monotonic when a stale response arrives late", () => {
  const existing = Array.from({ length: 9 }, (_, index) => ({
    message_id: `message-${index + 1}`,
    created_at: `2026-08-02T10:00:0${index}.000Z`,
    content: { text: `message ${index + 1}` },
  }));
  const stale = existing.slice(0, 6);
  const merged = mergeWorkspaceMessages(existing, stale);
  assert.equal(merged.length, 9);
  assert.deepEqual(merged.map((message) => message.message_id), existing.map((message) => message.message_id));

  const updated = { ...existing[8], content: { text: "updated message 9" } };
  const refreshed = mergeWorkspaceMessages(existing, [updated]);
  assert.equal(refreshed.at(-1).content.text, "updated message 9");
});

test("explicitly paged history survives refreshes beyond 500 messages without losing either end", () => {
  const history = Array.from({ length: 520 }, (_, index) => ({ message_id: `message-${String(index).padStart(4, "0")}` }));
  const merged = mergeWorkspaceMessages(history.slice(0, 20), history.slice(20));
  assert.equal(merged.length, 520);
  const refreshed = mergeWorkspaceMessages(merged, [history.at(-1), { message_id: "message-0520" }]);
  assert.equal(refreshed.length, 521);
  assert.equal(refreshed[0].message_id, "message-0000");
  assert.equal(refreshed.at(-1).message_id, "message-0520");
  assert.equal(mergeWorkspaceMessages(history, [], 20).length, 20);
});
