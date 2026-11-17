import assert from "node:assert/strict";
import test from "node:test";
import { publicConversationActionValue } from "../src/conversation-action-presentation.js";

test("tool presentation masks nested credentials and secrets embedded in URLs and commands without changing receipts", () => {
  const input = {
    query: "pi agent loop",
    env: { API_KEY: "private", NORMAL: "public" },
    command: 'curl -H "Authorization: Bearer private-value" https://user:pass@example.com/?token=secret-value --api-key "private-key"',
    result: { content: "x".repeat(12_001) },
  };
  const safe = publicConversationActionValue(input) as typeof input;
  assert.equal(safe.env.API_KEY, "[redacted]");
  assert.equal(safe.env.NORMAL, "public");
  assert.equal(safe.query, input.query);
  assert.doesNotMatch(safe.command, /private-value|user:pass|secret-value|private-key/u);
  assert.match(safe.result.content, /\[truncated\]$/u);
  assert.equal(input.env.API_KEY, "private");
  assert.equal(input.result.content.length, 12_001);
});
