import test from "node:test";
import assert from "node:assert/strict";
import {
  matchesMobileExecutionFilter,
  mergeMobileExecutions,
} from "../lib/mobile-executions";
import type { MobileRunSummary, MobileWorkflowSummary } from "../lib/types";

function run(overrides: Partial<MobileRunSummary> = {}): MobileRunSummary {
  return {
    run_id: "run-1",
    template_id: "template",
    template_version: 1,
    proposal_id: null,
    status: "completed",
    intent: "Legacy mission",
    current_summary: "Done",
    updated_at: "2026-08-29T10:00:00.000Z",
    active_task: null,
    pending_approval_count: 0,
    pending_human_input_count: 0,
    artifact_count: 0,
    next_actions: [],
    ...overrides,
  };
}

function workflow(overrides: Partial<MobileWorkflowSummary> = {}): MobileWorkflowSummary {
  return {
    available_actions: [],
    workflow_run_id: "workflow-1",
    session_id: "session-1",
    title: "Canonical workflow",
    objective: "Ship",
    status: "running",
    active: true,
    updated_at: "2026-08-29T11:00:00.000Z",
    progress: {
      queued: 0,
      running: 1,
      waiting: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
      total: 1,
    },
    next_action: null,
    current_blocker: null,
    artifact_count: 0,
    ...overrides,
  };
}

test("mergeMobileExecutions keeps canonical and legacy entries ordered by freshness", () => {
  const items = mergeMobileExecutions(
    [workflow()],
    [run()],
  );

  assert.deepEqual(
    items.map((item) => `${item.kind}:${item.id}`),
    ["workflow:workflow-1", "run:run-1"],
  );
});

test("execution filters cover canonical workflow statuses", () => {
  assert.equal(matchesMobileExecutionFilter("queued", "active"), true);
  assert.equal(matchesMobileExecutionFilter("running", "active"), true);
  assert.equal(matchesMobileExecutionFilter("waiting_human", "waiting"), true);
  assert.equal(matchesMobileExecutionFilter("completed", "done"), true);
  assert.equal(matchesMobileExecutionFilter("cancelled", "failed"), true);
  assert.equal(matchesMobileExecutionFilter("completed", "active"), false);
});
