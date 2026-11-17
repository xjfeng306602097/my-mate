import assert from "node:assert/strict";
import test from "node:test";

import {
  beginTaskWorkflowInspection,
  completeTaskWorkflowInspection,
  emptyTaskWorkflowInspection,
  failTaskWorkflowInspection,
  normalizeTaskActivityFilter,
  selectTaskActivityFilter,
  setTaskActivityExpanded,
} from "../src/task-activity-store.js";

test("Task Activity filter transitions keep the disclosure open and reject unknown filters", () => {
  const selected = selectTaskActivityFilter({ taskTimelineExpanded: false, taskTimelineShowAll: true }, "workflows");
  assert.equal(selected.taskTimelineFilter, "workflows");
  assert.equal(selected.taskTimelineExpanded, true);
  assert.equal(selected.taskTimelineShowAll, false);
  assert.equal(normalizeTaskActivityFilter("unknown"), "all");
  assert.equal(setTaskActivityExpanded(selected, false).taskTimelineExpanded, false);
});

test("Workflow inspection transitions preserve same-run detail and ignore stale completions", () => {
  const empty = emptyTaskWorkflowInspection();
  const loading = beginTaskWorkflowInspection(empty, { sessionId: "session-a", dagId: "dag-a" });
  const completed = completeTaskWorkflowInspection(loading, {
    sessionId: "session-a",
    dagId: "dag-a",
    detail: { dag: { dag_id: "dag-a" } },
  });
  const refreshing = beginTaskWorkflowInspection(completed, { sessionId: "session-a", dagId: "dag-a" });
  assert.equal(refreshing.detail.dag.dag_id, "dag-a");
  assert.equal(refreshing.loading, true);

  const stale = completeTaskWorkflowInspection(refreshing, {
    sessionId: "session-b",
    dagId: "dag-b",
    detail: { dag: { dag_id: "dag-b" } },
  });
  assert.equal(stale, refreshing);

  const failed = failTaskWorkflowInspection(refreshing, {
    sessionId: "session-a",
    dagId: "dag-a",
    error: "Network unavailable.",
  });
  assert.equal(failed.loading, false);
  assert.equal(failed.error, "Network unavailable.");
  assert.equal(failed.detail.dag.dag_id, "dag-a");
});
