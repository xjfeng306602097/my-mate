// Floating Task progress over the conversation (docs/146 U-03, second pass):
// no layout space, a pill with the current step, a checklist when expanded.
import assert from "node:assert/strict";
import test from "node:test";

import { readAppSource } from "./helpers/app-render-harness.mjs";
import {
  buildTaskProgressFloatModel,
  progressFloatPreference,
  renderTaskProgressFloat,
  setProgressFloatPreference,
} from "../src/task-progress-float.js";

const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

const dagDetail = (statuses) => ({
  session: { session_id: "t", status: "running" },
  agent_dag: {
    dag_id: "dag-1",
    status: "running",
    nodes: [
      { node_id: "collect", name: "Collect price pages", kind: "agent_task", status: statuses[0] },
      { node_id: "compare", name: "Compare plans", kind: "agent_task", status: statuses[1], depends_on: ["collect"] },
      { node_id: "write", name: "Write the recommendation", kind: "agent_task", status: statuses[2], depends_on: ["compare"] },
      { node_id: "end", name: "End", kind: "end", status: "queued", depends_on: ["write"] },
    ],
  },
  agent_delegations: [{ dag_id: "dag-1", node_id: "compare", agent_name: "Researcher", status: "running" }],
});

const running = { phase: "running", tone: "info", statusLabel: "In progress", title: "Working" };

test("workflow steps become a checklist; boundary nodes are left out", () => {
  const model = buildTaskProgressFloatModel({ detail: dagDetail(["succeeded", "running", "queued"]), guidance: running, expanded: false });
  assert.deepEqual(model.items.map((item) => [item.title, item.state]), [
    ["Collect price pages", "done"],
    ["Compare plans", "current"],
    ["Write the recommendation", "pending"],
  ]);
  assert.equal(model.done, 1);
  assert.equal(model.current.title, "Compare plans");
  assert.equal(model.running, true);
  // Parallel steps: the pill names the first and counts the rest.
  assert.equal(buildTaskProgressFloatModel({ detail: dagDetail(["running", "running", "queued"]), guidance: running }).pillText, "Collect price pages +1");

  const pill = renderTaskProgressFloat(model, escape);
  assert.match(pill, /class="task-progress-float is-collapsed info"/u);
  assert.match(pill, /task-progress-float-spinner/u);
  assert.match(pill, /title="Compare plans">Compare plans<\/span>/u);
  assert.match(pill, /<span class="task-progress-float-count">1\/3<\/span>/u);
  assert.match(pill, /data-action="toggle-task-progress-float" aria-expanded="false"/u);

  const card = renderTaskProgressFloat({ ...model, expanded: true }, escape);
  assert.match(card, /<strong>Progress<\/strong><small>1 of 3 done<\/small>/u);
  assert.match(card, /is-done[^"]*"[^>]*>\s*<span class="task-progress-float-marker" aria-hidden="true">&#10003;/u);
  assert.match(card, /is-current is-focus" aria-current="step">[\s\S]*?<strong>Compare plans<\/strong><small>Researcher<\/small>/u);
  assert.match(card, /is-pending[^"]*"\s*>\s*<span class="task-progress-float-marker" aria-hidden="true">3</u);
  assert.match(card, /aria-valuenow="1"/u);
  assert.match(card, /data-action="open-task-next-step">Details/u);
});

test("a partial delivery keeps evidence coverage visible when every step has ended", () => {
  const guidance = { statusKey: "partial_delivery", tone: "warn", statusLabel: "Partial delivery · 1/12 indicators verified" };
  const detail = dagDetail(["succeeded", "succeeded", "succeeded"]);
  const model = buildTaskProgressFloatModel({ detail, guidance, expanded: false });
  const pill = renderTaskProgressFloat(model, escape);
  assert.match(pill, /is-collapsed warn[\s\S]*Partial delivery · 1\/12 indicators verified/u);
  assert.doesNotMatch(pill, /task-progress-float-count|&#10003;/u);
  const card = renderTaskProgressFloat({ ...model, expanded: true }, escape);
  assert.match(card, /Partial delivery · 1\/12 indicators verified/u);
  assert.doesNotMatch(card, /progressbar|3 of 3 done/u);
  assert.match(card, /Collect price pages/u);
});

test("the Main Agent's checklist shows for direct work; a bare objective does not", () => {
  const detail = {
    session: { session_id: "t", status: "running" },
    task_guide: [
      { step_id: "checklist-1", title: "Read the brief", status: "completed" },
      { step_id: "checklist-2", title: "Draft the email", status: "working" },
    ],
  };
  const model = buildTaskProgressFloatModel({ detail, guidance: running, expanded: false });
  assert.deepEqual(model.items.map((item) => item.state), ["done", "current"]);

  const bare = { session: { session_id: "t" }, task_guide: [{ step_id: "direct-objective", title: "Answer", status: "working" }] };
  assert.equal(buildTaskProgressFloatModel({ detail: bare, guidance: running }).visible, false);
  assert.equal(renderTaskProgressFloat({ visible: false }, escape), "");
});

test("a waiting decision is named in the pill and answered from the float", () => {
  const guidance = { phase: "decision", tone: "warn", statusLabel: "Needs your decision", title: "A step needs your decision", primaryAction: "review-task-gate", primaryLabel: "Review decision" };
  const model = buildTaskProgressFloatModel({ detail: dagDetail(["succeeded", "blocked", "queued"]), guidance, needsAction: true, expanded: false });
  assert.equal(model.pillText, "Compare plans");
  assert.equal(model.tone, "warn");
  const pill = renderTaskProgressFloat(model, escape);
  assert.match(pill, /is-collapsed warn/u);
  assert.match(pill, /data-action="review-task-gate">Review decision<\/button>/u);
  // Expanded, the action sits on the waiting step itself.
  const card = renderTaskProgressFloat({ ...model, expanded: true }, escape);
  assert.match(card, /is-waiting is-focus" aria-current="step">[\s\S]*?data-action="review-task-gate"/u);
  assert.doesNotMatch(card, /<footer><button class="primary/u);

  // With no steps, the float is just the pill with the action.
  const bare = buildTaskProgressFloatModel({ detail: { session: {} }, guidance, needsAction: true });
  assert.equal(bare.expandable, false);
  assert.doesNotMatch(renderTaskProgressFloat(bare, escape), /toggle-task-progress-float/u);
});

test("a plan awaiting review lists its steps and asks for the review", () => {
  const guidance = { phase: "decision", tone: "warn", statusLabel: "Needs your decision", title: "Execution plan needs your review", primaryAction: "review-task-plan", primaryLabel: "Review plan" };
  const model = buildTaskProgressFloatModel({
    detail: { session: {} },
    guidance,
    needsAction: true,
    proposalNodes: [{ node_id: "s", type: "start" }, { node_id: "a", name: "Pull CRM data" }, { node_id: "b", name: "Regional report" }, { node_id: "e", type: "end" }],
    expanded: true,
  });
  assert.equal(model.plan, true);
  assert.deepEqual(model.items.map((item) => item.title), ["Pull CRM data", "Regional report"]);
  const card = renderTaskProgressFloat(model, escape);
  assert.match(card, /<strong>Plan<\/strong><small>2 steps · waiting for your review<\/small>/u);
  assert.match(card, /<footer><button class="primary compact-button" type="button" data-action="review-task-plan">Review plan<\/button>/u);
  const pill = buildTaskProgressFloatModel({ detail: { session: {} }, guidance, needsAction: true, proposalNodes: [{ node_id: "a", name: "A" }], expanded: false });
  assert.equal(pill.pillText, "Plan ready for your review");
  assert.match(renderTaskProgressFloat(pill, escape), /<span class="task-progress-float-count">1 step<\/span>/u);
});

test("it starts as the pill and remembers the user's choice", () => {
  const storage = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
  try {
    setProgressFloatPreference(null);
    const detail = dagDetail(["succeeded", "running", "queued"]);
    assert.equal(buildTaskProgressFloatModel({ detail, guidance: running }).expanded, false);
    const finished = dagDetail(["succeeded", "succeeded", "succeeded"]);
    const done = buildTaskProgressFloatModel({ detail: finished, guidance: { phase: "result", tone: "success", statusLabel: "Completed" } });
    assert.equal(done.pillText, "All steps done");
    assert.equal(done.tone, "success");

    setProgressFloatPreference(true);
    assert.equal(storage.get("my-mate.task-progress-float"), "expanded");
    assert.equal(progressFloatPreference(), true);
    assert.equal(buildTaskProgressFloatModel({ detail, guidance: running }).expanded, true);
    setProgressFloatPreference(false);
    assert.equal(storage.get("my-mate.task-progress-float"), "collapsed");
    assert.equal(buildTaskProgressFloatModel({ detail, guidance: running }).expanded, false);
  } finally {
    setProgressFloatPreference(null);
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});

test("the float sits in the conversation's tool row and refreshes when the checklist changes", () => {
  const source = readAppSource();
  assert.match(source, /<\/h3><\/div>\$\{renderProgressFloat\(\)\}<div class="task-conversation-header-actions">/u);
  assert.match(source, /action === "toggle-task-progress-float"[\s\S]{0,120}setProgressFloatPreference\(button\.getAttribute\("aria-expanded"\) !== "true"\)/u);
  assert.match(source, /progress\.toolName === "task_checklist_update" && progress\.status === "succeeded"\) scheduleConversationWorkspaceRefresh\(eventSessionId\)/u);
});
