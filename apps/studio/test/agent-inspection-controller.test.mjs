import assert from "node:assert/strict";
import test from "node:test";

import { createAgentInspectionController } from "../src/agent-inspection-controller.js";
import { emptyAgentInspectionState } from "../src/agent-inspection-store.js";

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.closed = false;
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  emit(type, payload = {}) {
    this.listeners.get(type)?.(payload);
  }

  close() {
    this.closed = true;
  }
}

function createHarness(overrides = {}) {
  let detail = {
    session: { session_id: "session-a" },
    agent_dag: { dag_id: "dag-a", nodes: [] },
    agent_delegations: [],
  };
  let inspection = emptyAgentInspectionState();
  const requests = [];
  const sources = [];
  let renders = 0;
  let liveRenders = 0;
  const controller = createAgentInspectionController({
    getWorkspaceDetail: () => detail,
    getWorkspaceSessionId: (value) => value?.session?.session_id || "",
    getInspection: () => inspection,
    setInspection: (value) => { inspection = value; },
    request: async (url) => {
      requests.push(url);
      return { messages: [], actions: [], events: [], latest_event_sequence: 0 };
    },
    render: () => { renders += 1; },
    renderLive: () => { liveRenders += 1; },
    openSession: async () => {},
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source;
    },
    ...overrides,
  });
  return {
    controller,
    requests,
    sources,
    get detail() { return detail; },
    set detail(value) { detail = value; },
    get inspection() { return inspection; },
    get renders() { return renders; },
    get liveRenders() { return liveRenders; },
  };
}

function delegation(dagId, nodeId, runId, status = "running") {
  return {
    dag_id: dagId,
    node_id: nodeId,
    agent_run_id: runId,
    agent_name: nodeId,
    node_name: nodeId,
    status,
    events: [],
    inspection_loaded: false,
  };
}

for (const status of ["completed", "running"]) {
  test(`drawer loads the tail of a 649-event ${status} run before subscribing`, async () => {
    const events = Array.from({ length: 649 }, (_, i) => ({ event_id: `e-${i + 1}`, sequence: i + 1, type: i === 648 ? "agent.completed" : "tool.completed" }));
    const h = createHarness({ request: async url => url.includes("/inspection?")
      ? { events: events.slice(0, 500), latest_event_sequence: 500, events_has_more: true }
      : { items: events.slice(500), next_after_sequence: 649, has_more: false } });
    h.detail.agent_delegations = [delegation("dag-a", "node-a", "run-a", status)];
    h.controller.openInspection("dag-a", "node-a");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.detail.agent_delegations[0].events.length, 649);
    assert.equal(h.detail.agent_delegations[0].events.at(-1).type, "agent.completed");
    if (status === "running") assert.match(h.sources[0].url, /after_sequence=649/);
    else assert.equal(h.sources.length, 0);
    h.controller.closeStream();
  });
}

test("drawer ignores a page that arrives after switching nodes", async () => {
  let resolvePage;
  const h = createHarness({ request: async url => url.includes("/inspection?")
    ? { events: [{ sequence: 1 }], latest_event_sequence: 1, events_has_more: true }
    : new Promise(resolve => { resolvePage = resolve; }) });
  h.detail.agent_delegations = [delegation("dag-a", "node-a", "run-a")];
  h.controller.openInspection("dag-a", "node-a");
  await new Promise(resolve => setImmediate(resolve));
  h.controller.closeInspection();
  resolvePage({ items: [{ sequence: 2 }], next_after_sequence: 2, has_more: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.detail.agent_delegations[0].events.length, 1);
  assert.equal(h.sources.length, 0);
});

test("Agent inspection ignores a stale response after the selected DAG-node changes", async () => {
  const pending = new Map();
  const harness = createHarness({
    request: (url) => new Promise((resolve) => pending.set(url, resolve)),
  });
  harness.detail = {
    ...harness.detail,
    agent_delegations: [
      delegation("dag-a", "node-a", "run-a"),
      delegation("dag-b", "node-b", "run-b"),
    ],
  };

  harness.controller.openInspection("dag-a", "node-a");
  harness.controller.openInspection("dag-b", "node-b");
  assert.equal(harness.inspection.nodeId, "node-b");
  pending.get("/api/agent-runs/run-a/inspection?message_limit=20&action_limit=100&event_limit=500")({
    messages: [{ message_id: "stale" }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.detail.agent_delegations[0].inspection_loaded, false);
  assert.equal(harness.inspection.nodeId, "node-b");

  pending.get("/api/agent-runs/run-b/inspection?message_limit=20&action_limit=100&event_limit=500")({
    messages: [{ message_id: "current" }],
    events: [],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.inspection.status, "ready");
  assert.equal(harness.detail.agent_delegations[1].messages[0].message_id, "current");
});

test("Agent inspection merges ordered events and closes one stream on terminal completion", async () => {
  const harness = createHarness({
    request: async () => ({
      messages: [],
      actions: [],
      events: [
        { event_id: "event-2", sequence: 2, type: "agent.progress", status: "running" },
        { event_id: "event-1", sequence: 1, type: "agent.started", status: "running" },
        { event_id: "event-2", sequence: 2, type: "agent.progress", status: "running" },
      ],
      latest_event_sequence: 2,
    }),
  });
  harness.detail = {
    ...harness.detail,
    agent_delegations: [delegation("dag-a", "node-a", "run-a")],
  };

  harness.controller.openInspection("dag-a", "node-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.detail.agent_delegations[0].events.map((event) => event.sequence), [1, 2]);
  assert.equal(harness.sources.length, 1);
  assert.match(harness.sources[0].url, /after_sequence=2/);

  harness.sources[0].emit("open");
  assert.equal(harness.inspection.streamStatus, "open");
  harness.sources[0].emit("agent.event", {
    data: JSON.stringify({
      event_id: "event-3",
      agent_run_id: "run-a",
      sequence: 3,
      type: "agent.completed",
      status: "succeeded",
    }),
  });
  assert.equal(harness.detail.agent_delegations[0].status, "completed");
  assert.equal(harness.inspection.streamStatus, "idle");
  assert.equal(harness.sources[0].closed, true);
});

test("Agent inspection exposes a retryable error and recovers in the same drawer", async () => {
  let attempt = 0;
  const harness = createHarness({
    request: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("inspection offline");
      return { messages: [], actions: [], events: [] };
    },
  });
  harness.detail = {
    ...harness.detail,
    agent_delegations: [delegation("dag-a", "node-a", "run-a", "completed")],
  };

  harness.controller.openInspection("dag-a", "node-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.inspection.status, "error");
  assert.equal(harness.inspection.error, "inspection offline");

  harness.controller.retryInspection();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.inspection.status, "ready");
  assert.equal(harness.inspection.error, "");
  assert.equal(harness.inspection.nodeId, "node-a");
});

for (const status of ["running", "completed"]) test(`Workflow Agent opens its own conversation directly (${status})`, async () => {
  const opened = [];
  const harness = createHarness({ openSession: async id => opened.push(id) });
  harness.detail = { ...harness.detail, agent_delegations: [
    { ...delegation("dag-other", "node-a", "run-other", status), child_session_id: "child-other" },
    { ...delegation("dag-a", "node-a", "run-a", status), child_session_id: "child-a" },
  ] };
  await harness.controller.openConversation("dag-a", "node-a");
  assert.deepEqual(opened, ["child-a"]);
  assert.equal(harness.inspection.nodeId, "");
  assert.equal(harness.requests.length, 0, "navigation does not need an intermediate inspection request");
});

test("queued Agent with no child conversation opens assignment details", async () => {
  const opened = [];
  const harness = createHarness({ openSession: async id => opened.push(id) });
  harness.detail = { ...harness.detail, agent_delegations: [delegation("dag-a", "node-a", "", "queued")] };
  await harness.controller.openConversation("dag-a", "node-a");
  assert.deepEqual(opened, []);
  assert.equal(harness.inspection.nodeId, "node-a");
  assert.equal(harness.inspection.status, "ready");
});

test("a missing Workflow node never opens a different Workflow's same-name conversation", async () => {
  const opened = [];
  const harness = createHarness({ openSession: async id => opened.push(id) });
  harness.detail = { ...harness.detail, agent_delegations: [
    { ...delegation("dag-other", "node-a", "run-other", "completed"), child_session_id: "wrong-child" },
  ] };
  await harness.controller.openConversation("dag-a", "node-a");
  assert.deepEqual(opened, []);
  assert.equal(harness.inspection.status, "error");
});
