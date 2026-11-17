import assert from "node:assert/strict";
import test from "node:test";

import { createTaskActivityController } from "../src/task-activity-controller.js";
import { emptyTaskWorkflowInspection } from "../src/task-activity-store.js";

function createControllerHarness(overrides = {}) {
  let detail = {
    session: { session_id: "session-a" },
    timeline_summary: { loaded: false, loading: false, has_more: false, error: "" },
    agent_delegations: [],
    agent_dags: [],
    workflow_runs: [],
  };
  let inspection = emptyTaskWorkflowInspection();
  let ui = { taskTimelineFilter: "all", taskTimelineExpanded: false };
  const calls = [];
  let renders = 0;
  let inspectionFocuses = 0;
  let inspectionFocusRestores = 0;
  const controller = createTaskActivityController({
    getWorkspaceDetail: () => detail,
    getWorkspaceSessionId: (value) => value?.session?.session_id || "",
    getInspection: () => inspection,
    setInspection: (value) => { inspection = value; },
    getUi: () => ui,
    setUi: (value) => { ui = value; },
    request: async (url) => {
      calls.push(url);
      return { items: [], has_more: false, next_after_sequence: 0 };
    },
    renderTimeline: () => { renders += 1; },
    renderInspection: () => { renders += 1; },
    focusInspection: () => { inspectionFocuses += 1; },
    restoreInspectionFocus: () => { inspectionFocusRestores += 1; },
    ...overrides,
  });
  return {
    controller,
    calls,
    get detail() { return detail; },
    set detail(value) { detail = value; },
    get inspection() { return inspection; },
    get ui() { return ui; },
    get renders() { return renders; },
    get inspectionFocuses() { return inspectionFocuses; },
    get inspectionFocusRestores() { return inspectionFocusRestores; },
  };
}

test("Timeline loading skips Agent event scans when bounded Workflow summaries exist", async () => {
  const harness = createControllerHarness();
  harness.detail = {
    ...harness.detail,
    workflow_runs: [{ workflow_run_id: "run-a", status: "running" }],
  };
  await harness.controller.loadTimelineDetails();
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.detail.timeline_summary.loaded, true);
  assert.equal(harness.detail.timeline_summary.has_more, false);
});

test("showing more activities does not collapse the log or fetch Agent data", () => {
  const harness = createControllerHarness();
  harness.controller.setTimelineExpanded(true);
  assert.notEqual(harness.ui.taskTimelineShowAll, true);
  harness.controller.toggleTimelineItems();
  assert.equal(harness.ui.taskTimelineExpanded, true);
  assert.equal(harness.ui.taskTimelineShowAll, true);
  harness.controller.toggleTimelineItems();
  assert.equal(harness.ui.taskTimelineExpanded, true);
  assert.equal(harness.ui.taskTimelineShowAll, false);
  assert.equal(harness.renders, 2);
  assert.deepEqual(harness.calls, []);
});

test("Timeline controller merges paged Agent events and retains the opaque cursor", async () => {
  const harness = createControllerHarness({
    request: async (url) => {
      harness.calls.push(url);
      return {
        items: [
          { event_id: "event-1", sequence: 1, type: "agent.started" },
          { event_id: "event-2", sequence: 2, type: "agent.completed" },
          { event_id: "event-2", sequence: 2, type: "agent.completed", summary: "duplicate" },
        ],
        has_more: true,
        next_after_sequence: 2,
      };
    },
  });
  harness.detail = {
    ...harness.detail,
    agent_delegations: [{ agent_run_id: "agent-run-a", events: [] }],
  };
  await harness.controller.loadTimelineDetails();
  assert.match(harness.calls[0], /\/api\/agent-runs\/agent-run-a\/events\?limit=100&after_sequence=0/);
  assert.deepEqual(harness.detail.agent_delegations[0].events.map((event) => event.sequence), [1, 2]);
  assert.equal(harness.detail.agent_delegations[0].latest_event_sequence, 2);
  assert.equal(harness.detail.agent_delegations[0].timeline_has_more, true);
  assert.equal(harness.detail.timeline_summary.has_more, true);
});

test("Workflow inspection ignores a response for a run that is no longer selected", async () => {
  const pending = new Map();
  const harness = createControllerHarness({
    request: (url) => new Promise((resolve) => pending.set(url, resolve)),
  });
  harness.detail = {
    ...harness.detail,
    agent_dags: [
      { dag_id: "dag-a", status: "running" },
      { dag_id: "dag-b", status: "running" },
    ],
  };
  const first = harness.controller.openWorkflowInspection("dag-a");
  assert.equal(harness.inspection.dagId, "dag-a");
  assert.equal(harness.inspection.loading, true);
  const second = harness.controller.openWorkflowInspection("dag-b");
  assert.equal(harness.inspection.dagId, "dag-b");
  pending.get("/api/sessions/session-a/workflow-runs/dag-a")({ dag: { dag_id: "dag-a" } });
  await first;
  assert.equal(harness.inspection.dagId, "dag-b");
  assert.equal(harness.inspection.loading, true);
  pending.get("/api/sessions/session-a/workflow-runs/dag-b")({ dag: { dag_id: "dag-b" } });
  await second;
  assert.equal(harness.inspection.detail.dag.dag_id, "dag-b");
  assert.equal(harness.inspection.loading, false);
});

test("Workflow inspection focuses on open and restores focus on close", async () => {
  const harness = createControllerHarness();
  await harness.controller.openWorkflowInspection("dag-a");
  assert.equal(harness.inspectionFocuses, 1);
  harness.controller.closeWorkflowInspection();
  assert.equal(harness.inspectionFocusRestores, 1);
  assert.deepEqual(harness.inspection, emptyTaskWorkflowInspection());
});
