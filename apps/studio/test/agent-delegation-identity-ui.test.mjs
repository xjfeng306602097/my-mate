import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { createAgentInspectionView } from "../src/agent-inspection-view.js";
import {
  buildConversationExecutionCards,
} from "../src/task-workspace-model.js";

function delegationDetail() {
  return {
    session: { session_id: "session-parent" },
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
  const view = createAgentInspectionView({
    buildSubAgentConversationPresentation: () => ({ assignment: "", conversation: [], result: null }),
    agentStepInspectionPresentation: () => ({ detail: "Agent details", label: "Inspect" }),
    renderConversationTurnTimelineBlock: () => "",
  });
  const html = view.renderAgentDelegationConversationModal(detail, {
    sessionId: "session-parent",
    dagId: "dag-parent",
    nodeId: "learning",
    tab: "conversation",
    status: "ready",
    streamStatus: "idle",
  });
  assert.match(html, /data-agent-delegation-drawer data-dag-id="dag-parent" data-node-id="learning"/);
  assert.match(html, /Learning UX Researcher/);
  assert.match(html, /Review reading and learning UX patterns\./);
  assert.match(html, /data-session-id="session-learning"/);
  assert.doesNotMatch(html, /International Researcher|session-international/);
});

test("aggregation recovery copy reflects the terminal DAG status", () => {
  const renderForStatus = (status) => {
    const dag = {
      dag_id: `dag-${status}`,
      title: "Summary recovery",
      objective: "Produce a final summary.",
      status,
      nodes: [],
    };
    const state = createStudioState({
      agentOrchestration: {
        dags: [dag],
        detail: { dag, aggregation: { status: "pending" } },
        stateEdits: [],
        events: [],
        saving: false,
        selectedDagId: dag.dag_id,
      },
    });
    const harness = createAppRenderHarness({
      functions: ["renderAgentRuns"],
      exclude: ["renderAgentDagCheckpointPanel", "renderAgentDagEvidencePanel"],
      globals: {
        escapeHtml: (value) => String(value ?? ""),
        formatTokenCount: (value) => String(value ?? "-"),
        renderAgentDagCheckpointPanel: () => "",
        renderAgentDagEvidencePanel: () => "",
      },
      state,
    });
    return harness.fns.renderAgentRuns();
  };

  assert.match(renderForStatus("completed"), /Sub Agent work is complete\./);
  assert.match(renderForStatus("failed"), /Sub Agent work failed\./);
  assert.match(renderForStatus("cancelled"), /Sub Agent work was cancelled\./);
  assert.match(renderForStatus("cancelled"), /data-action="aggregate-agent-dag"/);
});

test("Activity favors dependency names and keeps identifiers and inactive defaults collapsed", () => {
  const sourceId = "12b8a437-b5fd-489f-a82c-e3e71730db7c";
  const reviewId = "85a484d2-905b-4f64-b234-5c7e94e8019d";
  const dag = {
    dag_id: "dag-readable-activity",
    title: "Readable workflow",
    objective: "Review the proposal.",
    status: "completed",
    nodes: [
      { node_id: sourceId, name: "Research sources", kind: "worker", status: "completed", depends_on: [], binding_snapshot: { agent_name: "Researcher", agent_version: "1" } },
      { node_id: reviewId, name: "Review findings", kind: "reviewer", status: "completed", depends_on: [sourceId], join_policy: "any", binding_snapshot: { agent_name: "Reviewer", agent_version: "1" } },
    ],
  };
  const state = createStudioState({
    agentOrchestration: {
      dags: [dag],
      detail: {
        dag,
        tasks: [],
        agent_runs: [
          { node_run_id: sourceId, metadata: { usage_summary: { total_tokens: 50, tool_rounds: 1, cost_status: "unknown", estimated_cost_usd: null } } },
          { node_run_id: reviewId, metadata: { usage_summary: { total_tokens: 120, tool_rounds: 1, cost_status: "partial", estimated_cost_usd: 0.1234 } } },
        ],
        messages: [],
        gates: [],
      },
      stateEdits: [],
      events: [],
      saving: false,
      selectedDagId: dag.dag_id,
    },
  });
  const harness = createAppRenderHarness({
    functions: ["renderAgentRuns", "renderAgentDagCheckpointPanel"],
    exclude: ["renderAgentDagEvidencePanel"],
    globals: {
      escapeHtml: (value) => String(value ?? ""),
      formatTokenCount: (value) => String(value ?? "-"),
      renderAgentDagEvidencePanel: () => "",
    },
    state,
  });

  const html = harness.fns.renderAgentRuns();
  assert.match(html, /Depends on: Research sources/);
  assert.match(html, new RegExp(`<details class="agent-dag-node-technical">[\\s\\S]*?Join policy: any[\\s\\S]*?Dependency IDs: ${sourceId}`));
  assert.doesNotMatch(html, /Cost unknown|Condition: Always/);
  assert.doesNotMatch(html, /\$0\.0000/);
  assert.match(html, /<details class="agent-checkpoint-panel agent-checkpoint-panel-compact">/);
  assert.match(html, /data-action="fork-agent-dag" data-dag-id="dag-readable-activity"/);
  assert.match(html, /\$0\.1234[\s\S]*?estimated cost/);
  assert.match(html, /data-action="open-agent-dag-node-evidence" data-dag-id="dag-readable-activity" data-node-id="85a484d2-905b-4f64-b234-5c7e94e8019d"/);
});
