import assert from "node:assert/strict";
import test from "node:test";

import { createSession } from "../src/session-store.js";
import { createSessionMessage, findLatestSessionMessage, findLatestSessionMessagesByKey, listRecentSessionMessages, saveSessionMessage } from "../src/session-message-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

test("conversation history returns the newest chronological window", async () => {
  resetTestRoot();
  const session = createSession({ title: "Long history", created_by: "test" });
  for (let index = 0; index < 620; index += 1) {
    createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: { text: `message ${index}` },
    });
  }
  const recent = listRecentSessionMessages(session.session_id, 3);
  assert.deepEqual(recent.map((message) => message.content.text), ["message 617", "message 618", "message 619"]);
  const server = await startTestServer();
  try {
    const page = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=25`);
    assert.equal(page.status, 200);
    assert.equal(page.body.items.length, 25);
    assert.equal(page.body.truncated, true);
    assert.equal(page.body.has_more, true);
    assert.equal(page.body.total, null);
    assert.equal(page.body.items.at(-1)?.content.text, "message 619");
    const earlier = await getJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=25&before=${encodeURIComponent(page.body.next_before_message_id)}`,
    );
    assert.equal(earlier.status, 200);
    assert.equal(earlier.body.items.length, 25);
    assert.equal(earlier.body.items.at(-1)?.content.text, "message 594");
    assert.equal(
      earlier.body.items.some((message: { message_id: string }) =>
        page.body.items.some((candidate: { message_id: string }) => candidate.message_id === message.message_id)
      ),
      false,
      "cursor pages must not repeat messages from the newer window",
    );
  } finally {
    await server.close();
  }
});

test("internal recovery records cannot hide the availability of older conversation history", async () => {
  resetTestRoot();
  const session = createSession({ title: "Filtered history", created_by: "test" });
  for (let index = 0; index < 4; index += 1) {
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: `visible ${index}` } });
  }
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
    content: { text: "Internal recovery", recovery_attempt: true, publish_to_conversation: false } });
  const server = await startTestServer();
  try {
    const page = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=2`);
    assert.equal(page.body.items.length, 2);
    assert.equal(page.body.items.some((message: { content: { recovery_attempt?: boolean } }) => message.content.recovery_attempt), false);
    assert.equal(page.body.has_more, true);
    assert.equal(page.body.total, null);
    const earlier = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=2&before=${page.body.next_before_message_id}`);
    assert.deepEqual(earlier.body.items.map((message: { content: { text: string } }) => message.content.text), ["visible 0", "visible 1"]);
    assert.equal(earlier.body.has_more, false);
  } finally {
    await server.close();
  }
});

test("DAG completion messages use chronological windows and cursors regardless of their IDs", async () => {
  resetTestRoot();
  const session = createSession({ title: "DAG delivery history", created_by: "test" });
  for (const [messageId, createdAt, text, isSummary] of [
    ["msg-start", "2026-10-03T03:00:00.000Z", "Started", false],
    ["dag-coordination-z", "2026-10-03T03:01:00.000Z", "Worker completed", false],
    ["dag-delivery-z", "2026-10-03T03:02:00.000Z", "First report", true],
    ["dag-delivery-a", "2026-10-03T03:03:00.000Z", "Final report", true],
    ["msg-finish", "2026-10-03T03:03:00.000Z", "Finished", false],
    ["msg-backdated", "2026-10-03T02:59:00.000Z", "Older imported message", false],
  ] as const) {
    saveSessionMessage({
      message_id: messageId, session_id: session.session_id, role: "orchestrator", kind: "text",
      created_at: createdAt, linked_run_id: null, linked_node_run_id: null,
      content: { text, ...(isSummary ? { orchestration_summary: true, agent_dag_id: "dag-test" } : {}) },
    });
  }
  assert.deepEqual(listRecentSessionMessages(session.session_id, 2).map((message) => message.message_id), ["dag-delivery-a", "msg-finish"]);
  assert.equal(findLatestSessionMessage(session.session_id, (message) => message.content.orchestration_summary === true, 1)?.message_id, "dag-delivery-a");
  assert.equal(findLatestSessionMessagesByKey(session.session_id, ["dag-test"], (message) =>
    message.content.orchestration_summary === true ? String(message.content.agent_dag_id) : null, 1,
  ).get("dag-test")?.message_id, "dag-delivery-a");

  const server = await startTestServer();
  try {
    const page = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=2`);
    assert.deepEqual(page.body.items.map((message: { message_id: string }) => message.message_id), ["dag-delivery-a", "msg-finish"]);
    assert.equal(page.body.has_more, true);
    const earlier = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=2&before=${page.body.next_before_message_id}`);
    assert.deepEqual(earlier.body.items.map((message: { message_id: string }) => message.message_id), ["dag-coordination-z", "dag-delivery-z"]);
    const oldest = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=2&before=${earlier.body.next_before_message_id}`);
    assert.deepEqual(oldest.body.items.map((message: { message_id: string }) => message.message_id), ["msg-backdated", "msg-start"]);
    assert.equal(oldest.body.has_more, false);
  } finally {
    await server.close();
  }
});
