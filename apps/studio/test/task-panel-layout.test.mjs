// Task page layout: the conversation owns the main column; Next step, progress
// and activity live in the right-hand Task panel (docs/146 U-03 follow-up).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import {
  markdownPreviewText,
  nextStepToggleChoice,
  renderNextStepSection,
  renderTaskActionBar,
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

test("the action bar is one line with the main action and a way to the details", () => {
  const html = renderTaskActionBar({ title: "Execution plan needs your review", statusLabel: "Needs your decision", tone: "warn", primaryAction: "review-task-plan", primaryLabel: "Review plan" }, escape);
  assert.match(html, /data-task-action-bar/u);
  assert.match(html, /<strong>Execution plan needs your review<\/strong><small>Needs your decision<\/small>/u);
  assert.match(html, /data-action="review-task-plan">Review plan<\/button><button class="secondary compact-button" type="button" data-action="open-task-next-step">Details<\/button>/u);
  assert.equal(renderTaskActionBar(null, escape), "");
});

test("Agent result previews show text, not Markdown syntax", () => {
  const preview = markdownPreviewText("## 对比结论\n\n| 维度 | Notion AI | 飞书 |\n|---|---|---|\n| 计费 | 每席位 | 按租户 |\n\n1. **Starter**：每席位每月 ¥39；\n> 情景分析");
  assert.equal(preview, "对比结论 维度 · Notion AI · 飞书 计费 · 每席位 · 按租户 Starter：每席位每月 ¥39； 情景分析");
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

test("narrow windows keep the Task panel closed and let the action bar ask", () => {
  const state = createStudioState({ ui: { taskRailVisibilityTouched: false } });
  const { fns } = createAppRenderHarness({
    functions: ["taskRailIsCollapsed"],
    exclude: ["taskRailNeedsImmediateAttention"],
    globals: { taskRailNeedsImmediateAttention: () => true },
    state,
  });
  // The harness resolves globalThis to the host global.
  const previous = globalThis.innerWidth;
  try {
    globalThis.innerWidth = 1440;
    assert.equal(fns.taskRailIsCollapsed({ session: {} }), false);
    globalThis.innerWidth = 1024;
    assert.equal(fns.taskRailIsCollapsed({ session: {} }), true);
  } finally {
    if (previous === undefined) delete globalThis.innerWidth;
    else globalThis.innerWidth = previous;
  }
});

test("the Task page stylesheet styles the panel section and the action bar", () => {
  const css = fs.readFileSync(new URL("../src/styles/task-clarity.css", import.meta.url), "utf8");
  assert.match(css, /\.task-next-step-section\s*\{/u);
  assert.match(css, /\.task-next-step-section \.task-guidance-panel\s*\{[\s\S]*?margin:\s*0;/u);
  assert.match(css, /\.task-action-bar\s*\{[\s\S]*?display:\s*flex;/u);
  // The old in-conversation Next step compaction rules are gone with the card.
  assert.doesNotMatch(css, /\.task-guidance-panel\.task-guidance-running\s*\{/u);
});
