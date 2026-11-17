import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderTaskResultsView } from "../src/task-results-view.js";
import { renderWorkflowGate, readWorkflowGateResponse, captureWorkflowGateDraft, workflowRunStatus } from "../src/workflow-gate-view.js";
import { handleComposerMenuKey } from "../src/composer-menu-keyboard.js";

const e = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const gate = { gate_id: "g", node_id: "step", gate_type: "approval", prompt: "Review the result" };
const dag = { dag_id: "d", nodes: [{ node_id: "step", kind: "human_gate", name: "Review" }] };

test("workflow approval explains rejection, only offers revision when supported, and hides technical IDs", () => {
  const html = renderWorkflowGate(gate, dag, { escapeHtml: e });
  assert.match(html, /Approve & continue/); assert.match(html, /Reject step/);
  assert.match(html, /stops this step without requesting a revision/); assert.doesNotMatch(html, /Structured JSON or plain text/);
  assert.match(html, /<details class="agent-dag-node-technical">/);
  const revision = renderWorkflowGate(gate, { ...dag, nodes: [{ ...dag.nodes[0], rework: {} }] }, { escapeHtml: e });
  assert.match(revision, /Request changes/); assert.match(revision, /Only the affected steps/);
  assert.equal(workflowRunStatus("waiting_human").label, "Needs your decision");
});

test("typed gate responses preserve false, enum types, defaults and drafts without letting buttons erase feedback", () => {
  const input = { ...gate, gate_type: "input", input_schema: { type: "object", properties: { count: { type: "integer", minimum: 1 }, enabled: { type: "boolean" }, choice: { enum: ["a", "b"], default: "b" }, $json: { type: "string" } }, required: ["count"] } };
  const drafts = {};
  for (const [key, value] of [["count", "3"], ["enabled", false], ["$json", "ordinary field"]]) captureWorkflowGateDraft({ dataset: { gateId: "g", gateField: key }, type: key === "enabled" ? "checkbox" : "text", checked: value, value }, drafts);
  assert.deepEqual({ ...readWorkflowGateResponse(input, drafts, true) }, { count: 3, enabled: false, choice: "b", $json: "ordinary field" });
  captureWorkflowGateDraft({ dataset: { agentGateResponse: "g" }, value: "Please fix the title" }, drafts);
  assert.equal(captureWorkflowGateDraft({ dataset: { gateId: "g" }, value: "", type: "button" }, drafts), false);
  assert.equal(readWorkflowGateResponse(gate, drafts, false).feedback, "Please fix the title");
  const html = renderWorkflowGate(input, dag, { escapeHtml: e, drafts });
  assert.match(html, /value="3"/); assert.match(html, /selected>b/);
  drafts.g.fields.count = "1.5"; assert.throws(() => readWorkflowGateResponse(input, drafts, true), /valid count/);
  drafts.g.fields.count = ""; assert.throws(() => readWorkflowGateResponse(input, drafts, true), /required/);
  assert.equal(readWorkflowGateResponse(input, drafts, false).feedback, "Please fix the title");
  assert.deepEqual(readWorkflowGateResponse(input, drafts, true, "abandon"), { decision: "abandon" });
});

test("View conversation exits an embedded workflow and restores conversation visibility", () => {
  const source = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  const branch = source.slice(source.indexOf('  if (action === "return-from-workflow-preview"'), source.indexOf('  if (action === "retry-workflow-preview"'));
  const state = { ui: { taskConversationVisible: false }, browserPreview: { expanded: true, fullscreen: true }, artifactPreview: { open: true }, workflowPreview: { embedded: true, sessionId: "s", dagId: "d", returnNav: "orchestrator", conversationScroll: 42 } };
  let returnedNav; let restoredScroll; let focused = false;
  new Function("action", "state", "switchDesktopNav", "restoreTaskWorkspaceScroll", "document", branch)("show-task-conversation", state, nav => { returnedNav = nav; }, scroll => { restoredScroll = scroll; }, { getElementById: () => ({ focus: () => { focused = true; } }) });
  assert.equal(returnedNav, "orchestrator"); assert.equal(restoredScroll, 42);
  assert.equal(state.ui.taskConversationVisible, true); assert.equal(state.ui.taskRailCollapsed, true);
  assert.equal(state.browserPreview.expanded, false); assert.equal(state.artifactPreview.open, false);
  assert.deepEqual(state.ui.conversationWorkflowSelections.s, { dagId: "d", proposalId: undefined }); assert.equal(focused, true);
});

function renderResults(status, items = [], detail = {}) {
  return renderTaskResultsView({ session: { status }, ...detail }, { state: { ui: { workboardPage: 1, workboardQuery: "" }, desktop: { available: true } },
    buildTaskResultItems: () => ({ resultItems: items, workspaceChangeSet: null }), escapeHtml: e, getExecutionQueueItems: () => [], statusTone: () => "neutral", taskStatusLabel: String });
}

test("file empty states follow current completion, failure and pause; text-only completion links to its reply", () => {
  const completed = renderResults("completed");
  assert.match(completed, /Task completed · No file attachments/); assert.match(completed, /show-task-conversation/);
  assert.doesNotMatch(completed, /task is still in conversation/);
  assert.match(renderResults("failed"), /could not finish/);
  assert.match(renderResults("paused"), /needs attention/);
  assert.match(renderResults("running", [], { latest_run: { status: "failed" }, task_checkpoint: { status: "completed" } }), /Task completed/);
});

test("file rows offer a named primary action and retain download and version comparison under More", () => {
  const html = renderResults("completed", [{ kind: "artifact", title: "Result", detail: "Document", artifactId: "a", uri: "/api/files/a", hasPreviousVersion: true }]);
  assert.match(html, /open-artifact-preview/); assert.match(html, /<summary>More<\/summary>/);
  assert.match(html, /Download/); assert.match(html, /Compare versions/);
});

test("composer keyboard skips disabled and hidden items, wraps, and restores disclosure focus on Escape", () => {
  let focused = "";
  const item = (name, props = {}) => ({ ...props, hidden: false, focus: () => { focused = name; }, closest: () => null });
  const items = [item("a"), item("disabled", { disabled: true }), item("b")];
  const menu = { open: false, querySelectorAll: () => items, querySelector: () => ({ focus: () => { focused = "summary"; } }) };
  let current = null;
  const target = { closest: selector => selector === '[role="menuitem"]' ? current : menu, matches: () => false };
  const press = key => handleComposerMenuKey({ target, key, preventDefault() {} });
  assert.equal(press("ArrowDown"), true); assert.equal(focused, "a"); assert.equal(menu.open, true);
  current = items[0]; press("ArrowUp"); assert.equal(focused, "b");
  press("Home"); assert.equal(focused, "a"); press("End"); assert.equal(focused, "b");
  press("Escape"); assert.equal(menu.open, false); assert.equal(focused, "summary");
});
