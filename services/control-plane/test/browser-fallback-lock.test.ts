import assert from "node:assert/strict";
import test from "node:test";
import { withBrowserFallbackSlot } from "../src/browser-fallback-lock.js";

test("one session serializes complete browser fallbacks while another session remains independent", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const first = withBrowserFallbackSlot("a", undefined, async () => { events.push("a-start"); await gate; events.push("a-end"); });
  const second = withBrowserFallbackSlot("a", undefined, async () => { events.push("a-next"); });
  await withBrowserFallbackSlot("b", undefined, async () => { events.push("b"); });
  assert.deepEqual(events, ["a-start", "b"]);
  release(); await Promise.all([first, second]);
  assert.deepEqual(events, ["a-start", "b", "a-end", "a-next"]);
});
test("cancelled or failed fallbacks release the slot without executing cancelled work", async () => {
  await assert.rejects(withBrowserFallbackSlot("a", AbortSignal.abort(), async () => assert.fail("cancelled")), /abort/iu);
  await assert.rejects(withBrowserFallbackSlot("a", undefined, async () => { throw new Error("failed"); }), /failed/);
  assert.equal(await withBrowserFallbackSlot("a", undefined, async () => "usable"), "usable");
});
