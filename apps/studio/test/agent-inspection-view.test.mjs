import assert from "node:assert/strict";
import test from "node:test";

import { createAgentInspectionView } from "../src/agent-inspection-view.js";

function createView() {
  return createAgentInspectionView({
    agentStepInspectionPresentation: () => ({ label: "Agent details", detail: "No details yet." }),
    cachedConversationHistoryTimeline: () => ({ turns: [] }),
    renderConversationTurnTimelineBlock: () => "",
  });
}

test("execution-contract receipts distinguish independent review without changing acceptance status", () => {
  const item = { latest_result_id: "result-worker", acceptance_result: { status: "verified", evidence: {
    verification_scope: "execution_contract", independent_review: false,
  } } };
  const view = createView();
  const html = view.renderAgentStepReceipt(item);
  assert.match(html, /badge success">Execution contract checked/);
  assert.match(html, /facts have not been independently reviewed/);
  assert.equal(item.acceptance_result.status, "verified");
  for (const evidence of [{}, { independent_review: true }, { verification_scope: "execution_contract", independent_review: true }]) {
    const reviewer = view.renderAgentStepReceipt({ ...item, acceptance_result: { status: "verified", evidence } });
    assert.match(reviewer, /badge success">verified/);
    assert.doesNotMatch(reviewer, /not been independently reviewed/);
  }
  for (const status of ["rejected", "pending"]) {
    const receipt = view.renderAgentStepReceipt({ ...item, acceptance_result: { ...item.acceptance_result, status } });
    assert.doesNotMatch(receipt, /Execution contract checked/);
    assert.match(receipt, new RegExp(`>${status}</span>`));
  }
});

test("live inspection refresh updates the stream state without shadowing its helper", () => {
  const streamElement = {};
  const drawer = { querySelector: (selector) => selector === "[data-agent-event-stream-state]" ? streamElement : null,
    removeAttribute: () => {} };
  const view = createAgentInspectionView({
    resolveAgentDelegationForNode: () => ({ status: "completed", messages: [] }),
    effectiveAgentDelegationForInspection: (item) => item,
  });
  view.refreshAgentDelegationLiveSurface({ querySelector: () => drawer }, {}, {
    dagId: "dag-1", nodeId: "node-1", tab: "activity", streamStatus: "failed", streamError: "Connection lost",
  });
  assert.equal(streamElement.className, "agent-event-stream-state failed");
  assert.equal(streamElement.title, "Connection lost");
  assert.ok(streamElement.textContent);
});

test("Agent inspection Conversation includes safe work updates and tool details", () => {
  const view = createView();
  const html = view.renderAgentConversationPanel(
    {
      agent_name: "Backend Agent",
      status: "completed",
      inspection_loaded: true,
      messages: [],
      actions: [{
        action_id: "action-1",
        tool_name: "workspace_read_text",
        status: "succeeded",
        arguments: { path: "src/server.ts" },
        result: { summary: "Read the server entry point." },
      }],
      events: [
        { sequence: 1, type: "agent.message.delta", payload: { text: "I checked the backend entry point." } },
        { sequence: 2, type: "agent.progress", summary: "Checkpoint saved." },
      ],
    },
    {
      assignment: "Inspect the backend.",
      conversation: [
        { role: "agent", source: "event", text: "I checked the backend entry point." },
        { role: "agent", source: "progress", text: "Checkpoint saved." },
      ],
      result: null,
    },
    { status: "ready" },
  );

  assert.match(html, /data-agent-conversation-transcript/);
  assert.match(html, /Conversation/);
  assert.match(html, /I checked the backend entry point\./);
  assert.match(html, /Checkpoint saved\./);
  assert.match(html, /Commands and tools/);
  assert.match(html, /workspace_read_text/);
  assert.match(html, /Read the server entry point\./);
  assert.equal((html.match(/I checked the backend entry point\./g) || []).length, 1);
});

test("Agent inspection renders a safe reasoning progress summary without raw reasoning text", () => {
  const view = createView();
  const html = view.renderAgentActivityTimeline({
    status: "completed",
    events: [{
      sequence: 1,
      type: "agent.reasoning.delta",
      summary: "Checking the workspace structure.",
      payload: { progress: "Checking the workspace structure.", text: "private chain of thought" },
    }],
  });

  assert.match(html, /Thinking progress/);
  assert.match(html, /Checking the workspace structure/);
  assert.doesNotMatch(html, /private chain of thought/);
});

test("Agent inspection keeps a readable final reply in Conversation", () => {
  const view = createView();
  const html = view.renderAgentConversationPanel(
    {
      agent_name: "Backend Agent",
      status: "completed",
      inspection_loaded: true,
      messages: [],
      actions: [],
      events: [{ sequence: 1, type: "agent.message.completed", payload: { text: "{\"verdict\":\"accepted\"}" } }],
    },
    {
      assignment: "Review the backend.",
      conversation: [{ role: "agent", source: "event", final: true, text: "{\"verdict\":\"accepted\"}", structured: { verdict: "accepted" } }],
      result: { text: "{\"verdict\":\"accepted\"}", structured: { verdict: "accepted" } },
    },
    { status: "ready" },
  );

  assert.equal((html.match(/data-agent-conversation-transcript/g) || []).length, 1);
  assert.match(html, /Final reply/);
  assert.match(html, /<dt>Verdict<\/dt>/);
  assert.doesNotMatch(html, /\{&quot;verdict&quot;:&quot;accepted&quot;\}/);
});

test("dispatch receipt inspection exposes only the explicit abandon recovery action", () => {
  const view = createView();
  const html = view.renderPendingTaskAgentDagGate({
    agent_dag: { dag_id: "dag-receipt" },
    agent_dag_gates: [{
      gate_id: "gate-receipt",
      dag_id: "dag-receipt",
      node_id: "worker",
      status: "pending",
      gate_type: "input",
      category: "dispatch_receipt",
      prompt: "Inspect or abandon the previous attempt.",
    }],
  }, "worker");

  assert.match(html, /Previous attempt needs review/);
  assert.match(html, /no verifiable result\. Abandon it to let My Mate try to resume the workflow\./);
  assert.match(html, /data-decision="abandon"/);
  assert.match(html, /Abandon previous attempt/);
  assert.doesNotMatch(html, /data-task-gate-response=/);
  assert.doesNotMatch(html, /data-decision="(?:continue|stop)"/);
});

test("artifact authorization presents the saved report and its specific recovery action", () => {
  const html = createView().renderPendingTaskAgentDagGate({ agent_dag: { dag_id: "pdf-dag" }, agent_dag_gates: [{
    gate_id: "pdf-gate", dag_id: "pdf-dag", node_id: "pdf-node", status: "pending", gate_type: "input",
    category: "artifact_authorization", prompt: "The prepared report is saved.",
  }] }, "pdf-node");
  assert.match(html, /File generation is waiting for authorization/);
  assert.match(html, /Prepared report saved/);
  assert.match(html, /Generate saved report/);
  assert.doesNotMatch(html, /Verification required/);
});

test("Agent inspection presents work state before technical stream details without hiding task actions", () => {
  const view = createView();
  const html = view.renderAgentDelegationConversationModal({
    session: { session_id: "session-1" },
    agent_delegations: [{
      dag_id: "dag-1",
      node_id: "node-1",
      role_label: "Research agent",
      agent_name: "Researcher",
      model: "deepseek-flash",
      objective: "Compare recovery designs.",
      status: "running",
      messages: [],
      actions: [],
      artifacts: [],
    }],
  }, {
    sessionId: "session-1",
    dagId: "dag-1",
    nodeId: "node-1",
    tab: "conversation",
  });

  assert.match(html, /task-start-kicker">Agent details/);
  assert.match(html, /agent-drawer-context/);
  assert.match(html, /agent-delegation-current-work/);
  assert.match(html, /data-action="close-agent-delegation-conversation"/);
  assert.match(html, /data-action="select-agent-delegation-tab" data-tab="outputs"/);
});

test("historical inspection uses the canonical result_output and keeps the prose reply in Conversation", () => {
  const html = createView().renderAgentDelegationConversationModal({ session: { session_id: "parent" }, agent_delegations: [{
    dag_id: "dag", node_id: "node", node_name: "Worker", status: "completed", objective: "Inspect inputs.",
    messages: [], actions: [], events: [], latest_summary: "The checks are complete.",
    result_output: { facts: ["Verified result"], session_id: "wire-only" },
  }] }, { sessionId: "parent", dagId: "dag", nodeId: "node", tab: "conversation", status: "ready" });
  const transcript = html.slice(html.indexOf('data-agent-conversation-transcript'), html.indexOf('agent-conversation-process'));
  assert.match(transcript, /Final reply/);
  assert.match(transcript, /The checks are complete\./);
  assert.match(transcript, /Verified result/);
  assert.doesNotMatch(transcript, /wire-only/);
});

import { agentRunLiveStatus, formatClock } from "../src/agent-run-live-status.js";

const ev = (sequence, type, at, payload = {}) => ({ sequence, type, created_at: new Date(at).toISOString(), payload });
const T0 = Date.parse("2026-01-01T00:00:00Z");

test("live status reports the running tool by name", () => {
  const status = agentRunLiveStatus({ status: "running", run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800,
    events: [ev(1, "tool.started", T0 + 1000, { action_id: "a", tool_name: "web_fetch" })] }, T0 + 60_000);
  assert.equal(status.phase, "tool");
  assert.match(status.phaseLabel, /调用工具 web_fetch…/);
  assert.equal(status.budgetLabel, "01:00 / 30:00");
  assert.equal(status.budgetTone, "info");
});

test("reasoning after the last completed tool is thinking, with time since tool activity", () => {
  const status = agentRunLiveStatus({ status: "running", run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800,
    events: [ev(1, "tool.started", T0, { action_id: "a", tool_name: "web_fetch" }), ev(2, "tool.completed", T0 + 5000, { action_id: "a", tool_name: "web_fetch" }),
      ev(3, "agent.reasoning.delta", T0 + 6000)] }, T0 + 11 * 60_000 + 5000);
  assert.equal(status.phase, "thinking");
  assert.equal(status.sinceToolLabel, "11:00");
});

test("message deltas mean writing; pending approval wins", () => {
  assert.equal(agentRunLiveStatus({ events: [ev(1, "agent.reasoning.delta", T0), ev(2, "agent.message.delta", T0)] }, T0).phase, "writing");
  assert.equal(agentRunLiveStatus({ events: [ev(1, "tool.waiting_approval", T0, { action_id: "x", tool_name: "shell" })] }, T0).phase, "waiting_approval");
});

test("budget tone warns at 80% and turns danger near 100%", () => {
  const base = { run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800, events: [] };
  assert.equal(agentRunLiveStatus(base, T0 + 1440_000).budgetTone, "warn");
  assert.equal(agentRunLiveStatus(base, T0 + 1750_000).budgetTone, "danger");
  assert.equal(formatClock(3725), "1:02:05");
});

test("live status strip renders only while running", async () => {
  const { renderAgentRunLiveStatus } = await import("../src/agent-run-live-status.js");
  const item = { status: "running", run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800, events: [] };
  const html = renderAgentRunLiveStatus(item, { now: T0 + 1500_000 });
  assert.match(html, /25:00 \/ 30:00/);
  assert.match(html, /data-agent-budget-tone="warn"/);
  assert.match(renderAgentRunLiveStatus({ ...item, status: "completed" }, { now: T0 }), /hidden/);
});

test("finalizing progress takes precedence and keeps timers and a reason", () => {
  const item = { status: "running", run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800,
    events: [ev(1, "tool.started", T0, { action_id: "a", tool_name: "web_fetch" }),
      ev(2, "agent.progress", T0 + 1000, { phase: "finalizing", reason: "runtime_soft_deadline", trigger: "between_rounds", remaining_seconds: 120 })] };
  const status = agentRunLiveStatus(item, T0 + 1500_000);
  assert.equal(status.phase, "finalizing");
  assert.match(status.phaseLabel, /收尾中/);
  assert.match(status.phaseReason, /接近运行预算/);
  assert.equal(status.budgetLabel, "25:00 / 30:00");
});

test("paused budget shows a decision state instead of the running strip", async () => {
  const { renderAgentRunLiveStatus } = await import("../src/agent-run-live-status.js");
  const events = [ev(1, "agent.progress", T0, { phase: "finalizing" }),
    ev(2, "agent.progress", T0 + 1000, { phase: "runtime_budget_paused", gate_id: "g", error_code: "agent_task_runtime_budget", budget_seconds: 1800 })];
  const item = { status: "waiting_human", run_started_at: new Date(T0).toISOString(), runtime_budget_seconds: 1800, events };
  const html = renderAgentRunLiveStatus(item, { now: T0 + 1800_000 });
  assert.match(html, /运行预算已用完，等待你的决定/);
  assert.match(html, /data-phase="paused"/);
  assert.doesNotMatch(html, /data-agent-budget-tone/);
  assert.match(renderAgentRunLiveStatus({ ...item, status: "running" }, { now: T0 + 1800_000 }), /收尾中|思考中|启动中/);
  assert.match(renderAgentRunLiveStatus({ ...item, status: "completed" }, { now: T0 }), /hidden/);
});
