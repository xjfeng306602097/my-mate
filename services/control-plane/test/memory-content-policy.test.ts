import assert from "node:assert/strict";
import test from "node:test";
import { memoryContentKey } from "../src/memory-content-policy.js";
import { runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { listMemories } from "../src/memory-store.js";
import { resetTestRoot } from "./helpers.js";

test("memory deduplication preserves language, version, URL, and path punctuation", () => {
  for (const [left, right] of [
    ["I prefer C# for backend services.", "I prefer C for backend services."],
    ["I prefer C++ for backend services.", "I prefer C for backend services."],
    ["Use release 1.2 for deployment.", "Use release 12 for deployment."],
    ["Use https://example.com for reports.", "Use https://examplecom for reports."],
    ["Use /workspace/app-config for reports.", "Use /workspace/appconfig for reports."],
    ["I prefer no table in reports.", "I prefer notable in reports."],
  ]) assert.notEqual(memoryContentKey(left!), memoryContentKey(right!), `${left} differs from ${right}`);
});

test("memory deduplication still ignores remember wrappers, repeated whitespace and sentence endings", () => {
  assert.equal(memoryContentKey("记住：我偏好中文报告。"), memoryContentKey("我偏好中文报告！"));
  assert.equal(memoryContentKey("记住我的时区是北京时间。"), memoryContentKey("我的时区是北京时间"));
  assert.equal(memoryContentKey("Please remember: I prefer concise reports."), memoryContentKey("I  prefer concise reports!"));
});

test("background retention keeps distinct C and C# preferences", async () => {
  resetTestRoot();
  const session = createSession({ title: "Language preferences", created_by: "memory-owner" });
  for (const text of ["I prefer C# for backend services.", "I prefer C for backend services."]) {
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    await runBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
  }
  assert.equal(listMemories({ status: "active" }).length, 2);
});
