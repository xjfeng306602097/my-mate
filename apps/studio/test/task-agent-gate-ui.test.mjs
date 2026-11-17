import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAppRenderHarness, createStudioState, indexAppFunctions } from "./helpers/app-render-harness.mjs";
import { agentDagGateResolutionPayload } from "../src/task-workspace-model.js";
import { renderWorkflowGate } from "../src/workflow-gate-view.js";

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const appSource = fs.readFileSync(path.join(testRoot, "..", "src", "app.js"), "utf8");
const agentInspectionViewSource = fs.readFileSync(path.join(testRoot, "..", "src", "agent-inspection-view.js"), "utf8");

test("reviewing a blocked child task opens its owner's actionable decision panel", async () => {
  const events = [];
  const state = createStudioState({ workspaceDetail: { session: { session_id: "child", metadata: { parent_session_id: "owner" } } } });
  const harness = createAppRenderHarness({ functions: ["reviewTaskConversation"],
    exclude: ["openSessionFromCommand", "openTaskActivityRail", "render"], state, globals: {
      openSessionFromCommand: async (nav, id) => { events.push([nav, id]); },
      openTaskActivityRail: () => { events.push("decision panel"); },
      render: () => { events.push("redraw only"); },
    },
  });
  await harness.fns.reviewTaskConversation();
  assert.deepEqual(events, [["orchestrator", "owner"], "decision panel"]);
  const inboxHandler = appSource.slice(appSource.indexOf('if (action === "open-task-inbox")'), appSource.indexOf('if (action === "review-task-generated-files")'));
  assert.match(inboxHandler, /parent_session_id\) void reviewTaskConversation\(\)/u);
  assert.match(inboxHandler, /else switchDesktopNav\("inbox"\)/u);
});

test("Task Agent DAG gate resolve is idempotent per Gate ID and survives redraws", () => {
  const handler = indexAppFunctions(appSource).get("resolveTaskAgentDagGate")?.source || "";
  assert.ok(handler, "resolveTaskAgentDagGate body not found");
  // A redraw swaps the button mid-submit, so the resolve must be guarded by a
  // per-Gate-ID in-flight flag instead of trusting the DOM.
  assert.match(handler, /if \(isActionLoading\("resolve-task-agent-dag-gate", gateId\)\) return;/u);
  assert.match(handler, /setActionLoading\("resolve-task-agent-dag-gate", gateId, true\)/u);
  assert.match(handler, /setActionLoading\("resolve-task-agent-dag-gate", gateId, false\)/u);
});

test("Task Agent DAG gate controls render a per-Gate-ID resolving state", () => {
  const render = agentInspectionViewSource.match(/function renderPendingGate\(detail, nodeId\) \{([\s\S]*?)\n\s*\}\n\n\s*function renderSummaryPanel/u)?.[1] || "";
  assert.ok(render, "renderPendingGate body not found");
  // The button's disabled / "Submitting..." state is driven by the Gate ID so
  // a re-render keeps the correct in-flight presentation rather than resetting
  // to an enabled "Approve" button.
  assert.match(render, /const resolving = isActionLoading\("resolve-task-agent-dag-gate", gate\.gate_id\)/u);
  assert.match(render, /\$\{resolving \|\| getPlanning\(\) \? "disabled" : ""\}/u);
  assert.match(render, /resolving \? "Submitting\.\.\."/u);
});

test("Task Agent DAG gates explain the actual blocker instead of using one generic waiting label", () => {
  assert.match(agentInspectionViewSource, /function pendingGatePresentation\(gate = \{\}\)/u);
  assert.match(agentInspectionViewSource, /Provider setup required/u);
  assert.match(agentInspectionViewSource, /Workspace runtime unavailable/u);
  assert.match(agentInspectionViewSource, /Desktop authorization required/u);
  assert.match(agentInspectionViewSource, /Verification required/u);
  assert.match(agentInspectionViewSource, /presentation\.badge/u);
});

test("task gate submit sends a dispatch receipt abandon decision without wrapping typed JSON", async () => {
  const requests = [];
  const state = createStudioState({
    selectedSessionId: "session-receipt",
    workspaceDetail: {
      session: { session_id: "session-receipt" },
      agent_dag_gates: [{ gate_id: "gate-receipt", category: "dispatch_receipt", gate_type: "input" }],
    },
  });
  const harness = createAppRenderHarness({
    functions: ["resolveTaskAgentDagGate"],
    exclude: ["isActionLoading", "setActionLoading", "render", "request", "loadSessionWorkspace", "loadSessions", "loadInbox"],
    globals: {
      agentDagGateResolutionPayload,
      CSS: { escape: (value) => value },
      document: {
        querySelectorAll: () => [{ value: '{"decision":"continue"}' }],
      },
      isActionLoading: () => false,
      setActionLoading: () => {},
      render: () => {},
      request: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); },
      loadSessionWorkspace: async () => {},
      loadSessions: async () => {},
      loadInbox: async () => {},
    },
    state,
  });

  await harness.fns.resolveTaskAgentDagGate("dag-receipt", "gate-receipt", "abandon");

  assert.deepEqual(requests, [{
    url: "/api/agent-dags/dag-receipt/gates/gate-receipt/resolve",
    body: {
      approved: true,
      response: { source: "task_agent_drawer", approval: true, decision: "abandon" },
      resume: true,
    },
  }]);
  assert.equal(state.notice, "Abandon request submitted. My Mate will try to resume the workflow.");
});

test("task input gates submit declared fields, reject blank input, and preserve the draft", async () => {
  const requests = [];
  const field = { dataset: { gateId: "gate-time", gateField: "maintenance_window" }, value: "" };
  const gate = { gate_id: "gate-time", gate_type: "input", input_schema: { type: "object",
    properties: { maintenance_window: { type: "string", minLength: 1, pattern: "\\S" } }, required: ["maintenance_window"] } };
  const state = createStudioState({ selectedSessionId: "session-time", workspaceDetail: {
    session: { session_id: "session-time" }, agent_dag_gates: [gate],
  } });
  const harness = createAppRenderHarness({ functions: ["resolveTaskAgentDagGate"],
    exclude: ["isActionLoading", "setActionLoading", "render", "request", "loadSessionWorkspace", "loadSessions", "loadInbox"],
    globals: { agentDagGateResolutionPayload, CSS: { escape: value => value },
      document: { querySelectorAll: selector => selector.startsWith("[data-gate-id=") ? [field] : [] },
      isActionLoading: () => false, setActionLoading: () => {}, render: () => {},
      request: async (_url, options) => { requests.push(JSON.parse(options.body)); },
      loadSessionWorkspace: async () => {}, loadSessions: async () => {}, loadInbox: async () => {},
    }, state });
  await harness.fns.resolveTaskAgentDagGate("dag-time", "gate-time");
  assert.equal(requests.length, 0);
  assert.match(state.error, /required/u);
  field.value = "   ";
  await harness.fns.resolveTaskAgentDagGate("dag-time", "gate-time");
  assert.equal(requests.length, 0);
  assert.equal(state.agentOrchestration.gateDrafts[gate.gate_id].fields.maintenance_window, "   ");
  field.value = "2026年11月8日 22:10–22:25（北京时间）";
  const html = renderWorkflowGate(gate, { dag_id: "dag-time", nodes: [] }, {
    escapeHtml: value => String(value ?? ""), taskControls: true,
    drafts: { [gate.gate_id]: { fields: { maintenance_window: field.value } } },
  });
  assert.match(html, /data-gate-field="maintenance_window"/u);
  assert.match(html, /data-action="resolve-task-agent-dag-gate"/u);
  assert.ok(html.includes(field.value));
  await harness.fns.resolveTaskAgentDagGate("dag-time", "gate-time");
  assert.deepEqual(requests, [{ approved: true, response: { maintenance_window: field.value }, resume: true }]);
});

test("full DAG view gives a dispatch receipt one explicit abandon action", () => {
  const dag = {
    dag_id: "dag-receipt",
    title: "Receipt recovery",
    objective: "Recover the prior attempt.",
    status: "waiting_human",
    state_revision: 1,
    nodes: [],
    state: {},
  };
  const harness = createAppRenderHarness({
    functions: ["renderAgentRuns"],
    exclude: ["renderAgentDagCheckpointPanel", "renderAgentDagEvidencePanel"],
    globals: {
      escapeHtml: (value) => String(value ?? ""),
      formatTokenCount: (value) => String(value ?? 0),
      renderAgentDagCheckpointPanel: () => "",
      renderAgentDagEvidencePanel: () => "",
    },
    state: createStudioState({
      agentOrchestration: {
        detail: {
          dag,
          tasks: [],
          agent_runs: [],
          messages: [],
          gates: [{
            gate_id: "gate-receipt",
            node_id: "worker",
            status: "pending",
            gate_type: "input",
            category: "dispatch_receipt",
            prompt: "Inspect or abandon.",
          }],
        },
        dags: [dag],
        selectedDagId: dag.dag_id,
        stateEdits: [],
        events: [],
        saving: false,
      },
    }),
  });

  const html = harness.fns.renderAgentRuns();
  assert.match(html, /Previous attempt needs review/);
  assert.match(html, /outcome is unknown/);
  assert.match(html, /do not repeat an external action blindly/);
  assert.match(html, /data-decision="abandon"/);
  assert.match(html, /Abandon previous attempt/);
  assert.doesNotMatch(html, /data-agent-gate-response="gate-receipt"/);
  assert.doesNotMatch(html, /data-approved="false"/);
});

test("full DAG submit keeps the explicit abandon decision above any stale response field", async () => {
  const requests = [];
  const state = createStudioState({ agentOrchestration: { detail: { gates: [{ gate_id: "gate-receipt", gate_type: "input", category: "dispatch_receipt" }] }, saving: false, error: null } });
  const harness = createAppRenderHarness({
    functions: ["resolveAgentDagGateFromStudio"],
    exclude: ["render", "request", "refreshAgentOrchestration"],
    globals: {
      CSS: { escape: (value) => value },
      document: { querySelectorAll: () => [{ dataset: { agentGateResponse: "gate-receipt" }, value: '{"decision":"continue"}' }] },
      render: () => {},
      request: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); },
      refreshAgentOrchestration: async () => {},
    },
    state,
  });

  await harness.fns.resolveAgentDagGateFromStudio("dag-receipt", "gate-receipt", true, "abandon");

  assert.deepEqual(requests, [{
    url: "/api/agent-dags/dag-receipt/gates/gate-receipt/resolve",
    body: { approved: true, response: { decision: "abandon" }, resume: true },
  }]);
});

test("runtime_budget gate renders per-option buttons and sends the documented bodies", async () => {
  const { createAgentInspectionView } = await import("../src/agent-inspection-view.js");
  const gate = (options, partial) => ({ gate_id: "g1", dag_id: "dag1", node_id: "bj", status: "pending", category: "runtime_budget", gate_type: "input",
    input_schema: { properties: { decision: { enum: options } }, runtime_budget: { budget_seconds: 1800, used_seconds: 1800, partial_available: partial, options, default_extend_seconds: 600 } } });
  const view = createAgentInspectionView({ isActionLoading: () => false, getPlanning: () => false, getGateDrafts: () => ({}) });
  const detail = (g) => ({ agent_dag: { dag_id: "dag1", nodes: [{ node_id: "bj", name: "北京" }] }, agent_dag_gates: [g] });
  const full = view.renderPendingTaskAgentDagGate(detail(gate(["extend", "accept_partial", "retry"], true)), "bj");
  assert.match(full, /北京/);
  assert.match(full, /已用 <b>30:00<\/b> \/ 预算 <b>30:00<\/b>/u);
  for (const decision of ["extend", "accept_partial", "retry", "stop"]) assert.ok(full.includes(`data-decision="${decision}"`), decision);
  assert.match(full, /延长 10 分钟继续/u);
  assert.match(full, /接受部分结果/u);
  const noPartial = view.renderPendingTaskAgentDagGate(detail(gate(["extend", "retry"], false)), "bj");
  assert.ok(!noPartial.includes('data-decision="accept_partial"'));
  assert.match(noPartial, /还没有可用的部分结果/u);

  const requests = [];
  const g = gate(["extend", "accept_partial", "retry"], true);
  const state = createStudioState({ selectedSessionId: "s", workspaceDetail: { session: { session_id: "s" }, agent_dag_gates: [g] } });
  const harness = createAppRenderHarness({ functions: ["resolveTaskAgentDagGate"],
    exclude: ["isActionLoading", "setActionLoading", "render", "request", "loadSessionWorkspace", "loadSessions", "loadInbox"],
    globals: { agentDagGateResolutionPayload, CSS: { escape: (v) => v }, confirm: () => true,
      document: { querySelectorAll: () => [], querySelector: () => ({ value: "1200" }) },
      isActionLoading: () => false, setActionLoading: () => {}, render: () => {},
      request: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); },
      loadSessionWorkspace: async () => {}, loadSessions: async () => {}, loadInbox: async () => {} }, state });
  for (const decision of ["extend", "accept_partial", "retry", "stop"]) await harness.fns.resolveTaskAgentDagGate("dag1", "g1", decision);
  const url = "/api/agent-dags/dag1/gates/g1/resolve";
  assert.deepEqual(requests, [
    { url, body: { approved: true, response: { decision: "extend", extend_seconds: 1200 }, resume: true } },
    { url, body: { approved: true, response: { decision: "accept_partial" }, resume: true } },
    { url, body: { approved: true, response: { decision: "retry" }, resume: true } },
    { url, body: { approved: false, resume: true } },
  ]);
});
