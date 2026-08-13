import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";

function detail(overrides = {}) {
  return {
    session: { session_id: "session-1", status: "waiting_human", metadata: {} },
    pending_approvals: [],
    pending_human_inputs: [],
    ...overrides,
  };
}

function experienceFor(taskDetail) {
  return {
    guidance: deriveTaskGuidance(taskDetail),
    autonomyMode: "assisted",
    autopilot: null,
    workspaceBinding: null,
  };
}

function actionCount(html, action) {
  return html.split(`data-action="${action}"`).length - 1;
}

function createNextActionHarness(stateOverrides = {}) {
  const state = createStudioState(stateOverrides);
  const harness = createAppRenderHarness({
    functions: ["renderTaskGuidance", "renderGeneratedDecisionQueue"],
    exclude: ["buildTaskExperience", "isActionLoading", "getWorkspaceSelectedRunId"],
    globals: {
      buildTaskExperience: () => null,
      isActionLoading: () => false,
      getWorkspaceSelectedRunId: () => "",
      desktopHost: null,
      dagProposalReviewPresentation: (proposal) => ({
        visible: ["draft", "review_ready"].includes(proposal?.status || ""),
        title: "Execution plan is ready",
        detail: "Review the proposed execution plan.",
      }),
      proposalConfirmationErrorPresentation: () => null,
    },
    state,
  });
  return { state, ...harness.fns };
}

test("Proposal review has one canonical page-level Next action", () => {
  const taskDetail = detail({
    workspace_state: {
      stage: "confirm",
      needs_confirmation: true,
      next_recommended_action: "confirm",
    },
  });
  const { state, renderTaskGuidance, renderGeneratedDecisionQueue } = createNextActionHarness();
  state.planner.activeProposal = { proposal_id: "proposal-1", status: "review_ready" };
  const experience = experienceFor(taskDetail);

  const html = renderGeneratedDecisionQueue(taskDetail, experience);
  const generatedWorkspaceHtml = renderTaskGuidance(taskDetail, experience) +
    renderGeneratedDecisionQueue(taskDetail, experience, { showPrimaryAction: false });

  assert.equal(actionCount(html, "review-task-plan"), 1);
  assert.equal(actionCount(generatedWorkspaceHtml, "review-task-plan"), 1);
  assert.match(html, /Execution plan is ready/);
});

test("Change Set review has one canonical page-level Next action", () => {
  const taskDetail = detail({
    workspace_change_set: {
      change_set_id: "change-set-1",
      status: "pending",
      changes: [{ relative_path: "src/app.js" }],
    },
  });
  const { renderTaskGuidance, renderGeneratedDecisionQueue } = createNextActionHarness();
  const experience = experienceFor(taskDetail);

  const html = renderGeneratedDecisionQueue(taskDetail, experience);

  assert.equal(actionCount(html, "review-task-workspace-change"), 1);
  assert.match(html, /1 item needs your review/);
});

test("approval summary does not duplicate the canonical Inbox action", () => {
  const taskDetail = detail({ pending_approvals: [{ approval_id: "approval-1" }] });
  const { renderGeneratedDecisionQueue } = createNextActionHarness();

  const html = renderGeneratedDecisionQueue(taskDetail, experienceFor(taskDetail));

  assert.equal(actionCount(html, "open-task-inbox"), 1);
  assert.match(html, /1 approval/);
});
