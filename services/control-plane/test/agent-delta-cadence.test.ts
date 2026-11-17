import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { summarizeReasoningProgress } from "../src/reasoning-progress.js";

// Exercise the runner's actual closures with a deterministic clock, without
// starting a provider, workspace or scheduler just to measure write cadence.
const source = fs.readFileSync(new URL("../src/agent-dag-runner.ts", import.meta.url), "utf8");
function harness() {
  let now = 0;
  const events: Array<{ type: string; progress: string }> = [];
  const constants = [...source.matchAll(/const (?:NARRATIVE|REASONING)_DELTA_FLUSH_\w+ = [\d_]+;/g)].map(m => m[0]).join("\n");
  const flush = source.slice(source.indexOf("    const flushNarrativeDelta ="), source.indexOf("    try {", source.indexOf("    const flushReasoningDelta =")));
  const callback = /onReasoningDelta: \(text\) => \{([\s\S]*?)\n        \},/.exec(source)![1];
  const drive = new Function("Date", "recordRunEvent", "summarizeReasoningProgress", `${constants}
    let deltaBuffer = '', reasoningBuffer = '', lastDeltaFlushAt = 0, lastReasoningFlushAt = 0, lastReasoningProgress = '';
    ${flush}
    return { reason: text => { ${callback} }, flush: flushReasoningDelta,
      text: text => { deltaBuffer += text; if (deltaBuffer.length >= NARRATIVE_DELTA_FLUSH_CHARS || Date.now()-lastDeltaFlushAt >= NARRATIVE_DELTA_FLUSH_MS) flushNarrativeDelta(); } };
  `)({ now: () => now }, (type: string, _status: string, progress: string) => events.push({ type, progress }), summarizeReasoningProgress);
  return { drive, events, clock: (value: number) => { now = value; } };
}

test("60 seconds of reasoning emits 40 progress events while text keeps 300ms cadence", () => {
  const h = harness();
  for (let ms = 100; ms <= 60_000; ms += 100) { h.clock(ms); h.drive.reason(`${ms} `); h.drive.text("x"); }
  h.drive.flush();
  assert.equal(h.events.filter(e => e.type === "agent.reasoning.delta").length, 40);
  assert.equal(h.events.filter(e => e.type === "agent.message.delta").length, 200);
});

test("duplicate summaries are suppressed and forced flush precedes tool events", () => {
  const h = harness();
  h.clock(1500); h.drive.reason("Checking sources.");
  h.clock(3000); h.drive.reason("Checking sources.");
  assert.equal(h.events.length, 1);
  h.drive.reason("Comparing results."); h.drive.flush();
  h.events.push({ type: "tool.started", progress: "" });
  assert.deepEqual(h.events.map(e => e.type), ["agent.reasoning.delta", "agent.reasoning.delta", "tool.started"]);
  assert.match(source, /onToolProgress: \(progress\) => \{\s+flushNarrativeDelta\(\);\s+flushReasoningDelta\(\);/);
});
