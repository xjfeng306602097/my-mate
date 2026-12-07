// docs/146 P0 UI/UX fixes: one status vocabulary (U-01), notification tiers
// (U-02), conversation space (U-03), a workflow entry (U-04) and plain-language
// recovery (U-05).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import {
  enqueueFeedback,
  feedbackAutoDismissMs,
  normalizeNotice,
  noticeTone,
  visibleFeedback,
} from "../src/feedback-center-model.js";
import {
  USER_TASK_STATUS,
  userTaskStatus,
  userTaskStatusKeyFromRaw,
  workflowStepStatusLabel,
} from "../src/task-status-vocabulary.js";
import {
  agentDagGateDecisionChoices,
  agentDagGateResolutionPayload,
  agentDagNodeAutomaticRetry,
  buildConversationExecutionCards,
  dagProposalReviewPresentation,
} from "../src/task-workspace-model.js";
import {
  buildTaskExecutionRouteModel,
  normalizeTaskExecutionRoutePreference,
  taskExecutionRouteHasOverride,
  taskExecutionRouteLabel,
  taskExecutionRoutePreferenceLabel,
} from "../src/task-execution-route-model.js";
import { buildTaskExecutionRouteRequest } from "../src/task-composer-model.js";
import { createTaskComposerView } from "../src/task-composer-view.js";
import { agentActivityStopNote, recoveryGateGroups, renderRecoveryGateGroupMarkup, renderAutomaticRetryNote, renderProposalWarningsMarkup, renderRecoveryGateMarkup } from "../src/task-recovery-view.js";

test("U-01: the Task status set is small and every raw status maps into it", () => {
  assert.deepEqual(Object.values(USER_TASK_STATUS).map((status) => status.label), [
    "New task", "Ready", "In progress", "Waiting for your reply", "Needs your decision", "Changes ready to apply",
    "Paused", "Partial delivery", "Completed", "Failed", "Cancelled",
  ]);
  const labels = new Set(Object.values(USER_TASK_STATUS).map((status) => status.label));
  for (const raw of ["draft", "planning", "running", "waiting_human", "blocked", "awaiting_approval", "paused",
    "resumable", "completed", "succeeded", "failed", "timed_out", "cancelled", "something-new"]) {
    assert.ok(labels.has(userTaskStatus(userTaskStatusKeyFromRaw(raw)).label), raw);
  }
  assert.equal(userTaskStatusKeyFromRaw("completed", { awaitingReply: true }), "waiting_reply");
  assert.equal(userTaskStatusKeyFromRaw("failed", { receiptGate: true }), "needs_decision");
  assert.equal(userTaskStatusKeyFromRaw("waiting_human", { changesReady: true }), "changes_ready");
  assert.equal(workflowStepStatusLabel("waiting_human"), "Needs your decision");
  assert.equal(workflowStepStatusLabel("succeeded"), "Completed");
});

test("U-01: Task surfaces no longer carry the old per-surface status words", () => {
  // task-guidance-model.js keeps phase-specific labels internally; its result is
  // canonicalised (see task-guidance-model tests). Rendered surfaces in app.js
  // must not introduce their own words.
  const source = readAppSource();
  for (const phrase of ['"Awaiting confirmation"', '"Monitor execution"', '"Waiting for you"', '"Waiting for your decision"']) {
    assert.equal(source.includes(phrase), false, phrase);
  }
});

test("U-02: routine confirmations are toasts that clear themselves; problems stay until dismissed", () => {
  assert.equal(noticeTone("Agent assignments saved."), "success");
  assert.equal(noticeTone("The model could not be reached."), "warn");
  assert.deepEqual(normalizeNotice("Plan approved."), { text: "Plan approved.", tone: "success" });
  assert.equal(normalizeNotice({ text: "Needs input", tone: "warn" }).tone, "warn");
  assert.equal(feedbackAutoDismissMs("success"), 6_000);
  assert.equal(feedbackAutoDismissMs("warn"), 0);
  assert.equal(feedbackAutoDismissMs("danger"), 0);

  let center = enqueueFeedback(null, { message: "Plan approved.", tone: "success", scope: "notice", sessionId: "task-a" });
  center = enqueueFeedback(center, { message: "Saved.", tone: "success", scope: "notice", sessionId: null });
  assert.deepEqual(visibleFeedback(center, "task-b").map((item) => item.message), ["Saved."]);
  assert.deepEqual(visibleFeedback(center, "task-a").map((item) => item.message), ["Plan approved.", "Saved."]);
});

test("U-02: the green notice banner is gone from the page layout", () => {
  const source = readAppSource();
  assert.match(source, /installNoticeRouting\(state, /u);
  assert.doesNotMatch(source, /class="alert success[^"]*"[^>]*>\$\{escapeHtml\(state\.notice\)\}/u);
});

test("U-03: the Task page stylesheet gives the conversation the room", () => {
  const css = fs.readFileSync(new URL("../src/styles/task-clarity.css", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /\/src\/styles\/task-clarity\.css\?v=/u);
  assert.match(css, /\.task-header-title-row h2\s*\{[\s\S]*?white-space:\s*nowrap/u);
  assert.match(css, /textarea\s*\{[\s\S]*?max-height:\s*40vh;[\s\S]*?field-sizing:\s*content/u);
  assert.match(css, /\.task-conversation-rail-header\s*\{[\s\S]*?position:\s*absolute/u);
  assert.match(css, /\.task-conversation-message-count\s*\{[\s\S]*?display:\s*none/u);
  // U-23: the Task ID can be copied again from the conversation tools.
  assert.doesNotMatch(css, /\.task-session-id-copy,[\s\S]*?display:\s*none/u);
});

test("U-03: token usage shows only for an open Task", () => {
  const detail = { session: { session_id: "task-a" }, task_checkpoint: { status: "running" } };
  const state = createStudioState({ activeNav: "inbox", workspaceDetail: detail, conversationStream: null });
  const { fns } = createAppRenderHarness({
    functions: ["renderSidebarConversationUsage"],
    globals: { getTaskConversationTarget: () => null },
    state,
  });
  assert.equal(fns.renderSidebarConversationUsage(detail), "");
  assert.equal(fns.renderSidebarConversationUsage({ session: {} }), "");
});

test("U-04: the Execution menu offers a Workflow plan that still waits for approval", () => {
  assert.equal(normalizeTaskExecutionRoutePreference({ mode: "workflow" }).mode, "workflow");
  assert.equal(normalizeTaskExecutionRoutePreference({ mode: "workflow" }).template_id, null);
  const request = buildTaskExecutionRouteRequest({ mode: "workflow" });
  assert.equal(request.mode, "workflow");
  assert.equal(request.template_id, null);
  assert.match(request.reason, /Workflow for review/u);

  const detail = { session: { session_id: "task-a", metadata: { task_execution_route: { mode: "workflow", source: "user" } } } };
  const model = buildTaskExecutionRouteModel({ detail });
  assert.equal(model.preference.mode, "workflow");
  assert.equal(taskExecutionRoutePreferenceLabel(model), "Workflow");
  assert.equal(taskExecutionRouteLabel(model), "Workflow");
  assert.equal(taskExecutionRouteHasOverride(model), true);
  assert.match(model.reason, /before anything starts/u);

  const view = createTaskComposerView({
    getComposer: () => ({ routeMenuOpen: true }),
    getPlanner: () => ({ planning: false, executionRouteMode: "workflow" }),
    getTemplates: () => [],
    getPublishedTemplates: (items) => items,
    getDetail: () => null,
  });
  const menu = view.renderTaskExecutionOptions(null);
  assert.match(menu, /data-mode="workflow"[^>]*><span><strong>Plan as a workflow<\/strong><small>[^<]*review the plan before anything starts/u);
  assert.match(menu, /aria-label="Execution mode: Workflow"/u);
});

test("U-04: plan sentences My Mate could not map are listed for the reviewer, not as defects", () => {
  const markup = renderProposalWarningsMarkup([
    "Unsupported explicit topology statement: 用工作流并行调研三家竞品的定价",
    "Node review requests tools forbidden by the user brief: web_search.",
  ], String);
  assert.match(markup, /Plan needs attention[\s\S]*forbidden by the user brief/u);
  assert.match(markup, /Check these parts of your request[\s\S]*<li>用工作流并行调研三家竞品的定价<\/li>/u);
  assert.doesNotMatch(markup, /<li>Unsupported explicit topology statement/u);
  // A proposal that failed only under the old evaluator is revalidated on approval instead of dead-ending.
  assert.deepEqual(
    (({ blocked, canConfirm, regenerationRequired }) => ({ blocked, canConfirm, regenerationRequired }))(
      dagProposalReviewPresentation({
        status: "draft",
        metadata: { intent_conformance: { status: "failed" }, intent_conformance_evaluator_version: "end-node-total-v3" },
      }),
    ),
    { blocked: false, canConfirm: true, regenerationRequired: false },
  );
});

test("U-05: recovery gates show the gate's own choices in plain words", () => {
  const completion = {
    gate_id: "g1",
    gate_type: "input",
    category: "completion_contract",
    input_schema: { properties: { decision: { enum: ["continue", "accept_partial", "stop"] } } },
  };
  assert.deepEqual(agentDagGateDecisionChoices(completion).map((choice) => choice.label), [
    "Retry", "Use what's done", "Stop",
  ]);
  const outage = { ...completion, input_schema: { properties: { decision: { enum: ["continue", "stop"] } } } };
  assert.deepEqual(agentDagGateDecisionChoices(outage).map((choice) => choice.decision), ["continue", "stop"]);
  assert.deepEqual(agentDagGateDecisionChoices({ category: "workspace_authorization" }), []);

  assert.deepEqual(agentDagGateResolutionPayload(completion, "accept_partial"), {
    approved: true,
    response: { source: "task_agent_drawer", approval: true, decision: "accept_partial" },
  });
  assert.equal(agentDagGateResolutionPayload(completion, "stop").approved, false);
  // An approval gate cannot be resolved as a partial acceptance.
  assert.equal(agentDagGateResolutionPayload({ gate_type: "approval" }, "accept_partial").response.decision, "approved");
});

test("U-05: a step waiting for an automatic retry says so", () => {
  const now = Date.parse("2026-09-24T10:00:00.000Z");
  const retry = agentDagNodeAutomaticRetry({
    status: "queued",
    metadata: { retry_not_before: "2026-09-24T10:00:08.000Z", retry_reason: "provider_interrupted", transport_interruption_count: 2 },
  }, now);
  assert.deepEqual(retry, { retry_at: "2026-09-24T10:00:08.000Z", seconds: 8, reason: "provider_interrupted", attempt: 2 });
  assert.equal(agentDagNodeAutomaticRetry({ status: "running", metadata: { retry_not_before: "2026-09-24T10:00:08.000Z" } }, now), null);
  assert.match(renderAutomaticRetryNote({ status: "queued", automatic_retry: retry }, String), /The model service did not respond\. Retrying automatically in about 8s \(try 3\)/u);
  assert.equal(renderAutomaticRetryNote({ status: "waiting_human", automatic_retry: retry }, String), "");
  const gate = renderRecoveryGateMarkup({
    status: "waiting_human",
    gate_id: "g1",
    gate_prompt: "The model service stopped responding on this step.",
    gate_choices: [{ decision: "continue", label: "Retry this step", tone: "primary" }, { decision: "stop", label: "Stop here", tone: "danger" }],
  }, "dag-1", String);
  assert.match(gate, /data-decision="continue">Retry this step<\/button><button type="button" class="secondary danger-action compact-button"[^>]*data-decision="stop">Stop here/u);
  assert.doesNotMatch(readAppSource(), /Choose continue, accept_partial, or stop/u);
});

test("U-05: a step waiting to retry is not shown as completed in the conversation", () => {
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  const cards = buildConversationExecutionCards({
    agent_dag: {
      dag_id: "dag-crm",
      nodes: [{ node_id: "pull", name: "Pull CRM data", kind: "agent_task", status: "queued", metadata: { retry_not_before: retryAt, retry_reason: "provider_interrupted" } }],
    },
    agent_delegations: [{ dag_id: "dag-crm", node_id: "pull", status: "completed", agent_name: "Researcher" }],
  });
  assert.equal(cards[0].status, "retrying");
});
