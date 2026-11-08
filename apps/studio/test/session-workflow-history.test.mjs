import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { conversationWorkflowNavigationModel, renderConversationWorkflowLinks, renderConversationWorkflowPicker, sessionWorkflowHistoryModel, renderSessionWorkflowHistory, workflowInspectionWorkspace } from "../src/session-workflow-history.js";
import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";
import { buildDagLayout, findDagLayoutOverlaps } from "../src/dag-layout.js";

const functions = indexAppFunctions(readAppSource());
const run = (id, status, extra = {}) => ({ workflow_run_id: id, session_id: "session", title: id, status, created_at: "2026-10-16T01:00:00Z", ...extra });

test("one conversation groups all ongoing runs separately from terminal history without mixing sessions", () => {
  const items = [run("old", "completed"), run("active", "running"), run("waiting", "waiting_human"), run("failed", "failed"), run("cancelled", "cancelled"), run("foreign", "running", { session_id: "other" })];
  const before = JSON.stringify(items);
  const model = sessionWorkflowHistoryModel(items, "session", "old");
  assert.equal(model.total, 5);
  assert.equal(model.ongoing.length, 2);
  assert.equal(model.history.length, 3);
  assert.equal(model.history.find(item => item.workflow_run_id === "old").selected, true);
  assert.equal(JSON.stringify(items), before);
});

test("run list shows exact identities, current stages, counts and retained results with escaped text", () => {
  const html = renderSessionWorkflowHistory({ items: [run("active", "running", { objective: "<script>", node_summaries: [{ name: "Backend", status: "running" }] }), run("old", "completed", { result_summary: "<img>", progress: { completed: 3, skipped: 1, total: 4 }, attempt_count: 5, output_summary: { result_count: 3 } })], hasMore: true }, { sessionId: "session", selectedDagId: "old" });
  assert.ok(html.includes("Current stage: Backend"));
  assert.ok(html.includes("3 completed · 1 skipped / 4 steps"));
  assert.ok(html.includes("5 Agent attempts · 3 results"));
  assert.ok(html.includes('data-dag-id="old" aria-current="true"'));
  assert.ok(html.includes("Load more workflows"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<img>"));
});

test("an unstarted proposal is never invented as a workflow run", () => {
  assert.ok(renderSessionWorkflowHistory({}, { sessionId: "session" }).includes("No workflow runs yet"));
});

test("conversation has exactly two compact view tabs and a separate records action", () => {
  const detail = { session: { session_id: "session" }, workflow_runs: [run("weather", "completed", { title: "四城未来7天天气与3日游规划", progress: { completed: 5, total: 5 } })] };
  const proposal = { session_id: "session", proposal_id: "board", status: "review_ready", title: "团队任务看板" };
  const before = JSON.stringify({ detail, proposal });
  const html = renderConversationWorkflowLinks(detail, proposal);
  assert.ok(!html.includes("四城未来7天天气与3日游规划"));
  assert.ok(html.includes('data-action="open-conversation-workflows"'));
  assert.ok(html.includes('class="task-workflow-view-count">2</span>'));
  assert.ok(html.includes("All records"));
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('id="conversation-workflow-tab-conversation" role="tab" aria-selected="true"'));
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
  assert.equal((html.match(/role="tab"/g) || []).length, 2);
  assert.equal((html.match(/aria-controls="conversation-workflow-panel"/g) || []).length, 2);
  assert.equal(JSON.stringify({ detail, proposal }), before);
});

test("browser pages share the workspace tablist with Conversation", () => {
  const detail = { session: { session_id: "session" } };
  const preview = { taskId: "session", previewSessionId: "preview_service", status: "ready", expanded: false, activeTabId: "page", tabs: [{ tab_id: "page", title: "Board" }] };
  const closed = renderConversationWorkflowLinks(detail, null, null, preview);
  assert.match(closed, /id="conversation-workflow-tab-conversation" role="tab" aria-selected="true"/);
  assert.match(closed, /data-action="browser-tab-switch"/);
  const opened = renderConversationWorkflowLinks(detail, null, null, { ...preview, expanded: true });
  assert.match(opened, /id="conversation-workflow-tab-page-page" role="tab" aria-selected="true"/);
  assert.match(opened, /id="conversation-workflow-tab-conversation" role="tab" aria-selected="false"/);
  assert.equal((opened.match(/aria-selected="true"/g) || []).length, 1);
  assert.equal((opened.match(/role="tab"/g) || []).length, 3);
  assert.equal((opened.match(/role="tablist"/g) || []).length, 1);
  assert.doesNotMatch(renderConversationWorkflowLinks(detail, null, null, { ...preview, taskId: "other" }), /browser-tab-switch/);
  assert.doesNotMatch(renderConversationWorkflowLinks(detail, null, null, { ...preview, status: "closed" }), /browser-tab-switch/);
});

test("workflow title picker keeps all loaded options scoped and escaped, with history accessible", () => {
  const detail = { session: { session_id: "session" }, workflow_runs: [run("foreign", "running", { session_id: "other" }), ...Array.from({ length: 5 }, (_, index) => run(`history-${index}`, "completed", { title: "<script>" })), run("active", "running")] };
  const html = renderConversationWorkflowPicker(detail, { session_id: "other", proposal_id: "foreign-plan", status: "review_ready" }, { embedded: true, sessionId: "session", dagId: "active" });
  assert.equal((html.match(/data-conversation-workflow-id=/g) || []).length, 6);
  assert.ok(html.includes('data-dag-id="active"'));
  assert.ok(html.includes('data-action="open-session-workflow-history"'));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("foreign"));
  assert.equal(renderConversationWorkflowLinks(null), "");
  assert.ok(renderConversationWorkflowLinks({ session: { session_id: "session" } }).includes("All records"));
  assert.equal(renderConversationWorkflowPicker(detail), "");
});

test("the workflow view stays selected for executions, plans and history, with precise picker identity", () => {
  const detail = { session: { session_id: "session" }, workflow_runs: Array.from({ length: 5 }, (_, index) => run(`run-${index}`, "completed")) };
  const selection = { embedded: true, sessionId: "session", dagId: "run-0" };
  const html = renderConversationWorkflowLinks(detail, null, selection);
  assert.ok(html.includes('id="conversation-workflow-tab-workflows" role="tab" aria-selected="true"'));
  const picker = renderConversationWorkflowPicker(detail, null, selection);
  assert.equal((picker.match(/data-conversation-workflow-id=/g) || []).length, 5);
  assert.ok(picker.includes('data-conversation-workflow-id="run-0" aria-pressed="true"'));
  const plan = renderConversationWorkflowLinks(detail, null, { embedded: true, sessionId: "session", proposalId: "old-plan" });
  assert.ok(plan.includes('id="conversation-workflow-tab-workflows" role="tab" aria-selected="true"'));
  const history = renderConversationWorkflowLinks(detail, null, { embedded: true, sessionId: "session", historyOnly: true });
  assert.ok(history.includes('id="conversation-workflow-tab-workflows" role="tab" aria-selected="true"'));
  const foreign = renderConversationWorkflowLinks(detail, null, { ...selection, sessionId: "foreign" });
  assert.ok(foreign.includes('id="conversation-workflow-tab-conversation" role="tab" aria-selected="true"'));
});

test("conversation and workflow tabs mount only their selected panel", () => {
  const state = { activeNav: "orchestrator", selectedSessionId: "session" };
  const render = vm.runInNewContext(`${functions.get("renderDesktopCenter").source}; renderDesktopCenter`, {
    state, escapeHtml: value => value, renderOrchestratorWorkbench: () => "conversation-content", renderWorkflowPreviewPanel: () => "workflow-content",
    activeTaskPreview: () => state.browserPreview,
  });
  assert.ok(render().includes('aria-labelledby="conversation-workflow-tab-conversation"'));
  assert.ok(render().includes("conversation-content"));
  state.workflowPreview = { embedded: true, sessionId: "session", dagId: "weather" };
  assert.ok(render().includes('aria-labelledby="conversation-workflow-tab-workflows"'));
  assert.ok(render().includes("workflow-content"));
  assert.ok(!render().includes("conversation-content"));
  state.workflowPreview.sessionId = "other";
  assert.ok(render().includes("conversation-content"));
  state.browserPreview = { expanded: true, activeTabId: "board" };
  assert.ok(render().includes('aria-labelledby="conversation-workflow-tab-page-board"'));
  assert.ok(render().includes("conversation-content"));
});

test("picker preserves a loading plan title, distinguishes not-started plans, and deduplicates compiled executions", () => {
  const detail = { session: { session_id: "session" }, workflow_runs: [run("weather", "completed")] };
  const proposal = { session_id: "session", proposal_id: "board", title: "<Team board>", status: "review_ready", dag_definition: { nodes: [{}, {}] } };
  const selection = { embedded: true, sessionId: "session", proposalId: "board" };
  const html = renderConversationWorkflowPicker(detail, proposal, selection);
  assert.ok(html.includes("&lt;Team board&gt;"));
  assert.ok(html.includes('data-conversation-plan-id="board" aria-pressed="true"'));
  assert.ok(html.includes("Plan · Not started"));
  assert.equal(conversationWorkflowNavigationModel(detail, proposal, selection).count, 2);
  proposal.compiled_agent_dag_id = "weather";
  assert.equal(conversationWorkflowNavigationModel(detail, proposal, selection).count, 1);
  assert.ok(renderConversationWorkflowPicker(detail, proposal, selection).includes("Plan · Started"));
  selection.pickerOpen = true;
  assert.ok(renderConversationWorkflowPicker(detail, proposal, selection).includes('class="conversation-workflow-picker" open'));
  assert.deepEqual(conversationWorkflowNavigationModel(null), { sessionId: "", current: null, runs: [], plans: [], count: 0 });
});

test("compact workflow layout centers shorter columns and keeps every dependency attached without overlaps", () => {
  const nodes = ["one", "two", "three", "four", "summary"].map((id, order) => ({ id, order, width: 216, height: 104 }));
  const edges = nodes.slice(0, 4).map(node => ({ from: node.id, to: "summary" }));
  const before = JSON.stringify({ nodes, edges });
  const layout = buildDagLayout(nodes, edges, { centerColumns: true, rowGap: 24 });
  const summary = layout.nodes.find(node => node.id === "summary");
  assert.equal(summary.y + summary.height / 2, (layout.nodes[0].y + layout.nodes[3].y + 104) / 2);
  assert.deepEqual(findDagLayoutOverlaps(layout), []);
  assert.ok(layout.edges.every(edge => edge.toY === summary.y + summary.height / 2));
  const original = buildDagLayout(nodes, edges);
  assert.equal(original.nodes[0].y, original.nodes[4].y);
  assert.equal(JSON.stringify({ nodes, edges }), before);
});

test("Workflows opens remembered session selection, then ongoing run, then plan, and never starts execution", () => {
  const calls = [];
  const state = { selectedSessionId: "session", ui: {}, planner: {}, workspaceDetail: { session: { session_id: "session" }, workflow_runs: [run("old", "completed"), run("active", "running")] } };
  const open = vm.runInNewContext(`${functions.get("openConversationWorkflows").source}; openConversationWorkflows`, {
    state, conversationWorkflowNavigationModel,
    openTaskWorkflowProgress: (...args) => calls.push(["run", ...args]), openProposalWorkflowPreview: (...args) => calls.push(["plan", ...args]), openSessionWorkflowHistory: (...args) => calls.push(["history", ...args]),
  });
  open();
  assert.deepEqual(calls.pop(), ["run", "session", "active"]);
  state.ui.conversationWorkflowSelections = { session: { proposalId: "chosen" }, other: { dagId: "foreign" } };
  open();
  assert.deepEqual(calls.pop(), ["plan", "session", "chosen"]);
  state.ui.conversationWorkflowSelections.session = { dagId: "old" };
  open();
  assert.deepEqual(calls.pop(), ["run", "session", "old"]);
  state.ui.conversationWorkflowSelections = {};
  state.workspaceDetail.workflow_runs = [];
  state.planner.activeProposal = { session_id: "session", proposal_id: "pending", status: "review_ready" };
  open();
  assert.deepEqual(calls.pop(), ["plan", "session", "pending"]);
  state.planner.activeProposal = null;
  open();
  assert.deepEqual(calls.pop(), ["history", "session"]);
  state.workflowPreview = { embedded: true, sessionId: "session" };
  open();
  assert.equal(calls.length, 0);
});

test("history cards show human-readable summaries instead of internal decision JSON", () => {
  const html = renderSessionWorkflowHistory({ items: [
    run("review", "waiting_human", { result_summary: '{"approved":true,"revision_node_ids":[]}', objective: "Develop the requested feature" }),
    run("done", "completed", { result_summary: '{"verdict":"accepted","summary":"Report delivered"}' }),
  ] }, { sessionId: "session" });
  assert.ok(html.includes("Develop the requested feature"));
  assert.ok(html.includes("Report delivered"));
  assert.ok(!html.includes("revision_node_ids"));
  assert.ok(!html.includes("verdict"));
});

test("historical Agent inspection uses its own run without modifying live conversation progress", () => {
  const live = { session: { session_id: "session" }, agent_dag: { dag_id: "live" }, agent_delegations: [] };
  const runtime = { dag: { dag_id: "old", session_id: "session", nodes: [{ node_id: "node", task_id: "task", status: "completed", binding_snapshot: { model: "frozen" } }] },
    tasks: [{ task_id: "task", assigned_agent_run_id: "exact" }], agent_runs: [{ workflow_run_id: "old", node_run_id: "node", agent_run_id: "exact", session_id: "child" }, { workflow_run_id: "other", node_run_id: "node", agent_run_id: "wrong" }] };
  const inspection = workflowInspectionWorkspace(live, runtime);
  assert.equal(inspection.agent_dag.dag_id, "old");
  assert.equal(inspection.agent_delegations[0].agent_run_id, "exact");
  assert.equal(inspection.agent_delegations[0].model, "frozen");
  assert.equal(live.agent_dag.dag_id, "live");
  assert.equal(live.agent_delegations.length, 0);
  assert.equal(workflowInspectionWorkspace(live, { dag: { session_id: "foreign" } }), live);
});

function loader(request) {
  const selection = { sessionId: "session", historyOnly: true };
  const state = { activeNav: "templates", workflowPreview: selection };
  const load = vm.runInNewContext(`${functions.get("loadSessionWorkflowHistory").source}; loadSessionWorkflowHistory`, {
    state, request, encodeURIComponent, refreshWorkflowPreviewSurface: () => {}, scheduleWorkflowPreviewPolling: () => {},
  });
  return { state, selection, load };
}

test("pagination deduplicates runs and background refresh keeps older loaded history", async () => {
  const calls = [];
  const h = loader(async path => { calls.push(path); return calls.length === 1 ? { items: [run("active", "running")], has_more: true, next_before: "cursor" } :
    calls.length === 2 ? { items: [run("old", "completed")], has_more: false, next_before: null } : { items: [run("active", "completed")], has_more: true, next_before: "cursor" }; });
  await h.load();
  await h.load({ more: true });
  await h.load();
  assert.equal(h.selection.history.items.length, 2);
  assert.equal(h.selection.history.items.find(item => item.workflow_run_id === "active").status, "completed");
  assert.equal(h.selection.history.hasMore, false);
  assert.ok(calls[1].endsWith("&before=cursor"));
});

test("cross-session results and stale responses are rejected and errors keep the last list", async () => {
  const h = loader(async () => ({ items: [run("valid", "completed"), run("foreign", "running", { session_id: "other" })] }));
  await h.load();
  assert.equal(h.selection.history.items.length, 1);
  let resolve;
  const pending = loader(() => new Promise(done => { resolve = done; }));
  const loading = pending.load();
  pending.state.workflowPreview = null;
  resolve({ items: [run("old", "completed")] });
  await loading;
  assert.equal(pending.selection.history.items.length, 0);
  const failed = loader(async () => { throw Error("Offline"); });
  failed.selection.history = { items: [run("saved", "completed")] };
  await failed.load();
  assert.equal(failed.selection.history.items.length, 1);
  assert.equal(failed.selection.history.error, "Offline");
});
