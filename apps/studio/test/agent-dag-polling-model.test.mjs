import assert from "node:assert/strict";
import test from "node:test";

import { agentDagPollingDecision, mergeAgentDagSummary } from "../src/agent-dag-polling-model.js";
import * as dagPolling from "../src/agent-dag-polling-model.js";
import { createAppRenderHarness } from "./helpers/app-render-harness.mjs";

test("DAG detail follows event cursors and retains newer failures across refresh", async () => {
  const state = { agentOrchestration: { selectedDagId: "dag-1", dags: [] } };
  const events = Array.from({ length: 150 }, (_, index) => ({ sequence: index + 1, type: index === 149 ? "run.failed" : "node.completed" }));
  const cursors = [];
  const harness = createAppRenderHarness({
    functions: ["loadAgentDagDetail"], state,
    exclude: ["request", "render", "scheduleAgentDagDetailPolling", "stopAgentDagDetailPolling", "mergeAgentDagSummary"],
    globals: {
      ...dagPolling, agentDagDetailRequestSequence: 0, render() {}, stopAgentDagDetailPolling() {}, scheduleAgentDagDetailPolling() {},
      request: async (path) => {
        if (path.includes("/events")) {
          const cursor = Number(new URL(path, "http://local").searchParams.get("after_sequence") || 0);
          cursors.push(cursor);
          const remaining = events.filter(event => event.sequence > cursor), items = remaining.slice(0, 100);
          return { items, has_more: remaining.length > 100, next_after_sequence: items.at(-1)?.sequence || cursor };
        }
        return path.includes("state-edits") ? { items: [] } : { dag: { dag_id: "dag-1", status: "failed" } };
      },
    },
  });
  await harness.fns.loadAgentDagDetail("dag-1", false);
  assert.equal(state.agentOrchestration.events.at(-1).type, "run.failed");
  await harness.fns.loadAgentDagDetail("dag-1", false, { background: true });
  assert.equal(state.agentOrchestration.events.length, 150);
  assert.deepEqual(cursors, [0, 100, 150]);
});

test("detail polling refreshes the matching DAG list summary", () => {
  const items = [
    { dag_id: "dag-1", title: "Long task", status: "running", state_revision: 7 },
    { dag_id: "dag-2", title: "Other task", status: "completed", state_revision: 2 },
  ];

  const merged = mergeAgentDagSummary(items, {
    dag_id: "dag-1",
    status: "completed",
    state_revision: 10,
    revision: 12,
  });

  assert.deepEqual(merged[0], {
    dag_id: "dag-1",
    title: "Long task",
    status: "completed",
    state_revision: 10,
    revision: 12,
  });
  assert.equal(merged[1], items[1]);
  assert.notEqual(merged, items);
});

test("detail polling can insert a DAG missing from the current page", () => {
  const dag = { dag_id: "dag-new", status: "running", state_revision: 0 };
  assert.deepEqual(mergeAgentDagSummary([], dag), [dag]);
});

test("polls active DAGs and slows down while waiting for a person", () => {
  assert.deepEqual(agentDagPollingDecision({ dag: { status: "running" } }), {
    shouldPoll: true,
    delayMs: 1_000,
    reason: "running",
  });
  assert.deepEqual(agentDagPollingDecision({ dag: { status: "waiting_human" } }), {
    shouldPoll: true,
    delayMs: 2_000,
    reason: "waiting_human",
  });
});

test("keeps polling a completed DAG until final aggregation settles", () => {
  assert.equal(agentDagPollingDecision({
    dag: { status: "completed" },
    aggregation: { status: "not_started" },
  }).shouldPoll, true);
  assert.equal(agentDagPollingDecision({
    dag: { status: "completed" },
    aggregation: { status: "running" },
  }).shouldPoll, true);
});

test("stops after aggregation completes or fails", () => {
  assert.equal(agentDagPollingDecision({
    dag: { status: "completed" },
    aggregation: { status: "completed" },
  }).shouldPoll, false);
  assert.equal(agentDagPollingDecision({
    dag: { status: "completed" },
    aggregation: { status: "failed" },
  }).shouldPoll, false);
  assert.equal(agentDagPollingDecision({ dag: { status: "cancelled" } }).shouldPoll, false);
});
