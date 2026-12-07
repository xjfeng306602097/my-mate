// DOM-level regression coverage for the Task workspace right rail tab
// contract (TW-01 D1/D4/D6): the Workflow / Outputs / Workspace / Preview tab strip,
// Outputs grouping, Workbench entry point, and rail Preview mount slot. Rendered with the real
// app.js functions through test/helpers/app-render-harness.mjs — no browser
// required.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import { isGeneratedFileChangeSet } from "../src/workboard-files-model.js";
import {
  agentStepInspectionPresentation,
  buildTaskWorkflowGraph,
  buildTaskRunbook,
  clampTaskRailWidth,
  effectiveAgentDelegationForInspection,
  groupAgentOutputs,
  hasTaskActivity,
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
import { genericStatusTone } from "../src/lifecycle-status-model.js";
import { createTaskWorkbenchModel } from "../src/task-workbench-model.js";
import { buildTaskTimeline, filterTaskTimeline, taskTimelineFilters } from "../src/task-timeline-model.js";
import { createTaskActivityView } from "../src/task-activity-view.js";
import {
  agentFieldLabel,
  buildSubAgentConversationPresentation,
  parseAgentStructuredResult,
  visibleAgentResultEntries,
} from "../src/agent-conversation-presenter.js";
import { agentActivityStopNote, recoveryGateGroups, renderRecoveryGateGroupMarkup, renderAutomaticRetryNote, renderRecoveryGateMarkup, renderTaskDagControl } from "../src/task-recovery-view.js";
import { taskNeedsUserAction } from "../src/task-panel-view.js";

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

test("legacy authorized default Agent exposes explicit sandbox authorization refresh", () => {
  const state = createStudioState();
  state.desktop = { available: true, workspace: { name: "Test project", rootPath: "C:/test" }, projects: [],
    projectDraft: { name: "", description: "", outputRelativePath: "outputs" }, loading: false };
  state.selectedSessionId = "legacy-session";
  state.workspaceDetail = { session: { session_id: "legacy-session", metadata: { agent_binding_snapshot: {
    agent_id: "default-agent", tool_policy: { allowed_tools: ["workspace_read_text"] },
  } } }, workspace_binding: { access: "sandbox-write" } };
  const harness = createAppRenderHarness({ functions: ["renderDesktopWorkspaceBrowser"], state });
  assert.match(harness.fns.renderDesktopWorkspaceBrowser(), /Refresh sandbox authorization/);
  state.workspaceDetail.session.metadata.agent_binding_snapshot.tool_policy.allowed_tools.push("workspace_apply_operations");
  assert.doesNotMatch(harness.fns.renderDesktopWorkspaceBrowser(), /authorize-desktop-workspace-write/);
  state.workspaceDetail.workspace_binding.access = "snapshot-read";
  assert.match(harness.fns.renderDesktopWorkspaceBrowser(), /Allow sandbox edits/);
});

const RAIL_UI = {
  taskRailCollapsed: false,
  taskRailVisibilityTouched: true,
  taskRailWidth: 420,
  taskRailTab: "task",
  taskRailUserSelected: false,
};

function createRailHarness(stateOverrides = {}) {
  const taskWorkbenchModel = createTaskWorkbenchModel();
  const taskActivityView = createTaskActivityView();
  const state = createStudioState({
    ui: { ...RAIL_UI, ...(stateOverrides.ui || {}) },
    browserPreview: { viewport: "desktop", debugOpen: false, ...(stateOverrides.browserPreview || {}) },
  });
  const harness = createAppRenderHarness({
    functions: ["renderTaskWorkspaceRail", "renderTaskExecutionCenterTrigger"],
    exclude: [
      "activeTaskPreview",
      "buildTaskExperience",
      "renderTaskNextStep",
      "renderTaskResults",
      "renderDagProposalSummary",
      "renderTaskTechnicalSection",
      "buildTaskResultItems",
      "getWorkspaceMissionSpec",
      "renderDesktopWorkspaceBrowser",
    ],
    globals: {
      renderRecoveryGateMarkup,
      renderTaskDagControl,
      recoveryGateGroups,
      renderRecoveryGateGroupMarkup,
      agentActivityStopNote,
      renderAutomaticRetryNote,
      taskNeedsUserAction,
      renderTaskNextStep: () => '<details data-task-panel-section="next">NEXT STEP</details>',
      deriveTaskGuidance,
      isGeneratedFileChangeSet,
      dagProposalReviewPresentation: () => ({ visible: false, blocked: false }),
      normalizeGuideSteps,
      buildTaskWorkflowGraph,
      hasTaskActivity,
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
      TASK_RAIL_TAB_LABELS: { task: "Overview", outputs: "Outputs", workspace: "Workspace", preview: "Preview" },
      TASK_WORKBENCH_WORKSPACE_LABELS: { explorer: "Explorer", changes: "Changes" },
      taskWorkbenchModel,
      buildTaskExecutionRouteModel,
      taskExecutionRouteLabel,
      buildTaskTimeline,
      filterTaskTimeline,
      taskTimelineFilters,
      isAgentDelegationRunning,
      genericStatusTone,
      agentFieldLabel,
      buildSubAgentConversationPresentation,
      visibleAgentResultEntries,
      parseAgentStructuredResult,
      taskActivityView,
      desktopHost: { preview: {} },
      activeTaskPreview: () => null,
      renderTaskResults: () => '<div data-test-final-outputs>FINAL OUTPUTS</div>',
      renderDagProposalSummary: () => '<div data-test-proposal-review><button data-action="confirm-dag-proposal">Approve &amp; start</button></div>',
      renderTaskTechnicalSection: () => "",
      buildTaskResultItems: () => ({ resultItems: [] }),
      getWorkspaceMissionSpec: () => null,
      renderDesktopWorkspaceBrowser: () => '<div data-test-workspace-explorer>EXPLORER</div>',
      buildTaskExperience: (detail) => ({
        guidance: deriveTaskGuidance(detail, { proposalStatus: state.planner.activeProposal?.status || "" }),
      }),
    },
    state,
  });
  return { state, taskWorkbenchModel, sandbox: harness.sandbox, ...harness.fns };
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

test("DAG tasks render Workflow, Outputs, and Workspace without an unavailable Preview tab", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /class="task-workspace-rail-tabs"/);
  assert.match(html, /--task-rail-tab-count:3/);
  const tabs = [...html.matchAll(/data-action="select-task-rail-tab" data-tab="(\w+)">(\w+)</g)].map(
    (match) => [match[1], match[2]],
  );
  assert.deepEqual(tabs, [["task", "Overview"], ["outputs", "Outputs"], ["workspace", "Workspace"]]);
  assert.match(html, /aria-label="Task activity"/);
  assert.match(html, /<strong>Task activity<\/strong>/);
  assert.match(html, /data-task-activity-layout="compact"/);
  assert.doesNotMatch(html, /Assigned tasks, workflow, and outputs/);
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

test("a plain Provider follow-up cannot mount Task activity even when a previous task left the rail open", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: false, taskRailVisibilityTouched: true },
  });
  assert.equal(renderTaskWorkspaceRail({
    session: { session_id: "weather-follow-up", status: "completed" },
    messages: [{ role: "orchestrator", content: { text: "请告诉我您的城市。" } }],
  }), "");
});

test("a pending approval keeps Task activity visible without other execution records", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: false, taskRailVisibilityTouched: true },
  });
  const html = renderTaskWorkspaceRail({
    session: { session_id: "approval-only", status: "waiting_human" },
    pending_approvals: [{ approval_id: "approval-1", status: "pending", summary: "Approve access" }],
  });
  assert.match(html, /Task activity/);
});

test("Reviewer rejection shows in the opened Guide rail without duplicating main recovery", () => {
  // The panel no longer opens by itself; the progress float carries the decision.
  const untouched = createRailHarness({ ui: { taskRailCollapsed: false, taskRailVisibilityTouched: false } });
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailCollapsed: false, taskRailVisibilityTouched: true },
  });
  const rejected = () => railDetail({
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
  });
  assert.equal(untouched.renderTaskWorkspaceRail(rejected()), "");
  const html = renderTaskWorkspaceRail(rejected());
  assert.doesNotMatch(html, /data-action="retry-task-agent-dag"/);
  assert.match(html, /Needs your decision/);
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

test("Task activity starts compact while work is running and reveals the DAG on demand", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /aria-selected="true"[^>]*tabindex="0"[^>]*data-action="select-task-rail-tab" data-tab="task"/);
  assert.match(html, /<section class="task-guide-rail task-workflow-rail"/);
  assert.match(html, /<h3>Progress<\/h3>/);
  assert.match(html, /<details class="task-workflow-details" data-task-guide-group="[^"]*" >/);
  assert.match(html, /<summary>All steps/);
  assert.match(html, /class="task-workflow-map"/);
  assert.match(html, /<h3>Activity log<\/h3>/);
  assert.ok(!html.includes("task-context-panel"));
  assert.ok(!html.includes("task-output-rail"));
  assert.ok(!html.includes("task-preview-surface"));
});

test("compact activity surfaces running work and one accessible progress count before disclosure", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /role="progressbar" aria-label="Workflow steps completed" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1"/);
  assert.match(html, /aria-label="Currently running steps"[\s\S]*Draft brief/);
  assert.equal((html.match(/1 of 2 steps done/g) || []).length, 1);
  assert.ok(html.indexOf('aria-label="Currently running steps"') < html.indexOf('class="task-workflow-details"'));
  assert.doesNotMatch(html, /Agent work, decisions, and outputs\. Open/);
});

test("Task activity offers a reading view without losing accessible section navigation", () => {
  const { state, renderTaskWorkspaceRail } = createRailHarness();
  const normal = renderTaskWorkspaceRail(railDetail());
  assert.match(normal, /data-task-activity-expanded="false"/);
  assert.match(normal, /data-action="expand-task-activity"[^>]*aria-pressed="false"/);
  assert.match(normal, /id="task-activity-tab-task"[^>]*aria-controls="task-activity-content" tabindex="0"/);
  assert.match(normal, /id="task-activity-content" role="tabpanel" aria-labelledby="task-activity-tab-task"/);
  state.ui.taskRailExpanded = true;
  const expanded = renderTaskWorkspaceRail(railDetail());
  assert.match(expanded, /data-task-activity-expanded="true"/);
  assert.match(expanded, /aria-label="Restore Task activity size"[^>]*aria-pressed="true"/);
  assert.match(expanded, /aria-label="Minimize Task activity"/);
  assert.match(expanded, /task keeps running/);
});

test("reviewing a plan opens its details in the reading view", () => {
  const state = createStudioState({ ui: { taskRailCollapsed: true, taskRailExpanded: false } });
  const { fns } = createAppRenderHarness({ functions: ["openTaskPlanRail"], state });
  fns.openTaskPlanRail();
  assert.equal(state.ui.taskRailTab, "task");
  assert.equal(state.ui.taskRailCollapsed, false);
  assert.equal(state.ui.taskRailExpanded, true);
  assert.equal(state.ui.taskPlanExpanded, true);
});

test("floating activity stays above the composer and follows the visible viewport", () => {
  const properties = {};
  const composer = { getBoundingClientRect: () => ({ top: 740 }) };
  const grid = { querySelector: () => composer, getBoundingClientRect: () => ({ top: 180, right: 1440, bottom: 900, width: 1200 }) };
  const rail = { closest: () => grid, style: { setProperty: (name, value) => { properties[name] = value; } } };
  const window = { innerWidth: 1440, innerHeight: 900, visualViewport: { offsetTop: 0, height: 900 } };
  const { fns } = createAppRenderHarness({ functions: ["syncTaskActivityLayout"], globals: { document: { querySelector: () => rail }, window } });
  fns.syncTaskActivityLayout();
  assert.equal(properties["--task-activity-top"], "192px");
  assert.equal(properties["--task-activity-available-height"], "536px");
  assert.equal(properties["--task-activity-max-width"], "1168px");
  window.visualViewport.height = 600;
  fns.syncTaskActivityLayout();
  assert.equal(properties["--task-activity-available-height"], "388px");
  composer.getBoundingClientRect = () => ({ top: 480 });
  fns.syncTaskActivityLayout();
  assert.equal(properties["--task-activity-available-height"], "276px");
});

test("minimizing activity only changes its visibility and preserves composer focus and selection", () => {
  let focused = "";
  let selected = null;
  const input = { matches: () => true, closest: () => null, selectionStart: 3, selectionEnd: 7, focus: () => { focused = "composer"; }, setSelectionRange: (...range) => { selected = range; } };
  const document = { activeElement: input, querySelector: () => input };
  const state = createStudioState({ ui: { taskRailCollapsed: false }, workspaceDetail: { session: { status: "running" } } });
  const { fns } = createAppRenderHarness({ functions: ["minimizeTaskActivityRail"], exclude: ["renderTaskWorkspaceSurface"], state, globals: { document, renderTaskWorkspaceSurface: () => {} } });
  fns.minimizeTaskActivityRail();
  assert.equal(state.ui.taskRailCollapsed, true);
  assert.equal(state.workspaceDetail.session.status, "running");
  assert.equal(focused, "composer");
  assert.deepEqual(selected, [3, 7]);
  document.activeElement = { closest: () => ({}) };
  document.querySelector = () => ({ focus: () => { focused = "trigger"; } });
  fns.minimizeTaskActivityRail();
  assert.equal(focused, "trigger");
});

test("no activity layout layer reserves conversation padding", () => {
  for (const file of ["styles.css", "styles/desktop-theme.css", "styles/task-activity.css"]) {
    const styles = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(styles, /\.task-workspace-grid:not\(\.task-rail-collapsed\)\s*>\s*\.desktop-center\s*\{[^}]*padding-right:/);
  }
});

test("pending plan details never display a previous workflow's completed progress", () => {
  const { state, renderTaskWorkspaceRail } = createRailHarness();
  state.planner.activeProposal = { proposal_id: "new-plan", status: "review_ready" };
  const html = renderTaskWorkspaceRail(railDetail());
  assert.match(html, /<summary>Plan details/);
  assert.doesNotMatch(html, /role="progressbar"|Currently running steps|of 0 steps done|1 of 2 steps done/);
  assert.match(html, /data-action="confirm-dag-proposal"/);
  assert.doesNotMatch(html, /class="task-workflow-details"[^>]*\bopen/);
  state.ui.taskPlanExpanded = true;
  assert.match(renderTaskWorkspaceRail(railDetail()), /class="task-workflow-details"[^>]*\bopen/);
});

test("Task Activity disclosures retain an explicit foreground hit-test layer", () => {
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.task-workspace-rail-body\s*\{[\s\S]*?position:\s*relative;[\s\S]*?z-index:\s*1;/);
  assert.match(styles, /\.task-workspace-rail-stack\s*\{[\s\S]*?pointer-events:\s*auto;/);
  assert.match(styles, /\.task-workflow-details > summary,[\s\S]*?\.task-activity-panel > summary\s*\{[\s\S]*?z-index:\s*2;[\s\S]*?pointer-events:\s*auto;/);
  assert.match(styles, /\.task-activity-item\s*\{[\s\S]*?z-index:\s*2;[\s\S]*?pointer-events:\s*auto;/);
});

test("conversation workspace reserves a usable chat track and scrolls its center surface", () => {
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.task-workspace-grid > \.desktop-center\s*\{[\s\S]*?overflow-y:\s*auto;/u);
  assert.match(styles, /\.conversation-first-workbench\s*\{[\s\S]*?grid-template-rows:\s*auto auto minmax\(450px, 1fr\);[\s\S]*?height:\s*auto;[\s\S]*?overflow:\s*visible;/u);
  assert.match(styles, /\.task-center-conversation\s*\{[\s\S]*?grid-row:\s*3;[\s\S]*?min-height:\s*450px;/u);
  assert.match(styles, /\.orchestrator-chat-panel\.task-conversation-panel\s*\{[\s\S]*?grid-template-rows:\s*minmax\(200px, 1fr\) auto;/u);
});

test("a Human Gate opens Workflow details so its decision controls remain visible", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail({
    agent_dag: {
      dag_id: "dag-gate",
      status: "waiting_human",
      nodes: [{ node_id: "approval", name: "Human Gate", kind: "human_gate", status: "waiting_human" }],
    },
    agent_delegations: [],
    agent_dag_gates: [{
      gate_id: "gate-approval",
      dag_id: "dag-gate",
      node_id: "approval",
      status: "pending",
      gate_type: "approval",
      prompt: "Approve the release?",
    }],
  }));
  assert.match(html, /<details class="task-workflow-details" data-task-guide-group="[^"]*" open>/);
  assert.match(html, /Approve the release\?/);
  assert.match(html, /data-action="resolve-task-agent-dag-gate"/);
});

test("execution center prioritizes a pending receipt gate over failed sibling status", () => {
  const { renderTaskExecutionCenterTrigger } = createRailHarness();
  const html = renderTaskExecutionCenterTrigger(railDetail({
    session: { status: "waiting_human" },
    task_checkpoint: { status: "failed" },
    agent_dag: {
      dag_id: "dag-receipt",
      status: "waiting_human",
      nodes: [
        { node_id: "failed", name: "Prior attempt", status: "failed", depends_on: [] },
        { node_id: "receipt", name: "Recovery", status: "waiting_human", depends_on: ["failed"] },
      ],
    },
    agent_delegations: [
      { node_id: "failed", status: "failed" },
      { node_id: "receipt", status: "waiting_human" },
    ],
    agent_dag_gates: [{ dag_id: "dag-receipt", status: "pending", category: "dispatch_receipt" }],
  }));
  assert.match(html, /task-execution-center-trigger warn/);
  assert.match(html, />Steps<\/span><b>0\/2<\/b>/);
  assert.doesNotMatch(html, />Failed/);
});

test("Workflow rail exposes verification when the completed current DAG has unverified results", () => {
  const { renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailTab: "task", taskRailUserSelected: true },
  });
  const html = renderTaskWorkspaceRail(railDetail({
    session: { status: "completed" },
    task_checkpoint: { status: "failed" },
    mission_spec_contract: { executionContract: { status: "awaiting_acceptance" } },
    agent_dag: {
      dag_id: "dag-current",
      status: "completed",
      nodes: [{ node_id: "worker", name: "Worker", status: "completed" }],
    },
    agent_delegations: [{
      dag_id: "dag-current",
      node_id: "worker",
      status: "completed",
      agent_name: "Worker",
      acceptance_result: { status: "pending" },
    }],
  }));
  assert.match(html, /Needs your decision/);
  assert.match(html, /1 of 1 steps done/);
  assert.doesNotMatch(html, /Review failure/);
});

test("receipt review opens the current Workflow rail", () => {
  let rendered = false;
  let timelineLoaded = false;
  let focused = false;
  const state = createStudioState({
    selectedSessionId: "session-receipt",
    workspaceDetail: { session: { session_id: "session-receipt" } },
    ui: { ...RAIL_UI, taskRailCollapsed: true, taskRailVisibilityTouched: false },
  });
  const { fns } = createAppRenderHarness({
    functions: ["openTaskActivityRail"],
    exclude: ["renderTaskWorkspaceSurface"],
    globals: {
      taskWorkbenchModel: {
        setActiveSession: () => {},
        selectView: () => {},
        openView: () => Promise.resolve(),
      },
      renderTaskWorkspaceSurface: () => { rendered = true; },
      taskActivityController: { loadTimelineDetails: () => { timelineLoaded = true; } },
      document: { querySelector: () => ({ focus: () => { focused = true; } }) },
    },
    state,
  });
  fns.openTaskActivityRail();
  assert.equal(state.ui.taskRailTab, "task");
  assert.equal(state.ui.taskRailCollapsed, false);
  assert.equal(state.ui.taskRailVisibilityTouched, true);
  assert.equal(rendered, true);
  assert.equal(timelineLoaded, true);
  assert.equal(focused, true);
});

test("task refresh preserves activity scroll without applying it to another session", () => {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: { session: { session_id: "scroll-session" } } });
  let activity = { scrollTop: 480 };
  const frames = [];
  const { fns } = createAppRenderHarness({
    functions: ["captureTaskWorkspaceScroll", "restoreTaskWorkspaceScroll"],
    state,
    globals: {
      TASK_CONVERSATION_PIN_THRESHOLD_PX: 80,
      document: { querySelector: (selector) => selector === ".task-workspace-rail-body" ? activity : null },
      window: { scrollX: 0, scrollY: 0, matchMedia: () => ({ matches: false }), requestAnimationFrame: (fn) => frames.push(fn) },
    },
  });
  const snapshot = fns.captureTaskWorkspaceScroll();
  activity = { scrollTop: 0 };
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(activity.scrollTop, 480);
  state.workspaceDetail.session.session_id = "another-session";
  activity.scrollTop = 12;
  frames.forEach((fn) => fn());
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(activity.scrollTop, 12);
});

test("task refresh restores activity tab focus only in the same session without stealing focus", () => {
  const state = createStudioState({ activeNav: "orchestrator", workspaceDetail: { session: { session_id: "focus-session" } } });
  let focuses = 0;
  const tab = { id: "task-activity-tab-outputs", closest: () => ({}), checkVisibility: () => true, focus: () => { focuses += 1; } };
  const document = { activeElement: tab, body: {}, querySelector: () => null, getElementById: () => tab };
  const { fns } = createAppRenderHarness({
    functions: ["captureTaskWorkspaceScroll", "restoreTaskWorkspaceScroll"], state,
    globals: { document, TASK_CONVERSATION_PIN_THRESHOLD_PX: 80, window: { requestAnimationFrame: () => {}, matchMedia: () => ({ matches: false }) } },
  });
  const snapshot = fns.captureTaskWorkspaceScroll();
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(focuses, 0);
  document.activeElement = document.body;
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(focuses, 1);
  state.workspaceDetail.session.session_id = "another-session";
  fns.restoreTaskWorkspaceScroll(snapshot);
  assert.equal(focuses, 1);
});

test("Workflow disclosure retains the user's selection across refreshed task renders", () => {
  const { state, renderTaskWorkspaceRail } = createRailHarness({ ui: { taskRailTab: "task", taskRailUserSelected: true } });
  const detail = railDetail({ session: { session_id: "disclosure-session" } });
  state.ui.taskGuideGroupsExpanded["workflow:disclosure-session"] = true;
  for (let refresh = 0; refresh < 2; refresh += 1) {
    assert.match(renderTaskWorkspaceRail(detail), /class="task-workflow-details" data-task-guide-group="workflow:disclosure-session" open/);
  }
  state.ui.taskGuideGroupsExpanded["workflow:disclosure-session"] = false;
  assert.doesNotMatch(renderTaskWorkspaceRail(detail), /class="task-workflow-details"[^>]*\bopen/);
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
  assert.match(html, /0 of 2 steps done/);
  assert.match(html, />Failed <b>1<\/b>/);
  assert.match(html, />Skipped <b>1<\/b>/);
  assert.ok(!html.includes("2 of 2 steps done"));
});

test("a pending workspace change set defaults to the Outputs tab", () => {
  const { renderTaskWorkspaceRail } = createRailHarness();
  const html = renderTaskWorkspaceRail(railDetail({
    session: { session_id: "task-1", status: "completed" },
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
  assert.match(html, /aria-selected="true"[^>]*tabindex="0"[^>]*data-action="select-task-rail-tab" data-tab="outputs"/);
  assert.match(html, /<section class="task-output-rail"/);
  assert.match(html, /Changes ready to apply/);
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

test("Guide shows readiness while the main guidance owns Start workflow", () => {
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
  assert.equal((html.match(/data-action="launch-proposal-run"/g) || []).length, 0);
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
  assert.match(html, /class="browser-toolbar"/);
  assert.match(html, /data-task-preview-slot/);
  assert.match(html, /data-action="browser-menu-toggle"/);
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
  assert.match(html, /aria-selected="true"[^>]*tabindex="0"[^>]*data-action="select-task-rail-tab" data-tab="outputs"/);
});

test("Workspace tab keeps Explorer and Changes without a duplicate Processes view", () => {
  const { taskWorkbenchModel, renderTaskWorkspaceRail } = createRailHarness({
    ui: { taskRailTab: "workspace", taskRailUserSelected: true },
  });
  const detail = railDetail({ session: { session_id: "workbench-session" } });
  taskWorkbenchModel.setActiveSession("workbench-session");
  taskWorkbenchModel.selectWorkspaceView("workbench-session", "processes");
  const html = renderTaskWorkspaceRail(detail);
  assert.match(html, /data-workspace-view="explorer">Explorer/);
  assert.match(html, /data-workspace-view="changes">Changes/);
  assert.ok(!html.includes('data-workspace-view="processes"'));
  assert.ok(!html.includes("DAG and Agent processes"));
  assert.match(html, /data-test-workspace-explorer/);
});

test("app.js source contract: rail tabs, Preview docking, and pin threshold stay wired", () => {
  const source = readAppSource();
  const browserSource = readFileSync(new URL("../src/browser-workspace.js", import.meta.url), "utf8");
  assert.match(source, /createBrowserWorkspace\(/);
  // renderTaskWorkspaceRail wires only the task surfaces that actually exist.
  const railStart = source.indexOf("const TASK_RAIL_TAB_LABELS");
  const railEnd = source.indexOf("function taskRailIsCollapsed", railStart);
  const rail = source.slice(railStart, railEnd) + "\n" + browserSource;
  assert.match(rail, /taskWorkspaceRailTabs\(detail\)/);
  assert.match(rail, /taskWorkspaceDefaultRailTab\(detail\)/);
  assert.match(rail, /taskWorkbenchModel\.setActiveSession/);
  assert.match(rail, /taskWorkbenchModel\.selectView/);
  assert.match(rail, /renderTaskWorkbenchWorkspace\(detail\)/);
  assert.match(rail, /class="task-workspace-rail-tabs"/);
  assert.match(rail, /data-action="select-task-rail-tab"/);
  assert.match(rail, /renderTaskOutputsRail\(detail\)/);
  assert.match(rail, /renderTaskPreviewSurface\("rail"\)/);
  assert.match(rail, /renderTaskNextStep\(detail\)\}\$\{renderTaskGuideRail\(detail\).*taskActivityView\.renderTaskActivityTimeline\(detail, state\.ui\)/);
  assert.ok(!rail.includes('"task",\n    ...modelTabs'));
  // Preview opened from Outputs opens the independent browser panel.
  const openStart = browserSource.indexOf("async function previewDesktopWorkspaceSite");
  const openEnd = browserSource.indexOf("function ", openStart + "async function previewDesktopWorkspaceSite".length);
  const opener = browserSource.slice(openStart, openEnd);
  assert.match(opener, /state\.browserPreview\.expanded = true/);
  // Selecting the Preview tab docks in the rail instead of forcing expansion.
  assert.ok(
    !source.includes('if (state.ui.taskRailTab === "preview" && activeTaskPreview()) state.browserPreview.expanded = true;'),
  );
  // The conversation owns the center; Next step lives in the Task panel and a
  // one-line action bar stands in while the panel is out of view.
  assert.match(source, /data-task-center-mode="\$\{previewExpanded \? "preview" : "conversation"\}"/);
  assert.match(source, /railBody = `\$\{renderTaskNextStep\(detail\)\}\$\{renderTaskGuideRail\(detail\)\}/);
  assert.match(source, /\$\{renderProgressFloat\(\)\}/);
  // Scroll pin threshold is shared between streaming and snapshot restore.
  assert.match(source, /chatPinnedToBottom: distanceFromChatBottom <= TASK_CONVERSATION_PIN_THRESHOLD_PX/);
  // Debug console truncation is signposted.
  assert.match(browserSource, /仅显示最近 40 条/);
  // Partial task refreshes keep the top-level execution activity trigger.
  const refreshStart = source.indexOf("function renderTaskWorkspaceSurface");
  const refreshEnd = source.indexOf("function render()", refreshStart);
  const refresh = source.slice(refreshStart, refreshEnd);
  assert.match(refresh, /shell\.classList\.remove\("task-shell-home"\)/);
  assert.match(refresh, /renderDesktopWorkspaceTreeSurface\(\)/);
  assert.match(refresh, /renderTaskExecutionCenterTrigger\(state\.workspaceDetail\)/);
  assert.match(refresh, /actions\.innerHTML = `\$\{state\.ui\.taskConversationVisible[\s\S]+renderTaskExecutionCenterTrigger/u);
  // Cross-task navigation removes an open Agent drawer before asynchronous
  // loading can leave it intercepting the destination Task.
  const navigationStart = source.indexOf("async function openSessionFromCommand");
  const navigationEnd = source.indexOf("async function openWorkspaceFocusPanel", navigationStart);
  const navigation = source.slice(navigationStart, navigationEnd);
  assert.match(navigation, /agentInspectionController\.closeStream\(\)/);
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
