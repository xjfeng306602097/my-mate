// Task page layout: the conversation owns the main column; progress floats over
// it and Next step details live in the right-hand Task panel (docs/146 U-03).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import {
  markdownPreviewText,
  nextStepToggleChoice,
  renderNextStepSection,
  taskNeedsUserAction,
} from "../src/task-panel-view.js";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";

const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

test("only states that wait on the user count as needing action", () => {
  for (const phase of ["decision", "recovery", "verification", "paused"]) {
    assert.equal(taskNeedsUserAction({ phase }), true, phase);
  }
  for (const phase of ["running", "result", "clarify", "intake"]) {
    assert.equal(taskNeedsUserAction({ phase }), false, phase);
  }
  assert.equal(taskNeedsUserAction({ phase: "decision", hidden: true }), false);
  assert.equal(taskNeedsUserAction({ phase: "running" }, { pending_approvals: [{ approval_id: "a" }] }), true);
  assert.equal(taskNeedsUserAction({ phase: "running" }, { session: { metadata: { pending_gate: "workspace_authorization" } } }), true);
});

test("the Next step section is collapsible and remembers only real user choices", () => {
  const html = renderNextStepSection({ guidance: { statusLabel: "Needs your decision", tone: "warn" }, body: "<p>BODY</p>", open: true }, escape);
  assert.match(html, /^<details class="task-panel-section task-next-step-section" data-task-panel-section="next" data-default-open="true" open><summary><span class="task-panel-section-title">Next step<\/span><span class="badge warn">Needs your decision<\/span><\/summary>/u);
  assert.equal(renderNextStepSection({ guidance: {}, body: "", open: true }, escape), "");
  // A details element rendered open fires "toggle" on its own: not a choice.
  assert.equal(nextStepToggleChoice({ open: true, dataset: { defaultOpen: "true" } }), null);
  assert.equal(nextStepToggleChoice({ open: false, dataset: { defaultOpen: "true" } }), false);
  assert.equal(nextStepToggleChoice({ open: true, dataset: { defaultOpen: "false" } }), true);
});

test("Agent result previews show text, not Markdown syntax", () => {
  const preview = markdownPreviewText("## 对比结论\n\n| 维度 | Notion AI | 飞书 |\n|---|---|---|\n| 计费 | 每席位 | 按租户 |\n\n1. **Starter**：每席位每月 ¥39；\n> 情景分析");
  assert.equal(preview, "对比结论 维度 · Notion AI · 飞书 计费 · 每席位 · 按租户 Starter：每席位每月 ¥39； 情景分析");
});

test("an attention section can omit the repeated status while retaining real decision controls", () => {
  const html = renderNextStepSection({
    guidance: { statusLabel: "Needs your decision", tone: "warn" },
    body: '<button data-action="confirm-dag-proposal">Review plan</button>',
    open: true, label: "Needs your attention", showStatus: false,
  }, escape);
  assert.match(html, /Needs your attention/);
  assert.doesNotMatch(html, /class="badge/);
  assert.match(html, /data-action="confirm-dag-proposal"/);
});

test("a workflow step's own gate is answered on the step, not in the Inbox", () => {
  const guidance = deriveTaskGuidance({
    session: { session_id: "t", status: "waiting_human" },
    agent_dag: { dag_id: "dag-1", status: "waiting_human", nodes: [{ node_id: "pull", status: "blocked" }] },
    agent_dag_gates: [{ gate_id: "g1", dag_id: "dag-1", node_id: "pull", status: "pending", category: "completion_contract" }],
    pending_approvals: [{ approval_id: "g1" }],
  });
  assert.equal(guidance.phase, "decision");
  assert.equal(guidance.primaryAction, "review-task-gate");
  assert.match(readAppSource(), /action === "review-task-receipt" \|\| action === "review-task-gate"/u);
});

test("the Task panel stays closed until the user opens it, even when a decision is waiting", () => {
  const state = createStudioState({ ui: { taskRailVisibilityTouched: false } });
  const { fns } = createAppRenderHarness({
    functions: ["taskRailIsCollapsed"],
    state,
  });
  assert.equal(fns.taskRailIsCollapsed({ session: {} }), true);
  state.ui.taskRailVisibilityTouched = true;
  state.ui.taskRailCollapsed = false;
  assert.equal(fns.taskRailIsCollapsed({ session: {} }), false);
});

test("the Task page stylesheet styles the panel section and the floating progress", () => {
  const css = fs.readFileSync(new URL("../src/styles/task-clarity.css", import.meta.url), "utf8");
  assert.match(css, /\.task-next-step-section\s*\{/u);
  assert.match(css, /\.task-next-step-section \.task-guidance-panel\s*\{[\s\S]*?margin:\s*0;/u);
  assert.match(css, /\.task-progress-float\.is-collapsed\s*\{[\s\S]*?border-radius:\s*999px/u);
  assert.match(css, /\.task-progress-float\.is-expanded\s*\{[\s\S]*?max-height:/u);
  // The one-line bar above the composer is gone; the float carries the action.
  assert.doesNotMatch(css, /\.task-action-bar/u);
  assert.doesNotMatch(readAppSource(), /renderConversationActionBar|renderTaskActionBar/u);
});
