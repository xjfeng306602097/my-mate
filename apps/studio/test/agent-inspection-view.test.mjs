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
  assert.match(html, /Agent updates/);
  assert.match(html, /I checked the backend entry point\./);
  assert.match(html, /Checkpoint saved\./);
  assert.match(html, /Commands and tools/);
  assert.match(html, /workspace_read_text/);
  assert.match(html, /Read the server entry point\./);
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

test("Agent inspection keeps the final structured result in Outputs instead of duplicating it", () => {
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
      conversation: [{ role: "agent", source: "event", text: "{\"verdict\":\"accepted\"}" }],
      result: { text: "{\"verdict\":\"accepted\"}", structured: { verdict: "accepted" } },
    },
    { status: "ready" },
  );

  assert.equal((html.match(/data-agent-conversation-transcript/g) || []).length, 1);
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
