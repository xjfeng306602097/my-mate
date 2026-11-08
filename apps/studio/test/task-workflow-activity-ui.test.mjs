import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { emptyTaskWorkflowInspection } from "../src/task-activity-store.js";
import { createTaskActivityView } from "../src/task-activity-view.js";

function workflowDag(overrides = {}) {
  return {
    dag_id: "dag-completed",
    title: "Release workflow",
    objective: "Ship the release safely.",
    status: "completed",
    created_at: "2026-08-16T08:00:00.000Z",
    updated_at: "2026-08-16T08:10:00.000Z",
    budget_usage: { tokens: 2400 },
    nodes: [
      { node_id: "draft", task_id: "task-draft", name: "Draft release", status: "completed" },
      { node_id: "review", task_id: "task-review", name: "Review release", status: "completed" },
    ],
    ...overrides,
  };
}

function workflowDetail() {
  const completed = workflowDag();
  const running = workflowDag({
    dag_id: "dag-running",
    status: "running",
    created_at: "2026-08-16T09:00:00.000Z",
    updated_at: "2026-08-16T09:05:00.000Z",
    nodes: [
      { node_id: "research", task_id: "task-research", name: "Research", status: "completed" },
      { node_id: "write", task_id: "task-write", name: "Write", status: "running" },
    ],
  });
  return {
    session: { session_id: "session-workflows" },
    agent_dag: running,
    agent_dags: [running, completed],
    agent_delegations: [
      {
        dag_id: completed.dag_id,
        node_id: "draft",
        agent_run_id: "run-draft-2",
        latest_summary: "Draft accepted.",
      },
    ],
    timeline_summary: { loaded: true, loading: false, has_more: false, error: "" },
  };
}

function createWorkflowHarness(stateOverrides = {}) {
  const state = {
    workspaceDetail: workflowDetail(),
    taskWorkflowInspection: emptyTaskWorkflowInspection(),
    ui: { taskTimelineFilter: "all", taskTimelineExpanded: true },
    ...stateOverrides,
  };
  const view = createTaskActivityView({
    escapeHtml: (value) => String(value ?? ""),
    formatWorkspaceTimestamp: (value) => String(value || ""),
    statusTone: (status) => status === "completed" ? "success" : status === "failed" ? "danger" : "info",
    taskStatusLabel: (status) => String(status || "queued").replaceAll("_", " "),
  });
  return {
    state,
    renderTaskActivityTimeline: (detail) => view.renderTaskActivityTimeline(detail, state.ui),
    renderTaskWorkflowInspectionModal: (detail) => view.renderTaskWorkflowInspectionModal(
      detail,
      state.taskWorkflowInspection,
    ),
  };
}

test("Task activity keeps same-name DAG runs as separate Workflow entries with the active run first", () => {
  const { renderTaskActivityTimeline } = createWorkflowHarness();
  const html = renderTaskActivityTimeline(workflowDetail());

  assert.match(html, /<option value="workflows" >Workflows · 2<\/option>/);
  assert.doesNotMatch(html, /<option value="agents"/);
  assert.match(html, /data-action="open-task-workflow-detail" data-dag-id="dag-running"/);
  assert.match(html, /data-action="open-task-workflow-detail" data-dag-id="dag-completed"/);
  assert.ok(html.indexOf('data-dag-id="dag-running"') < html.indexOf('data-dag-id="dag-completed"'));
  assert.equal((html.match(/<strong>Release workflow<\/strong>/g) || []).length, 2);
});

test("opening Activity log shows recent items while full history stays available on demand", () => {
  const items = Array.from({ length: 12 }, (_, index) => ({
    title: `Activity ${index + 1}`, group: "conversation", summary: "Recorded result", tone: "neutral",
  }));
  const view = createTaskActivityView({ buildTaskTimeline: () => items });
  const recent = view.renderTaskActivityTimeline({}, { taskTimelineExpanded: true });
  assert.match(recent, /aria-label="Task activity" open/);
  assert.equal((recent.match(/class="task-activity-item /g) || []).length, 6);
  assert.match(recent, /Show all 12 activities/);
  const all = view.renderTaskActivityTimeline({}, { taskTimelineExpanded: true, taskTimelineShowAll: true });
  assert.equal((all.match(/class="task-activity-item /g) || []).length, 12);
  assert.match(all, /Show recent activity/);
  assert.equal(items.length, 12);
});

test("Task activity prefers bounded Workflow Run summaries over raw DAG compatibility records", () => {
  const detail = workflowDetail();
  detail.workflow_runs = [{
    workflow_run_id: "dag-summary",
    title: "Summary contract workflow",
    objective: "Render the product projection.",
    status: "succeeded",
    active: false,
    created_at: "2026-08-16T10:00:00.000Z",
    updated_at: "2026-08-16T10:10:00.000Z",
    progress: { completed: 3, failed: 0, skipped: 0, total: 3 },
    result_summary: "Release was verified.",
    node_summaries: [],
    child_dag_count: 0,
  }];
  const { renderTaskActivityTimeline } = createWorkflowHarness({ workspaceDetail: detail });
  const html = renderTaskActivityTimeline(detail);

  assert.match(html, /data-dag-id="dag-summary"/);
  assert.match(html, /Summary contract workflow/);
  assert.match(html, /Release was verified\./);
  assert.doesNotMatch(html, /data-dag-id="dag-running"/);
  assert.doesNotMatch(html, /data-dag-id="dag-completed"/);
});

test("Workflow drawer defers node details until the selected run finishes loading", () => {
  const detail = workflowDetail();
  const { state, renderTaskWorkflowInspectionModal } = createWorkflowHarness();
  state.taskWorkflowInspection = {
    sessionId: detail.session.session_id,
    dagId: "dag-running",
    detail: null,
    loading: true,
    error: "",
  };

  const html = renderTaskWorkflowInspectionModal(detail);
  assert.match(html, /Loading Workflow details/);
  assert.doesNotMatch(html, /<strong>Workflow details<\/strong>/);
  assert.doesNotMatch(html, /Open Agent/);
});

test("loaded Workflow drawer shows the run result, attempts, and Agent drill-down", () => {
  const detail = workflowDetail();
  const completed = detail.agent_dags.find((dag) => dag.dag_id === "dag-completed");
  const { state, renderTaskWorkflowInspectionModal } = createWorkflowHarness();
  state.taskWorkflowInspection = {
    sessionId: detail.session.session_id,
    dagId: completed.dag_id,
    loading: false,
    error: "",
    detail: {
      dag: completed,
      tasks: [
        { task_id: "task-draft", objective: "Prepare the release draft." },
        { task_id: "task-review", objective: "Review the release draft." },
      ],
      agent_runs: [
        { agent_run_id: "run-draft-1", workflow_run_id: completed.dag_id, node_run_id: "draft", attempt: 1 },
        { agent_run_id: "run-draft-2", workflow_run_id: completed.dag_id, node_run_id: "draft", attempt: 2 },
      ],
      aggregation: { status: "completed", summary: "Release approved and published." },
    },
  };

  const html = renderTaskWorkflowInspectionModal(detail);
  assert.match(html, /<strong>Final result<\/strong>/);
  assert.match(html, /Release approved and published\./);
  assert.match(html, /2 attempts/);
  assert.match(html, /data-action="open-agent-delegation-conversation"/);
  assert.match(html, />Open Agent<\/button>/);
  assert.match(html, /Workflow progress/);
  assert.match(html, /task-workflow-progress-bar/);
  assert.match(html, /Technical record/);
});

test("Workflow drawer includes child DAG nodes without mixing same-name node attempts", () => {
  const detail = workflowDetail();
  const root = detail.agent_dags.find((dag) => dag.dag_id === "dag-completed");
  const child = workflowDag({
    dag_id: "dag-child",
    parent_dag_id: root.dag_id,
    title: "Specialist child",
    nodes: [{ node_id: "draft", task_id: "task-child-draft", name: "Child draft", status: "completed" }],
  });
  detail.agent_delegations.push({
    dag_id: child.dag_id,
    node_id: "draft",
    agent_run_id: "run-child-draft",
    latest_summary: "Child draft accepted.",
  });
  const { state, renderTaskWorkflowInspectionModal } = createWorkflowHarness();
  state.workspaceDetail = detail;
  state.taskWorkflowInspection = {
    sessionId: detail.session.session_id,
    dagId: root.dag_id,
    loading: false,
    error: "",
    detail: {
      dag: root,
      aggregation: { status: "completed", summary: "All parent and child work completed." },
      workflow: {
        dags: [root, child],
        tasks: [{ task_id: "task-child-draft", objective: "Prepare specialist draft." }],
        gates: [{
          gate_id: "gate-child-draft",
          dag_id: child.dag_id,
          node_id: "draft",
          status: "resolved",
          prompt: "Approve the specialist draft.",
        }],
        agent_runs: [
          { agent_run_id: "run-root-draft", workflow_run_id: root.dag_id, node_run_id: "draft", attempt: 1 },
          { agent_run_id: "run-child-draft", workflow_run_id: child.dag_id, node_run_id: "draft", attempt: 1 },
          { agent_run_id: "run-child-draft-2", workflow_run_id: child.dag_id, node_run_id: "draft", attempt: 2 },
        ],
      },
    },
  };

  const html = renderTaskWorkflowInspectionModal(detail);
  assert.match(html, /3 steps · 2 workflows · 3 Agent runs · 1 approval/);
  assert.match(html, /Specialist child/);
  assert.match(html, /Gate: resolved/);
  assert.match(html, /data-dag-id="dag-child" data-node-id="draft"/);
  assert.match(html, /2 attempts/);
});

test("Task activity filter and lazy-detail source contracts remain wired", () => {
  const appSource = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  const controllerSource = readFileSync(new URL("../src/task-activity-controller.js", import.meta.url), "utf8");
  assert.match(appSource, /field === "taskActivity\.filter"[\s\S]*?taskActivityController\.selectTimelineFilter\(value\)/);
  assert.match(controllerSource, /\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/workflow-runs\/\$\{encodeURIComponent\(dagId\)\}/);
  assert.match(controllerSource, /if \(workflowDags\.length \|\| \(detail\.workflow_runs \|\| \[\]\)\.length\)/);
  assert.doesNotMatch(controllerSource, /agent-dags\/\$\{encodeURIComponent/);
  assert.doesNotMatch(appSource, /function renderTaskActivityTimeline/);
  assert.doesNotMatch(appSource, /async function loadTaskTimelineDetails/);
  assert.match(appSource, /taskWorkflowInspectionTrigger = button/);
  assert.match(appSource, /task-workflow-inspection-drawer/);
  assert.match(appSource, /focusInspection:\s*\(\)\s*=>\s*\{[\s\S]*?const sessionId = getWorkspaceSessionId\(state\.workspaceDetail\);[\s\S]*?const dagId = state\.taskWorkflowInspection\?\.dagId;[\s\S]*?activeStudioModal\(\) !== drawer/);
  assert.match(appSource, /restoreInspectionFocus: \(\) => \{/);
  assert.match(controllerSource, /focusInspection\(\);/);
  assert.match(controllerSource, /restoreInspectionFocus\(\);/);
});
