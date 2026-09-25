import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { agentDagGateResolutionPayload } from "../src/task-workspace-model.js";

const testRoot = path.dirname(fileURLToPath(import.meta.url));
const appSource = fs.readFileSync(path.join(testRoot, "..", "src", "app.js"), "utf8");
const agentInspectionViewSource = fs.readFileSync(path.join(testRoot, "..", "src", "agent-inspection-view.js"), "utf8");

test("Task Agent DAG gate resolve is idempotent per Gate ID and survives redraws", () => {
  const handler = appSource.match(/async function resolveTaskAgentDagGate\(dagId, gateIdList, decision = "continue"\) \{([\s\S]*?)\n\}\n\nasync function resumeLatestTaskInstruction/u)?.[1] || "";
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
    },
  }]);
  assert.equal(state.notice, "Abandon request submitted. My Mate will try to resume the workflow.");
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
  assert.match(html, /no verifiable result\. Abandon it to let My Mate try to resume the workflow\./);
  assert.match(html, /data-decision="abandon"/);
  assert.match(html, /Abandon previous attempt/);
  assert.doesNotMatch(html, /data-agent-gate-response="gate-receipt"/);
  assert.doesNotMatch(html, /data-approved="false"/);
});

test("full DAG submit keeps the explicit abandon decision above any stale response field", async () => {
  const requests = [];
  const state = createStudioState({ agentOrchestration: { detail: null, saving: false, error: null } });
  const harness = createAppRenderHarness({
    functions: ["resolveAgentDagGateFromStudio"],
    exclude: ["render", "request", "refreshAgentOrchestration"],
    globals: {
      CSS: { escape: (value) => value },
      document: { querySelector: () => ({ value: '{"decision":"continue"}' }) },
      render: () => {},
      request: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); },
      refreshAgentOrchestration: async () => {},
    },
    state,
  });

  await harness.fns.resolveAgentDagGateFromStudio("dag-receipt", "gate-receipt", true, "abandon");

  assert.deepEqual(requests, [{
    url: "/api/agent-dags/dag-receipt/gates/gate-receipt/resolve",
    body: { approved: true, response: { decision: "abandon" } },
  }]);
});
