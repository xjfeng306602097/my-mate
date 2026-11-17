import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { genericStatusTone } from "../src/lifecycle-status-model.js";
import { deriveTaskGuidance, hasPendingDispatchReceiptGate } from "../src/task-guidance-model.js";
import { createTaskUserStatusCache, userTaskStatus } from "../src/task-status-vocabulary.js";

function createHarness(stateOverrides = {}) {
  const state = createStudioState({
    selectedSessionId: "session-running",
    conversationStream: {
      sessionId: "session-running",
      completed: false,
    },
    ...stateOverrides,
  });
  return createAppRenderHarness({
    functions: ["hasCurrentDagAcceptancePending", "getTaskInventoryLabels", "getSessionInventoryLabels"],
    globals: {
      genericStatusTone,
      hasPendingDispatchReceiptGate,
      userTaskStatus,
      taskUserStatusCache: createTaskUserStatusCache(),
      readMissionSnapshot: (value) => value?.mission_snapshot || null,
      readMissionView: (value) => value?.mission_view || null,
      readMissionSpec: (value) => value?.mission_spec || null,
      readMissionSpecContract: (value) => value?.mission_spec_contract || null,
    },
    state,
  });
}

for (const available of [false, true]) test(`partial task refresh updates the sidebar and preserves its scroll (Desktop: ${available})`, () => {
  const state = createStudioState({ activeNav: "orchestrator", desktop: { available } });
  const list = { scrollTop: 73 };
  const selectors = [];
  const sidebar = { innerHTML: "In progress", outerHTML: "In progress", querySelector: selector => {
    selectors.push(selector);
    return list;
  } };
  const renderSidebar = () => {
    list.scrollTop = 0;
    return '<div class="orchestrator-sidebar">Completed</div>';
  };
  const { fns } = createAppRenderHarness({ functions: ["renderDesktopWorkspaceTreeSurface"], exclude: ["renderDesktopWorkspaceTree", "renderOrchestratorSidebarContent"], state, globals: {
    document: { querySelector: selector => selector === ".orchestrator-sidebar" ? sidebar : null },
    renderDesktopWorkspaceTree: renderSidebar,
    renderOrchestratorSidebarContent: renderSidebar,
  } });
  assert.equal(fns.renderDesktopWorkspaceTreeSurface(), true);
  assert.match(available ? sidebar.innerHTML : sidebar.outerHTML, /Completed/u);
  assert.deepEqual(selectors, [available ? ".workspace-tree-list" : ".template-list", available ? ".workspace-tree-list" : ".template-list"]);
  assert.equal(list.scrollTop, 73);
});

test("both inventories label an active draft conversation In progress", () => {
  const { fns } = createHarness();
  const item = {
    session_id: "session-running",
    title: "Running task",
    status: "draft",
  };
  for (const labels of [fns.getTaskInventoryLabels(item), fns.getSessionInventoryLabels(item)]) {
    assert.equal(labels.subtitle, "In progress");
    assert.equal(labels.running, true);
    assert.equal(labels.tone, "info");
  }
  item.agent_dag_acceptance_pending = true;
  assert.equal(fns.getSessionInventoryLabels(item).subtitle, "Needs your decision");
});

test("compact paused DAG stays Paused in both inventories without a detail cache after refresh", () => {
  const { fns } = createHarness({ selectedSessionId: "other-session", workspaceDetail: null, conversationStream: null });
  const item = { session_id: "paused-dag-session", status: "running",
    metadata: { latest_orchestrator_intent: "agent_dag_paused" } };
  assert.equal(fns.getTaskInventoryLabels(item).subtitle, "Paused");
  assert.equal(fns.getSessionInventoryLabels(item).subtitle, "Paused");
});

test("projected DAG state supersedes stale intent in both unopened inventories", () => {
  const { fns } = createHarness({ selectedSessionId: "other", workspaceDetail: null, conversationStream: null });
  const item = { session_id: "projected-pause", status: "waiting_human", metadata: { latest_agent_dag_status: "paused" } };
  for (const labels of [fns.getTaskInventoryLabels(item), fns.getSessionInventoryLabels(item)]) {
    assert.equal(labels.subtitle, "Paused");
    assert.equal(labels.running, false);
  }
  item.status = "running";
  item.metadata = { latest_agent_dag_status: "running", latest_orchestrator_intent: "agent_dag_paused" };
  assert.equal(fns.getSessionInventoryLabels(item).subtitle, "In progress");
});

test("P2 paused detail overrides compact proposal-review status without a warmed cache", () => {
  const workspaceDetail = {
    session: { session_id: "session-running", status: "waiting_human" },
    agent_dag: { dag_id: "paused-approved", status: "paused" },
  };
  const { fns, state } = createHarness({ workspaceDetail, conversationStream: null });
  const compact = { session_id: "session-running", status: "waiting_human", updated_at: "2026-10-05T12:00:00Z",
    metadata: { latest_orchestrator_intent: "dag_proposal_review_ready" } };
  for (const labels of [fns.getTaskInventoryLabels(compact), fns.getSessionInventoryLabels(compact)]) {
    assert.equal(labels.subtitle, "Paused");
    assert.equal(labels.tone, "warn");
    assert.equal(labels.running, false);
  }
  state.conversationStream = { sessionId: compact.session_id, completed: false };
  assert.equal(fns.getTaskInventoryLabels(compact).running, false);
  assert.equal(fns.getSessionInventoryLabels({ ...compact, session_id: "unrelated" }).subtitle, "Needs your decision");
  workspaceDetail.agent_dag.status = "running";
  assert.equal(fns.getSessionInventoryLabels(compact).subtitle, "In progress");
});

test("pause intent and resumed execution supersede cached completion even with unchanged timestamps", () => {
  const cache = createTaskUserStatusCache();
  const session = { session_id: "cached-task", status: "completed", updated_at: "2026-10-05T01:00:00Z" };
  cache.remember({ session }, { statusKey: "completed" });
  for (const updated_at of [undefined, session.updated_at, "2026-10-05T00:00:00Z", "2026-10-05T02:00:00Z"]) {
    const item = { ...session, updated_at, status: "running", metadata: { latest_orchestrator_intent: "agent_dag_paused" } };
    assert.equal(cache.keyFor(item, "running", {}), "paused");
    assert.equal(cache.keyFor({ ...item, metadata: {} }, "running", {}), "in_progress");
  }
  const paused = { session: { ...session, status: "waiting_human" }, agent_dag: { dag_id: "paused", status: "paused" } };
  cache.remember(paused, deriveTaskGuidance(paused));
  assert.equal(cache.keyFor({ ...session, agent_dag: { status: "running" } }, "running", {}), "in_progress");
  assert.equal(cache.keyFor({ ...session, agent_dag: { status: "completed" } }, "completed", {}), "completed");
});

test("raw active status cannot inherit a cached completed conversation or waiting reply", () => {
  for (const statusKey of ["completed", "waiting_reply"]) {
    const cache = createTaskUserStatusCache();
    const session = { session_id: statusKey, updated_at: "2026-10-05T01:00:00Z" };
    cache.remember({ session }, { statusKey });
    assert.equal(cache.keyFor({ ...session, status: "running" }, "running", {}), "in_progress");
    assert.equal(cache.keyFor({ ...session, status: "completed" }, "completed", {}), statusKey);
  }
});

test("new turns over a completed DAG keep both inventories consistent through running, pause, reload and completion", () => {
  const session = { session_id: "session-running", status: "completed", agent_dag_acceptance_pending: true };
  const workspaceDetail = {
    session,
    agent_dag: { dag_id: "old", status: "completed", source_message_id: "old-user", updated_at: "2026-10-09T01:00:00Z" },
    task_checkpoint: { status: "running", source_user_message_id: "new-user", created_at: "2026-10-09T02:00:00Z" },
    mission_spec_contract: { executionContract: { status: "awaiting_acceptance" } },
  };
  const { fns, state } = createHarness({ workspaceDetail });
  for (const labels of [fns.getTaskInventoryLabels(session), fns.getSessionInventoryLabels(session)]) {
    assert.equal(labels.subtitle, "In progress");
    assert.equal(labels.running, true);
  }
  state.conversationStream = null;
  for (const labels of [fns.getTaskInventoryLabels(session), fns.getSessionInventoryLabels(session)]) {
    assert.equal(labels.subtitle, "In progress");
    assert.equal(labels.running, true);
  }
  session.status = "running";
  for (const labels of [fns.getTaskInventoryLabels(session), fns.getSessionInventoryLabels(session)]) {
    assert.equal(labels.subtitle, "In progress");
    assert.equal(labels.running, true);
  }
  session.status = "completed";
  workspaceDetail.task_checkpoint.status = "resumable";
  for (const labels of [fns.getTaskInventoryLabels(session), fns.getSessionInventoryLabels(session)]) {
    assert.equal(labels.subtitle, "Paused");
    assert.equal(labels.running, false);
  }
  const reloaded = createHarness({ workspaceDetail: structuredClone(workspaceDetail), conversationStream: null });
  assert.equal(reloaded.fns.getTaskInventoryLabels(session).subtitle, "Paused");
  workspaceDetail.task_checkpoint.status = "completed";
  for (const labels of [fns.getTaskInventoryLabels(session), fns.getSessionInventoryLabels(session)]) {
    assert.equal(labels.subtitle, "Completed");
    assert.equal(labels.running, false);
  }
  state.conversationStream = { sessionId: "other-session", completed: false };
  assert.equal(fns.getSessionInventoryLabels(session).subtitle, "Completed");
  assert.equal(fns.getSessionInventoryLabels(session).running, false);
  session.status = "running";
  assert.equal(fns.getSessionInventoryLabels(session).subtitle, "In progress");
});

test("inventory labels stop the spinner and preserve terminal colors after completion", () => {
  const { fns } = createHarness({
    conversationStream: { sessionId: "session-running", completed: true },
  });
  const labels = fns.getTaskInventoryLabels({
    session_id: "session-running",
    title: "Finished task",
    status: "completed",
  });
  assert.equal(labels.running, false);
  assert.equal(labels.tone, "success");
});

test("session inventory labels use running status even without an active detail view", () => {
  const { fns } = createHarness({
    selectedSessionId: "other-session",
    conversationStream: null,
  });
  const labels = fns.getSessionInventoryLabels({
    session_id: "session-running",
    title: "Background session",
    status: "running",
  });
  assert.equal(labels.running, true);
  assert.equal(labels.tone, "info");
});

test("selected receipt-gated tasks present Needs your decision over historical failure", () => {
  const workspaceDetail = {
    session: { session_id: "session-running", status: "waiting_human" },
    agent_dag: { dag_id: "dag-receipt", status: "waiting_human" },
    agent_dag_gates: [{ dag_id: "dag-receipt", status: "pending", category: "dispatch_receipt" }],
  };
  const { fns } = createHarness({
    workspaceDetail,
    conversationStream: { sessionId: "session-running", completed: true },
  });
  const task = fns.getTaskInventoryLabels({
    session_id: "session-running",
    title: "Recovery task",
    status: "failed",
  });
  const session = fns.getSessionInventoryLabels({
    session_id: "session-running",
    title: "Recovery session",
    status: "failed",
  });
  assert.equal(task.subtitle, "Needs your decision");
  assert.equal(task.tone, "warn");
  assert.equal(session.subtitle, "Needs your decision");
  assert.equal(session.tone, "warn");
});

test("unselected task list shows Needs your decision for the current completed DAG awaiting verification", () => {
  const { fns } = createHarness({
    selectedSessionId: "other-session",
    workspaceDetail: null,
    conversationStream: null,
  });
  const task = fns.getTaskInventoryLabels({
    session_id: "session-running",
    title: "Acceptance task",
    status: "failed",
    agent_dag_acceptance_pending: true,
    mission_snapshot: { missionStatusLabel: "failed", missionStatusTone: "danger" },
  });
  assert.equal(task.subtitle, "Needs your decision");
  assert.equal(task.tone, "warn");
  assert.equal(task.running, false);
});

test("session inventory labels show Needs your decision from the compact acceptance fact", () => {
  const { fns } = createHarness({ selectedSessionId: "other-session", conversationStream: null });
  const session = fns.getSessionInventoryLabels({
    session_id: "session-running",
    title: "Acceptance session",
    status: "waiting_human",
    agent_dag_acceptance_pending: true,
  });
  assert.equal(session.subtitle, "Needs your decision");
  assert.equal(session.tone, "warn");
});

test("task list does not mask a newer failure as a pending decision", () => {
  const { fns } = createHarness({
    selectedSessionId: "other-session",
    workspaceDetail: null,
    conversationStream: null,
  });
  const task = fns.getTaskInventoryLabels({
    session_id: "session-running",
    title: "Failed task",
    status: "failed",
    agent_dag_acceptance_pending: false,
    mission_spec_contract: {
      status: "failed",
      executionContract: { status: "awaiting_acceptance" },
    },
    mission_snapshot: { missionStatusLabel: "failed", missionStatusTone: "danger" },
  });
  assert.equal(task.subtitle, "Failed");
  assert.equal(task.tone, "danger");
});

test("the selected task title keeps the same running indicator during local redraws", () => {
  const source = readAppSource();
  assert.match(source, /data-task-title-status/);
  assert.match(source, /function renderTaskWorkspaceHeader\(/);
  assert.match(source, /renderTaskWorkspaceHeader\(state\.workspaceDetail\)/);
  assert.match(source, /status\.running \? "is-running" : ""/);
});

test("running inventory dots use a visible rotation ring with reduced-motion fallback", () => {
  const styles = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.status-dot\.is-running[\s\S]*animation: status-dot-spin/);
  assert.match(styles, /@keyframes status-dot-spin/);
  assert.match(styles, /prefers-reduced-motion: reduce[\s\S]*\.status-dot\.is-running/);
});

test("a Task that asked the user a question shows Waiting for your reply in the list (docs/146 U-01)", () => {
  const { fns } = createHarness({ selectedSessionId: "other-session", workspaceDetail: null, conversationStream: null });
  const task = fns.getTaskInventoryLabels({
    session_id: "session-question",
    title: "Clarifying task",
    status: "completed",
    metadata: { awaiting_user_reply: true },
  });
  assert.equal(task.subtitle, "Waiting for your reply");
  assert.equal(task.tone, "warn");
});
