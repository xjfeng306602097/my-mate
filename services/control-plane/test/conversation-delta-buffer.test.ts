import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createConversationDeltaBuffer } from "../src/conversation-delta-buffer.js";

test("delivery preserves first output, text and flush order while batching tiny chunks", () => {
  const writes: string[] = [];
  const buffer = createConversationDeltaBuffer(text => { writes.push(text); });
  buffer.push("首");
  assert.deepEqual(writes, ["首"]);
  for (let i = 0; i < 1410; i++) buffer.push("字");
  buffer.flush();
  writes.push("completed");
  buffer.dispose();
  assert.equal(writes.slice(0, -1).join(""), "首" + "字".repeat(1410));
  assert.equal(buffer.metrics.chunks, 1411);
  assert.equal(buffer.metrics.writes, 7);
  assert.equal(writes.at(-1), "completed");
});

test("sparse output flushes on time and timer failures propagate to the owning turn", async () => {
  const writes: string[] = [];
  const buffer = createConversationDeltaBuffer(text => { writes.push(text); });
  buffer.push("first"); buffer.push("tail");
  await delay(90);
  assert.deepEqual(writes, ["first", "tail"]);
  buffer.dispose();
  const error = new Error("lease fenced");
  let calls = 0;
  const failing = createConversationDeltaBuffer(() => { if (++calls > 1) throw error; });
  failing.push("first"); failing.push("tail");
  await delay(90);
  assert.throws(() => failing.flush(), error);
  assert.throws(() => failing.push("more"), error);
  failing.dispose();
});
