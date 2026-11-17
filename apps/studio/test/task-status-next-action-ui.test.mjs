import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import { isGeneratedFileChangeSet } from "../src/workboard-files-model.js";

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

function currentLifecycleLabel(html) {
  return html.match(/task-lifecycle-step current" aria-current="step"><span>\d+<\/span><small>([^<]+)<\/small>/u)?.[1] || "";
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
      isGeneratedFileChangeSet,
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

test("Guidance keeps plan, runtime, and delivery decisions in their canonical lifecycle phases", () => {
  const { renderTaskGuidance } = createNextActionHarness();
  const plan = detail({
    workspace_state: { stage: "confirm", needs_confirmation: true, next_recommended_action: "confirm" },
  });
  const runtime = detail({ pending_approvals: [{ approval_id: "approval-1" }] });
  const delivery = detail({
    agent_dag: { dag_id: "dag-delivery", status: "completed", nodes: [] },
    workspace_change_set: { change_set_id: "change-1", status: "pending", changes: [{ relative_path: "report.md" }] },
  });

  runtime.latest_run = { run_id: "run-approval", status: "waiting_human" };

  assert.equal(currentLifecycleLabel(renderTaskGuidance(plan, experienceFor(plan))), "Review plan");
  assert.equal(currentLifecycleLabel(renderTaskGuidance(runtime, experienceFor(runtime))), "Run task");
  assert.equal(currentLifecycleLabel(renderTaskGuidance(delivery, experienceFor(delivery))), "Deliver result");
});

test("direct conversations and document delivery do not invent workflow phases or repeat file decisions", () => {
  const { renderTaskGuidance, renderGeneratedDecisionQueue } = createNextActionHarness();
  const greeting = detail({ session: { session_id: "greeting", status: "completed", metadata: {} } });
  const greetingHtml = renderTaskGuidance(greeting, experienceFor(greeting));
  assert.equal(greetingHtml, "");
  const clarifying = detail({ workspace_state: { stage: "understand" }, session: { session_id: "greeting", status: "draft" } });
  assert.equal(renderTaskGuidance(clarifying, experienceFor(clarifying)), "");
  assert.doesNotMatch(greetingHtml, /class="task-lifecycle"|Review plan|Waiting for your decision/u);
  const report = detail({ workspace_change_set: {
    change_set_id: "report", status: "pending", origin: "conversation",
    changes: [{ relative_path: "report.md", kind: "added" }],
  } });
  const experience = experienceFor(report);
  const html = renderTaskGuidance(report, experience) +
    renderGeneratedDecisionQueue(report, experience, { showPrimaryAction: false });
  assert.match(html, /file is ready to preview/u);
  assert.match(html, /Changes ready to apply/u);
  assert.match(html, /Preview files/u);
  assert.doesNotMatch(html, /class="task-lifecycle"|task-decision-band|Change Set|Review the Diff/u);
  const withApproval = { ...report, pending_approvals: [{ approval_id: "approval" }] };
  assert.match(renderGeneratedDecisionQueue(withApproval, experienceFor(withApproval), { showPrimaryAction: false }), /1 approval/u);
});

test("completed guidance stays compact until its details are requested", () => {
  const completed = detail({
    session: { session_id: "session-1", status: "completed", metadata: {} },
    latest_run: { status: "completed" },
  });
  const { renderTaskGuidance } = createNextActionHarness();
  const html = renderTaskGuidance(completed, experienceFor(completed));

  assert.match(html, /<details class="task-guidance-panel task-guidance-result"[^>]*>/u);
  assert.ok(!/<details[^>]*\bopen\b/u.test(html));
  assert.match(html, /<summary class="task-guidance-heading">[\s\S]*The task is done/u);
  assert.match(html, /task-guidance-disclosure-closed">Show details/u);
  assert.match(html, /task-guidance-disclosure-open">Hide details/u);
  assert.match(html, /data-action="review-task-evidence"/u);
  assert.match(html, /class="task-lifecycle"/u);
});
