import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import {
  buildConversationExecutionCards,
  effectiveAgentDelegationForInspection,
  resolveAgentDelegationForNode,
} from "../src/task-workspace-model.js";

function delegationDetail() {
  return {
    agent_dag: {
      dag_id: "dag-parent",
      nodes: [
        { node_id: "domestic", kind: "agent_task", name: "Domestic research", status: "completed" },
        { node_id: "international", kind: "agent_task", name: "International research", status: "completed" },
        { node_id: "learning", kind: "agent_task", name: "Learning UX research", status: "completed" },
      ],
    },
    // Keep the snapshots out of node order so a renderer that accidentally
    // relies on array position will expose the wrong Agent identity.
    agent_delegations: [
      {
        dag_id: "dag-parent",
        node_id: "international",
        agent_name: "International Researcher",
        objective: "Compare international picture-book apps.",
        child_session_id: "session-international",
        agent_run_id: "run-international",
        status: "completed",
      },
      {
        dag_id: "dag-parent",
        node_id: "learning",
        agent_name: "Learning UX Researcher",
        objective: "Review reading and learning UX patterns.",
        child_session_id: "session-learning",
        agent_run_id: "run-learning",
        status: "completed",
      },
      {
        dag_id: "dag-parent",
        node_id: "domestic",
        agent_name: "Domestic Researcher",
        objective: "Compare domestic picture-book apps.",
        child_session_id: "session-domestic",
        agent_run_id: "run-domestic",
        status: "completed",
      },
    ],
  };
}

test("rendered execution cards preserve each DAG and node identity", () => {
  const detail = delegationDetail();
  const state = createStudioState({ workspaceDetail: detail });
  const harness = createAppRenderHarness({
    functions: ["renderConversationExecutionCards"],
    globals: { buildConversationExecutionCards },
    state,
  });

  const html = harness.fns.renderConversationExecutionCards(detail);
  assert.match(html, /data-dag-id="dag-parent" data-node-id="domestic"[^>]*>[\s\S]*?Domestic research[\s\S]*?Domestic Researcher/);
  assert.match(html, /data-dag-id="dag-parent" data-node-id="international"[^>]*>[\s\S]*?International research[\s\S]*?International Researcher/);
  assert.match(html, /data-dag-id="dag-parent" data-node-id="learning"[^>]*>[\s\S]*?Learning UX research[\s\S]*?Learning UX Researcher/);
});

test("the Agent drawer is rendered from the selected DAG-node pair", () => {
  const detail = delegationDetail();
  const state = createStudioState({
    workspaceDetail: detail,
    ui: {
      agentDelegationDagId: "dag-parent",
      agentDelegationNodeId: "learning",
      agentDelegationTab: "conversation",
    },
  });
  const harness = createAppRenderHarness({
    functions: ["renderAgentDelegationConversationModal"],
    exclude: ["renderAgentConversationPanel", "renderAgentOutputsPanel", "renderAgentDelegationRunState"],
    globals: {
      resolveAgentDelegationForNode,
      effectiveAgentDelegationForInspection,
      buildSubAgentConversationPresentation: () => ({}),
      agentStepInspectionPresentation: () => ({ detail: "Agent details" }),
      renderAgentConversationPanel: () => "<p>Conversation</p>",
      renderAgentOutputsPanel: () => "<p>Outputs</p>",
      renderAgentDelegationRunState: () => '<span data-agent-delegation-status>Completed</span>',
      agentEventStreamStatus: "idle",
    },
    state,
  });

  const html = harness.fns.renderAgentDelegationConversationModal(detail);
  assert.match(html, /data-agent-delegation-drawer data-dag-id="dag-parent" data-node-id="learning"/);
  assert.match(html, /Learning UX Researcher/);
  assert.match(html, /Review reading and learning UX patterns\./);
  assert.match(html, /data-session-id="session-learning"/);
  assert.doesNotMatch(html, /International Researcher|session-international/);
});
