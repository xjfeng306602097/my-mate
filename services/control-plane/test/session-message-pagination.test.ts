import assert from "node:assert/strict";
import test from "node:test";

import { createSession } from "../src/session-store.js";
import { createSessionMessage, listRecentSessionMessages } from "../src/session-message-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

test("conversation history reads the newest bounded window without materializing old messages", async () => {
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
