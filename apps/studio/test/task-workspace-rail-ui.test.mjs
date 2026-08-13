// DOM-level regression coverage for the Task workspace right rail tab
// contract (TW-01 D1/D4/D6): the Workflow / Outputs / Preview tab strip, the
// Outputs grouping, and the rail Preview mount slot. Rendered with the real
// app.js functions through test/helpers/app-render-harness.mjs — no browser
// required.

import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import {
  agentStepInspectionPresentation,
  buildTaskWorkflowGraph,
  buildTaskRunbook,
  clampTaskRailWidth,
  effectiveAgentDelegationForInspection,
  groupAgentOutputs,
  hasTaskBreakdown,
  normalizeGuideSteps,
  pendingAgentDagGateForStep,
  taskContextPreviewTarget,
  taskProgressPresentation,
  taskResultPresentation,
  taskWorkspaceDefaultRailTab,
  taskWorkspaceRailTabs,
  TASK_RAIL_MAX_WIDTH,
  TASK_RAIL_MIN_WIDTH,
} from "../src/task-workspace-model.js";
import { buildTaskExecutionRouteModel, taskExecutionRouteLabel } from "../src/task-execution-route-model.js";
import { isAgentDelegationRunning } from "../src/agent-run-status-model.js";
import {
  agentFieldLabel,
  buildSubAgentConversationPresentation,
  parseAgentStructuredResult,
  visibleAgentResultEntries,
} from "../src/agent-conversation-presenter.js";

function railDetail(overrides = {}) {
  return {
    agent_dag: {
      dag_id: "dag-1",
      status: "running",
      title: "Demo DAG",
      nodes: [
        { node_id: "n1", name: "Collect sources", status: "completed", depends_on: [] },
        { node_id: "n2", name: "Draft brief", status: "running", depends_on: ["n1"] },
      ],
    },
    agent_delegations: [
      { node_id: "n1", status: "completed", agent_name: "Collector", latest_summary: "Gathered sources" },
      { node_id: "n2", status: "running", agent_name: "Drafter" },
    ],
    agent_dag_artifacts: [
      { artifact_id: "art-1", name: "brief.md", metadata: { output_role: "final" } },
    ],
    ...overrides,
  };
}

const RAIL_UI = {
  taskRailCollapsed: false,
  taskRailVisibilityTouched: true,
  taskRailWidth: 420,
  taskRailTab: "task",
  taskRailUserSelected: false,
};

function createRailHarness(stateOverrides = {}) {
  const state = createStudioState({
    ui: { ...RAIL_UI, ...(stateOverrides.ui || {}) },
    browserPreview: { viewport: "desktop", debugOpen: false, ...(stateOverrides.browserPreview || {}) },
  });
  const harness = createAppRenderHarness({
    functions: ["renderTaskWorkspaceRail"],
    exclude: [
      "activeTaskPreview",
      "buildTaskExperience",
      "renderTaskResults",
      "renderDagProposalSummary",
      "renderTaskTechnicalSection",
      "buildTaskResultItems",
      "getWorkspaceMissionSpec",
    ],
    globals: {
      deriveTaskGuidance,
      normalizeGuideSteps,
      buildTaskWorkflowGraph,
      hasTaskBreakdown,
      buildTaskRunbook,
      taskProgressPresentation,
      taskResultPresentation,
      agentStepInspectionPresentation,
      effectiveAgentDelegationForInspection,
      pendingAgentDagGateForStep,
      groupAgentOutputs,
      taskContextPreviewTarget,
      taskWorkspaceRailTabs,
      taskWorkspaceDefaultRailTab,
      clampTaskRailWidth,
      TASK_RAIL_MIN_WIDTH,
      TASK_RAIL_MAX_WIDTH,
      TASK_RAIL_TAB_LABELS: { task: "Workflow", outputs: "Outputs", preview: "Preview" },
      buildTaskExecutionRouteModel,
      taskExecutionRouteLabel,
      isAgentDelegationRunning,
      agentFieldLabel,
      buildSubAgentConversationPresentation,
      visibleAgentResultEntries,
      parseAgentStructuredResult,
      desktopHost: { preview: {} },
      activeTaskPreview: () => null,
      renderTaskResults: () => '<div data-test-final-outputs>FINAL OUTPUTS</div>',
      renderDagProposalSummary: () => '<div data-test-proposal-review><button data-action="confirm-dag-proposal">Approve &amp; start</button></div>',
      renderTaskTechnicalSection: () => "",
      buildTaskResultItems: () => ({ resultItems: [] }),
      getWorkspaceMissionSpec: () => null,
      buildTaskExperience: (detail) => ({
        guidance: deriveTaskGuidance(detail, { proposalStatus: state.planner.activeProposal?.status || "" }),
      }),
    },
    state,
  });
  return { state, sandbox: harness.sandbox, ...harness.fns };
}

function previewState() {
  return {
    previewSessionId: "preview-1",
    taskId: "task-1",
    allowedOrigin: "http://localhost:7100",
    url: "http://localhost:7100",
    status: "ready",
    viewport: "desktop",
  };
}

function createPreviewRailHarness(stateOverrides = {}) {
  const harness = createRailHarness(stateOverrides);
  harness.sandbox.activeTaskPreview = () => previewState();
  return harness;
}

test("DAG tasks render Workflow and Outputs without an unavailable Preview tab", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /class="task-workspace-rail-tabs"/);
  assert.match(html, /--task-rail-tab-count:2/);
  const tabs = [...html.matchAll(/data-action="select-task-rail-tab" data-tab="(\w+)">(\w+)</g)].map(
    (match) => [match[1], match[2]],
  );
  assert.deepEqual(tabs, [["task", "Workflow"], ["outputs", "Outputs"]]);
  assert.match(html, /aria-label="Task activity"/);
  assert.match(html, /<strong>Task activity<\/strong>/);
  assert.match(html, /Assigned tasks, workflow, and outputs/);
});

test("a direct generated-file review does not invent a Workflow tab", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail({
    session: { session_id: "direct-file", status: "waiting_human" },
    task_guide: [{ step_id: "direct-objective", title: "Create spreadsheet", status: "waiting_human" }],
    workspace_change_set: {
      change_set_id: "generated-xlsx",
      origin: "artifact",
      status: "pending",
      changes: [{ relative_path: "outputs/solar-terms.xlsx", kind: "added" }],
    },
    task_checkpoint: {
      status: "waiting_human",
      provider_state: { completion_contract: { status: "blocked" } },
    },
  });
  assert.ok(!html.includes('data-tab="task"'));
  assert.ok(!html.includes(">Workflow</button>"));
  assert.match(html, /data-tab="outputs"/);
  assert.match(html, /Review required/);
  assert.ok(!html.includes("Required DAG acceptance checks"));
});

test("rail stays hidden until requested", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: false, taskRailVisibilityTouched: false },
  });
  assert.equal(renderTaskWorkspaceRail(railDetail()), "");
});

test("Reviewer rejection opens the untouched Guide rail with the recovery action", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: false, taskRailVisibilityTouched: false },
  });
  const html = renderTaskWorkspaceRail(railDetail({
    session: { session_id: "session-review", status: "waiting_human", metadata: {} },
    agent_dag: {
      dag_id: "dag-review",
      status: "waiting_human",
      nodes: [{
        node_id: "review",
        name: "Independent Review",
        role: "reviewer",
        status: "blocked",
        metadata: {
          review_verdict: "rejected",
          review: { required_revisions: ["Correct the unsupported claim."] },
        },
      }],
    },
    agent_delegations: [{ node_id: "review", status: "blocked", agent_name: "Reviewer" }],
  }));
  assert.match(html, /data-action="retry-task-agent-dag"/);
  assert.match(html, /Revise and retry/);
});

test("manual collapse remains authoritative when a task needs recovery", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: true, taskRailVisibilityTouched: true },
  });
  assert.equal(renderTaskWorkspaceRail(railDetail({
    session: { session_id: "session-review", status: "waiting_human", metadata: {} },
    agent_dag: {
      dag_id: "dag-review",
      status: "waiting_human",
      nodes: [{
        node_id: "review",
        role: "reviewer",
        status: "blocked",
        metadata: { review_verdict: "rejected" },
      }],
    },
    agent_delegations: [{ node_id: "review", status: "blocked" }],
  })), "");
});

test("Workflow tab is the default while work is running and only shows the DAG", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /aria-selected="true" class="selected" data-action="select-task-rail-tab" data-tab="task"/);
  assert.match(html, /<section class="task-guide-rail task-workflow-rail"/);
  assert.match(html, /class="task-workflow-map"/);
  assert.ok(!html.includes("task-context-panel"));
  assert.ok(!html.includes("task-output-rail"));
  assert.ok(!html.includes("task-preview-surface"));
});

test("Workflow status separates failed and skipped nodes from succeeded progress", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailTab: "task", taskRailUserSelected: true },
  });
  const html = renderTaskWorkspaceRail(railDetail({
    agent_dag: {
      dag_id: "dag-failed-branch",
      status: "failed",
      title: "Failed DAG",
      nodes: [
        { node_id: "failed", name: "Provider request", status: "failed" },
        { node_id: "skipped", name: "Downstream work", status: "skipped", depends_on: ["failed"] },
      ],
    },
    agent_delegations: [],
  }));
  assert.match(html, /0 of 2 succeeded/);
  assert.match(html, />Failed <b>1<\/b>/);
  assert.match(html, />Skipped <b>1<\/b>/);
  assert.ok(!html.includes("2 of 2 succeeded"));
});

test("a pending workspace change set defaults to the Outputs tab", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail({
    agent_dag: {
      dag_id: "dag-1",
      status: "completed",
      title: "Demo DAG",
      nodes: [
        { node_id: "n1", name: "Collect sources", status: "completed" },
        { node_id: "n2", name: "Draft brief", status: "completed" },
      ],
    },
    agent_delegations: [
      { node_id: "n1", status: "completed", agent_name: "Collector", latest_summary: "Gathered sources", acceptance_result: { status: "verified" } },
      { node_id: "n2", status: "completed", agent_name: "Drafter", latest_summary: "Drafted brief", acceptance_result: { status: "verified" } },
    ],
    workspace_change_set: { status: "pending", change_set_id: "cs-1", changes: [{}] },
  }));
  assert.match(html, /aria-selected="true" class="selected" data-action="select-task-rail-tab" data-tab="outputs"/);
  assert.match(html, /<section class="task-output-rail"/);
  assert.match(html, /Awaiting change review/);
  assert.match(html, /data-action="open-workspace-diff-preview"/);
  assert.ok(!html.includes('data-action="review-task-workspace-change"'));
});

test("a review-ready Proposal is actionable inside the Workflow tab", () => {
  const { state, renderTaskWorkspaceRail } = createRailHarness();
  state.planner.activeProposal = { proposal_id: "proposal-review", status: "review_ready" };
  state.ui.taskRailTab = "task";
  state.ui.taskRailUserSelected = true;
  const html = renderTaskWorkspaceRail(railDetail({
    session: { session_id: "session-review", status: "waiting_human" },
    agent_dag: null,
    agent_delegations: [],
  }));
  assert.match(html, /class="task-workflow-proposal-review"/);
  assert.match(html, /data-test-proposal-review/);
  assert.match(html, /data-action="confirm-dag-proposal"/);
  assert.ok(!html.includes("Workflow ready for review"));
});

test("Guide projects one canonical Start workflow action for a confirmed Proposal", () => {
  const { state, renderTaskWorkspaceRail } = createRailHarness();
  state.planner.activeProposal = { proposal_id: "proposal-1", status: "confirmed" };
  state.ui.taskRailTab = "task";
  state.ui.taskRailUserSelected = true;
  const html = renderTaskWorkspaceRail(railDetail({
    session: { session_id: "session-1", status: "ready" },
    agent_dag: { dag_id: "dag-1", status: "ready", nodes: [] },
    agent_delegations: [],
  }));
  assert.match(html, /<span class="badge success">Ready<\/span>/);
  assert.equal((html.match(/data-action="launch-proposal-run"/g) || []).length, 1);
});

test("Outputs tab renders final deliverables and the supporting group", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailTab: "outputs", taskRailUserSelected: true },
  });
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /<section class="task-output-rail"/);
  assert.match(html, /data-test-final-outputs/);
  assert.match(html, /<details class="task-supporting-outputs">/);
  assert.match(html, /Gathered sources/);
  // Guide content is only rendered under the Guide tab.
  assert.ok(!html.includes("task-guide-rail"));
});

test("Preview tab renders the rail mount slot and toolbar", () => {
  const { renderTaskWorkspaceRail } = createPreviewRailHarness({
    ui: { taskRailTab: "preview", taskRailUserSelected: true },
    browserPreview: { status: "ready" },
  });
  const html = renderTaskWorkspaceRail(railDetail({ browser_sessions: [{ status: "ready" }] }));
  assert.match(html, /<section class="task-preview-surface /);
  assert.ok(!html.includes("is-expanded"));
  assert.match(html, /class="task-preview-toolbar"/);
  assert.match(html, /data-task-preview-slot/);
  assert.match(html, /data-action="task-preview-expand"/);
});

test("an expanded Preview replaces the rail slot with a placeholder (single mount slot)", () => {
  const { renderTaskWorkspaceRail } = createPreviewRailHarness({
    ui: { taskRailTab: "preview", taskRailUserSelected: true },
    browserPreview: { status: "ready", expanded: true },
  });
  const html = renderTaskWorkspaceRail(railDetail({ browser_sessions: [{ status: "ready" }] }));
  assert.match(html, /Preview is expanded/);
  assert.ok(!html.includes("data-task-preview-slot"));
});

test("user-selected tab wins over the model default", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailTab: "outputs", taskRailUserSelected: true },
  });
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /aria-selected="true" class="selected" data-action="select-task-rail-tab" data-tab="outputs"/);
});

test("app.js source contract: rail tabs, Preview docking, and pin threshold stay wired", () => {
  const source = readAppSource();
  // renderTaskWorkspaceRail wires only the task surfaces that actually exist.
  const railStart = source.indexOf("const TASK_RAIL_TAB_LABELS");
  const railEnd = source.indexOf("function taskRailIsCollapsed", railStart);
  const rail = source.slice(railStart, railEnd);
  assert.match(rail, /taskWorkspaceRailTabs\(detail\)/);
  assert.match(rail, /taskWorkspaceDefaultRailTab\(detail\)/);
  assert.match(rail, /state\.ui\.taskRailUserSelected \? state\.ui\.taskRailTab : fallback/);
  assert.match(rail, /class="task-workspace-rail-tabs"/);
  assert.match(rail, /data-action="select-task-rail-tab"/);
  assert.match(rail, /renderTaskOutputsRail\(detail\)/);
  assert.match(rail, /renderTaskPreviewSurface\("rail"\)/);
  assert.match(rail, /railBody = renderTaskGuideRail\(detail\)/);
  assert.ok(!rail.includes('"task",\n    ...modelTabs'));
  // Preview opened from Outputs no longer forces the expanded center surface.
  const openStart = source.indexOf("async function previewDesktopWorkspaceSite");
  const openEnd = source.indexOf("const PREVIEW_BLOCKING_OVERLAY_SELECTOR", openStart);
  const opener = source.slice(openStart, openEnd);
  assert.ok(!opener.includes("expanded = true"));
  assert.match(opener, /state\.browserPreview\.expanded = taskRailIsCollapsed\(\)/);
  // Selecting the Preview tab docks in the rail instead of forcing expansion.
  assert.ok(
    !source.includes('if (state.ui.taskRailTab === "preview" && activeTaskPreview()) state.browserPreview.expanded = true;'),
  );
  // Center decision mode tracks the guidance model phase vocabulary.
  assert.match(source, /taskExperience\.guidance\?\.phase === "decision"/);
  // Scroll pin threshold is shared between streaming and snapshot restore.
  assert.match(source, /chatPinnedToBottom: distanceFromChatBottom <= TASK_CONVERSATION_PIN_THRESHOLD_PX/);
  // Debug console truncation is signposted.
  assert.match(source, /仅显示最近 40 条/);
  // Partial task refreshes keep the top-level execution activity trigger.
  const refreshStart = source.indexOf("function renderTaskWorkspaceSurface");
  const refreshEnd = source.indexOf("function render()", refreshStart);
  const refresh = source.slice(refreshStart, refreshEnd);
  assert.match(refresh, /shell\.classList\.remove\("task-shell-home"\)/);
  assert.match(refresh, /renderTaskExecutionCenterTrigger\(state\.workspaceDetail\)/);
  assert.match(refresh, /actions\.innerHTML = `\$\{state\.ui\.taskConversationVisible[\s\S]+renderTaskExecutionCenterTrigger/u);
  // Cross-task navigation removes an open Agent drawer before asynchronous
  // loading can leave it intercepting the destination Task.
  const navigationStart = source.indexOf("async function openSessionFromCommand");
  const navigationEnd = source.indexOf("async function openWorkspaceFocusPanel", navigationStart);
  const navigation = source.slice(navigationStart, navigationEnd);
  assert.match(navigation, /closeAgentEventStream\(\)/);
  assert.match(navigation, /delegationDrawer\?\.remove\(\)/);
});

test("app.js source contract: Provider evidence and local Proposal provenance stay truthful", () => {
  const source = readAppSource();
  assert.equal((source.match(/response_model \|\| "unknown"/g) || []).length, 2);
  assert.ok(!source.includes('response_model || message.content?.model'));
  assert.ok(!source.includes('response_model || latestProviderMessage.content?.model'));
  assert.match(source, /source_kind === "template"/);
  assert.match(source, /proposal-source-notice/);
  assert.match(source, /does not prove that the selected Provider can execute the plan/);
});
