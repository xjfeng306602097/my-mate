import assert from "node:assert/strict";
import test from "node:test";

import {
  createSubAgentRunStreamController,
  renderSubAgentLiveRun,
  subAgentLiveSegments,
  subAgentLiveBlocks,
  mergeSubAgentRunEvents,
} from "../src/subagent-run-stream.js";

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.closed = false;
  }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  emit(type, payload = {}) { this.listeners.get(type)?.(payload); }
  close() { this.closed = true; }
}

let sequence = 0;
function event(type, payload = {}, summary = "") {
  sequence += 1;
  return { event_id: `evt-${sequence}`, agent_run_id: "run-a", sequence, type, payload, summary, created_at: `2026-11-12T14:46:${String(sequence).padStart(2, "0")}.000Z` };
}

function childSession(overrides = {}) {
  return { session_id: "child-a", status: "running", metadata: { subagent: true, parent_agent_run_id: "run-a" }, ...overrides };
}

function createHarness({ session = childSession(), pages = [{ items: [], next_after_sequence: 0, has_more: false }], withTerminal = true } = {}) {
  const state = { session };
  const requests = [];
  const sources = [];
  const updates = [];
  const terminals = [];
  const queue = [...pages];
  const controller = createSubAgentRunStreamController({
    getSession: () => state.session,
    request: async (url) => {
      requests.push(url);
      const page = queue.shift();
      if (page instanceof Error) throw page;
      return page || { items: [], has_more: false };
    },
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source;
    },
    onUpdate: (live) => updates.push(live?.status || null),
    ...(withTerminal ? { onTerminal: (info) => terminals.push(info) } : {}),
  });
  return { controller, state, requests, sources, updates, terminals };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("append merge preserves order and handles duplicates and late events", () => {
  const a = { sequence: 1, event_id: "a" }, b = { sequence: 2, event_id: "b" };
  assert.deepEqual(mergeSubAgentRunEvents([a], [b]), [a, b]);
  assert.deepEqual(mergeSubAgentRunEvents([a, b], [b]), [a, b]);
  assert.deepEqual(mergeSubAgentRunEvents([b], [a]), [a, b]);
});

test("block cache renders only the changed text and keeps earlier tool blocks stable", () => {
  let calls = 0;
  const options = { renderMarkdown: text => { calls += 1; return `<p>${text}</p>`; } };
  const live = { runId: "blocks", events: [] };
  for (let i = 0; i < 10; i += 1) {
    live.events.push(event("agent.message.delta", { text: `text ${i}` }));
    live.events.push(event("tool.started", { action_id: `tool-${i}`, tool_name: "search" }));
  }
  live.events.push(event("agent.message.delta", { text: "last" }));
  const first = subAgentLiveBlocks(live, options);
  assert.equal(calls, 11);
  calls = 0;
  live.events.push(event("agent.message.delta", { text: " update" }));
  const second = subAgentLiveBlocks(live, options);
  assert.equal(calls, 1);
  assert.equal(second.blocks[0], first.blocks[0]);
  assert.equal(second.blocks[1], first.blocks[1]);
  calls = 0;
  live.events.push(event("tool.completed", { action_id: "tool-0", tool_name: "search" }));
  const third = subAgentLiveBlocks(live, options);
  assert.equal(calls, 0);
  assert.equal(third.blocks[0], second.blocks[0]);
  assert.notEqual(third.blocks[1], second.blocks[1]);
  assert.deepEqual(third.blocks.map(b => b.key), second.blocks.map(b => b.key));
  const html = renderSubAgentLiveRun(live, options);
  for (const block of third.blocks) assert.ok(html.includes(block.html));
});

test("elapsed ticker runs once per second and stops on completion or session change", async () => {
  let session = childSession(), tick, cleared = 0, ticks = 0, source;
  const controller = createSubAgentRunStreamController({
    getSession: () => session, request: async () => ({ items: [] }),
    onTick: () => { ticks += 1; },
    setInterval: (fn, ms) => { assert.equal(ms, 1000); tick = fn; return 7; },
    clearInterval: id => { assert.equal(id, 7); cleared += 1; },
    createEventSource: url => { source = new FakeEventSource(url); return source; },
  });
  controller.sync(); await settle();
  for (let i = 0; i < 30; i += 1) tick();
  assert.equal(ticks, 30);
  source.emit("agent.event", { data: JSON.stringify(event("agent.completed")) });
  assert.equal(cleared, 1);
  controller.stop(); assert.equal(cleared, 1);
  controller.sync(); await settle();
  session = childSession({ session_id: "different" });
  tick(); assert.equal(cleared, 2);
  controller.sync(); await settle(); controller.stop(); assert.equal(cleared, 3);
});

test("segments keep text, tools and progress in order and update a tool in place", () => {
  sequence = 0;
  const { segments, reasoningProgress, startedAt } = subAgentLiveSegments([
    event("agent.started"),
    event("agent.reasoning.delta", { progress: "Planning the searches." }),
    event("agent.message.delta", { text: "Let me " }),
    event("agent.message.delta", { text: "search." }),
    event("tool.started", { action_id: "act-1", tool_name: "web_search" }, "Searching the web"),
    event("tool.completed", { action_id: "act-1", tool_name: "web_search" }, "Searching the web succeeded"),
    event("agent.progress", {}, "Collecting evidence."),
    event("agent.message.delta", { text: "## Result" }),
  ]);
  assert.deepEqual(segments.map((segment) => segment.kind), ["text", "tool", "progress", "text"]);
  assert.equal(segments[0].text, "Let me search.");
  assert.equal(segments[1].status, "succeeded");
  assert.equal(segments[1].summary, "Searching the web succeeded");
  assert.equal(segments[3].text, "## Result");
  assert.equal(reasoningProgress, "Planning the searches.");
  assert.match(startedAt, /^2026-11-12/);
});

test("the live bubble renders streamed text, tool activity and only the last caret", () => {
  sequence = 0;
  const html = renderSubAgentLiveRun({ runId: "run-a", status: "open", events: [
    event("agent.started"),
    event("agent.reasoning.delta", { progress: "Thinking <hard>" }),
    event("agent.message.delta", { text: "first" }),
    event("tool.started", { action_id: "act-1", tool_name: "web_fetch" }, "Reading a webpage"),
    event("agent.message.delta", { text: "second" }),
  ] }, {
    escapeHtml: (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
    renderMarkdown: (value) => `<markdown>${value}</markdown>`,
    agentName: "Researcher",
    model: "deepseek-v4-pro",
  });
  assert.match(html, /data-subagent-live-run="run-a"/);
  assert.match(html, /Researcher/);
  assert.match(html, /deepseek-v4-pro/);
  assert.match(html, /<markdown>first<\/markdown>/);
  assert.match(html, /<markdown>second<\/markdown>/);
  assert.match(html, /Reading a webpage/);
  assert.match(html, /data-subagent-live-tool="running"/);
  assert.match(html, /Thinking &lt;hard>/);
  assert.equal((html.match(/conversation-stream-caret/g) || []).length, 1);
  assert.ok(html.indexOf("first") < html.indexOf("Reading a webpage") && html.indexOf("Reading a webpage") < html.indexOf("second"));
  assert.equal(renderSubAgentLiveRun(null), "");
});

test("a running child Session replays the backlog, then follows the stream from its cursor", async () => {
  sequence = 0;
  const first = [event("agent.started"), event("agent.message.delta", { text: "Hello" })];
  const second = [event("agent.message.delta", { text: " world" })];
  const harness = createHarness({ pages: [
    { items: first, next_after_sequence: 2, has_more: true },
    { items: second, next_after_sequence: 3, has_more: false },
  ] });
  harness.controller.sync();
  harness.controller.sync();
  await settle();
  assert.equal(harness.requests.length, 2, "repeated sync does not restart the same run");
  assert.match(harness.requests[0], /\/api\/agent-runs\/run-a\/events\?limit=500&after_sequence=0$/);
  assert.match(harness.requests[1], /after_sequence=2$/);
  assert.equal(harness.sources.length, 1);
  assert.match(harness.sources[0].url, /\/api\/agent-runs\/run-a\/events\/stream\?after_sequence=3$/);

  harness.sources[0].emit("open");
  harness.sources[0].emit("agent.event", { data: JSON.stringify(event("agent.message.delta", { text: "!" })) });
  harness.sources[0].emit("agent.event", { data: JSON.stringify({ ...event("agent.message.delta", { text: "other" }), agent_run_id: "run-b" }) });
  const live = harness.controller.current("child-a");
  assert.equal(live.status, "open");
  assert.equal(subAgentLiveSegments(live.events).segments[0].text, "Hello world!");
  assert.equal(harness.controller.current("another-session"), null);
});

test("the terminal event closes the stream and hands over to the durable reply", async () => {
  sequence = 0;
  const harness = createHarness();
  harness.controller.sync();
  await settle();
  harness.sources[0].emit("agent.event", { data: JSON.stringify(event("agent.message.delta", { text: "done" })) });
  harness.sources[0].emit("agent.event", { data: JSON.stringify(event("agent.completed")) });
  assert.equal(harness.sources[0].closed, true);
  assert.deepEqual(harness.terminals, [{ sessionId: "child-a", runId: "run-a" }]);
  assert.equal(harness.controller.current("child-a"), null);
  harness.controller.sync();
  await settle();
  assert.equal(harness.sources.length, 1, "a stale running snapshot does not reopen a finished run");
});

test("a run that already ended in the backlog never opens a stream", async () => {
  sequence = 0;
  const harness = createHarness({ pages: [{ items: [event("agent.started"), event("agent.completed")], next_after_sequence: 2, has_more: false }] });
  harness.controller.sync();
  await settle();
  assert.equal(harness.sources.length, 0);
  assert.equal(harness.controller.current("child-a"), null);
  assert.equal(harness.terminals.length, 1);
});

test("a reattached run with an older terminal event still streams", async () => {
  sequence = 0;
  const harness = createHarness({ pages: [{ items: [event("agent.failed"), event("agent.started"), event("agent.message.delta", { text: "again" })], next_after_sequence: 3, has_more: false }] });
  harness.controller.sync();
  await settle();
  assert.equal(harness.sources.length, 1);
  assert.ok(harness.controller.current("child-a"));
});

test("settled, non Sub Agent, and switched Sessions release the stream", async () => {
  sequence = 0;
  for (const session of [
    childSession({ status: "completed" }),
    childSession({ status: "waiting_human" }),
    childSession({ metadata: { subagent: true } }),
    { session_id: "main", status: "running", metadata: {} },
    null,
  ]) {
    const idle = createHarness({ session });
    idle.controller.sync();
    await settle();
    assert.equal(idle.requests.length, 0);
    assert.equal(idle.controller.current(), null);
  }

  const harness = createHarness();
  harness.controller.sync();
  await settle();
  assert.ok(harness.controller.current("child-a"));
  harness.state.session = { session_id: "main", status: "running", metadata: {} };
  harness.controller.sync();
  assert.equal(harness.sources[0].closed, true);
  assert.equal(harness.controller.current(), null);

  harness.state.session = childSession({ session_id: "child-b", metadata: { subagent: true, parent_agent_run_id: "run-b" } });
  harness.controller.sync();
  await settle();
  assert.match(harness.sources[1].url, /\/api\/agent-runs\/run-b\/events\/stream/);
});

test("a failed backlog request still follows the stream, and a late response for an old run is ignored", async () => {
  sequence = 0;
  const failed = createHarness({ pages: [new Error("offline")] });
  failed.controller.sync();
  await settle();
  assert.equal(failed.sources.length, 1);
  assert.match(failed.sources[0].url, /after_sequence=0$/);
  failed.sources[0].emit("error");
  assert.equal(failed.controller.current("child-a").status, "error");

  const stale = createHarness();
  stale.controller.sync();
  stale.state.session = null;
  stale.controller.sync();
  await settle();
  assert.equal(stale.sources.length, 0);
  assert.equal(stale.controller.current(), null);
});
