import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { genericStatusTone } from "../src/lifecycle-status-model.js";
import { hasPendingDispatchReceiptGate } from "../src/task-guidance-model.js";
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

test("inventory labels expose a running spinner state for the active conversation", () => {
  const { fns } = createHarness();
  const labels = fns.getTaskInventoryLabels({
    session_id: "session-running",
    title: "Running task",
    status: "draft",
  });
  assert.equal(labels.running, true);
  assert.equal(labels.tone, "info");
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
