// DOM-level regression coverage for the right-panel progressive disclosure:
// the Agent delegation aggregate row, the Task guide status groups, and the
// agent_activity disclosure defaults. Rendered with the real app.js functions
// through test/helpers/app-render-harness.mjs — no browser required.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import {
  agentStepInspectionPresentation,
  buildTaskWorkflowGraph,
  buildTaskRunbook,
  effectiveAgentDelegationForInspection,
  hasTaskBreakdown,
  normalizeGuideSteps,
  pendingAgentDagGateForStep,
  conversationMessageIdentity,
  mergeConversationMessages,
  taskProgressPresentation,
} from "../src/task-workspace-model.js";
import { buildTaskExecutionRouteModel, taskExecutionRouteLabel } from "../src/task-execution-route-model.js";
import { agentActivityDisplayStatus, agentActivityWasRecovered, isAgentDelegationRunning } from "../src/agent-run-status-model.js";
import {
  agentFieldLabel,
  buildSubAgentConversationPresentation,
  parseAgentStructuredResult,
  subAgentResultPreview,
  visibleAgentResultEntries,
} from "../src/agent-conversation-presenter.js";
import { agentActivityStopNote, recoveryGateGroups, renderRecoveryGateGroupMarkup, renderAutomaticRetryNote, renderRecoveryGateMarkup, renderTaskDagControl } from "../src/task-recovery-view.js";
import { markdownPreviewText, taskNeedsUserAction } from "../src/task-panel-view.js";

const agentInspectionViewSource = readFileSync(new URL("../src/agent-inspection-view.js", import.meta.url), "utf8");

function dagDetail(overrides = {}) {
  return {
    agent_dag: {
      dag_id: "dag-1",
      status: "running",
      title: "Demo DAG",
      nodes: [
        { node_id: "n1", name: "Collect sources", status: "completed", depends_on: [] },
        { node_id: "n2", name: "Draft brief", status: "completed", depends_on: ["n1"] },
        { node_id: "n3", name: "Verify facts", status: "running", depends_on: ["n1"] },
        { node_id: "n4", name: "Publish summary", status: "queued", depends_on: ["n2", "n3"] },
        { node_id: "n5", name: "Human review", status: "waiting_human", depends_on: ["n4"] },
      ],
    },
    agent_delegations: [
      { node_id: "n1", status: "completed", agent_name: "Collector" },
      { node_id: "n2", status: "completed", agent_name: "Drafter" },
      { node_id: "n3", status: "running", agent_name: "Verifier" },
      { node_id: "n4", status: "queued", agent_name: "Publisher" },
      { node_id: "n5", status: "waiting_human", agent_name: "Reviewer", latest_summary: "Needs your decision" },
    ],
    agent_dag_gates: [{
      gate_id: "gate-1",
      dag_id: "dag-1",
      node_id: "n5",
      status: "pending",
      gate_type: "input",
      prompt: "Approve the publication or explain what should change.",
    }],
    ...overrides,
  };
}

function createPanelHarness(stateOverrides = {}) {
  const state = createStudioState(stateOverrides);
  const harness = createAppRenderHarness({
    functions: ["renderAgentDelegationPanel", "renderTaskGuideRail", "renderAgentActivityMessage"],
    exclude: ["activeTaskPreview", "buildTaskExperience", "renderTaskTechnicalSection", "getWorkspaceMissionSpec"],
    globals: {
      renderRecoveryGateMarkup,
      renderTaskDagControl,
      recoveryGateGroups,
      renderRecoveryGateGroupMarkup,
      agentActivityStopNote,
      renderAutomaticRetryNote,
      markdownPreviewText,
      taskNeedsUserAction,
      deriveTaskGuidance,
      normalizeGuideSteps,
      buildTaskWorkflowGraph,
      hasTaskBreakdown,
      buildTaskRunbook,
      taskProgressPresentation,
      agentStepInspectionPresentation,
      effectiveAgentDelegationForInspection,
      pendingAgentDagGateForStep,
      buildTaskExecutionRouteModel,
      taskExecutionRouteLabel,
      isAgentDelegationRunning,
      agentActivityDisplayStatus,
      agentActivityWasRecovered,
      agentFieldLabel,
      renderMarkdown: (value) => String(value || ""),
      buildSubAgentConversationPresentation,
      visibleAgentResultEntries,
      subAgentResultPreview,
      agentInspectionView: { renderPendingTaskAgentDagGate: () => "" },
      parseAgentStructuredResult,
      activeTaskPreview: () => null,
      buildTaskExperience: (detail) => ({
        guidance: deriveTaskGuidance(detail, { proposalStatus: state.planner.activeProposal?.status || "" }),
      }),
      renderTaskTechnicalSection: () => "",
      getWorkspaceMissionSpec: () => null,
    },
    state,
  });
  return { state, ...harness.fns };
}

function disclosureTag(html) {
  return html.match(/<details class="task-progress-disclosure[^>]*>/)?.[0] || "";
}

test("delegation panel aggregates run status into one summary line", () => {
  const { renderAgentDelegationPanel } = createPanelHarness();
  const html = renderAgentDelegationPanel(dagDetail());
  assert.match(html, /1 running · 2 completed · 1 blocked \/ waiting/);
  assert.match(html, /Orchestrator run book \/ 5 Agents/);
  assert.match(html, /Step 3 of 5/);
});

test("delegation panel stays compact while anything is blocked or waiting", () => {
  const { renderAgentDelegationPanel } = createPanelHarness();
  const tag = disclosureTag(renderAgentDelegationPanel(dagDetail()));
  assert.ok(!/\bopen>$/.test(tag));

  // With nothing needing attention the panel stays folded.
  const calm = dagDetail({
    agent_dag: {
      dag_id: "dag-1",
      status: "running",
      title: "Demo DAG",
      nodes: [
        { node_id: "n1", name: "Collect sources", status: "completed" },
        { node_id: "n3", name: "Verify facts", status: "running" },
      ],
    },
    agent_delegations: [
      { node_id: "n1", status: "completed", agent_name: "Collector" },
      { node_id: "n3", status: "running", agent_name: "Verifier" },
    ],
  });
  const calmTag = disclosureTag(renderAgentDelegationPanel(calm));
  assert.ok(!/\bopen>$/.test(calmTag));
  assert.match(calmTag, /task-progress-disclosure info/);
});

test("user-controlled expansion is the only way to open the run book", () => {
  const folded = createPanelHarness({
    ui: { taskProgressExpanded: false, taskProgressTouched: true },
  });
  const tag = disclosureTag(folded.renderAgentDelegationPanel(dagDetail()));
  assert.ok(!/\bopen>$/.test(tag));

  const reopened = createPanelHarness({
    ui: { taskProgressExpanded: true, taskProgressTouched: true },
  });
  const openTag = disclosureTag(reopened.renderAgentDelegationPanel(dagDetail()));
  assert.match(openTag, /\bopen>$/);
});

test("delegation panel renders nothing without a task breakdown", () => {
  const { renderAgentDelegationPanel } = createPanelHarness();
  assert.equal(renderAgentDelegationPanel({}), "");
  // renderAgentDelegationPanel guards with `detail = detail ?? {}`, so null
  // input is safe too.
  assert.equal(renderAgentDelegationPanel(null), "");
});

test("assistant replies remain visible, including structured message envelopes", () => {
  const harness = createAppRenderHarness({
    functions: ["getVisibleOrchestratorMessages", "getMessageText"],
    globals: { conversationMessageIdentity },
    state: createStudioState(),
  });
  const messages = [
    { message_id: "user-1", role: "user", content: { text: "Build the report" } },
    { message_id: "assistant-1", role: "assistant", content: { text: "I am preparing the report." } },
    { message_id: "assistant-2", role: "assistant", content: { message: { text: "The report is ready." } } },
  ];
  const visible = harness.fns.getVisibleOrchestratorMessages(messages);
  assert.deepEqual(Array.from(visible.map((message) => message.message_id)), ["user-1", "assistant-1", "assistant-2"]);
  assert.equal(harness.fns.getMessageText(messages[2]), "The report is ready.");
});

test("same-turn duplicate orchestrator replies retain provider source metadata", () => {
  const harness = createAppRenderHarness({
    functions: ["getVisibleOrchestratorMessages", "getMessageText"],
    globals: { conversationMessageIdentity, mergeConversationMessages },
    state: createStudioState(),
  });
  const visible = harness.fns.getVisibleOrchestratorMessages([
    { message_id: "user-1", role: "user", content: { text: "Build it" } },
    { message_id: "provider-1", role: "orchestrator", content: { text: "Ready", response_source: "provider", model: "gpt-test", evidence: { trace_id: "trace-1" } } },
    { message_id: "projection-1", role: "orchestrator", content: { text: "Ready", response_source: "unknown" } },
  ]);
  assert.equal(visible.length, 2);
  assert.equal(visible[1].content.response_source, "provider");
  assert.equal(visible[1].content.model, "gpt-test");
  assert.deepEqual(visible[1].content.evidence, { trace_id: "trace-1" });
});

test("conversation history does not silently drop messages after the first 40", () => {
  const harness = createAppRenderHarness({
    functions: ["getVisibleOrchestratorMessages", "getMessageText"],
    globals: { conversationMessageIdentity },
    state: createStudioState(),
  });
  const messages = Array.from({ length: 41 }, (_, index) => ({
    message_id: `message-${index + 1}`,
    role: index % 2 === 0 ? "user" : "orchestrator",
    content: { text: `Message ${index + 1}` },
  }));
  const visible = harness.fns.getVisibleOrchestratorMessages(messages);
  assert.equal(visible.length, 41);
  assert.equal(visible[0].message_id, "message-1");
});

test("conversation header count uses the durable session total when only a page is loaded", () => {
  const harness = createAppRenderHarness({
    functions: ["getConversationMessageCount"],
    state: createStudioState(),
  });
  assert.equal(
    harness.fns.getConversationMessageCount(
      { session: { message_count: 87 }, conversation_summary: { message_count: null } },
      Array.from({ length: 12 }, () => ({})),
    ),
    87,
  );
});

test("Main Agent workflow updates remain in the conversation when delegations exist", () => {
  const harness = createAppRenderHarness({
    functions: ["getVisibleOrchestratorMessages", "getMessageText"],
    globals: { conversationMessageIdentity },
    state: createStudioState({ workspaceDetail: { agent_delegations: [{ node_id: "n1" }] } }),
  });
  const messages = [
    { message_id: "user-1", role: "user", content: { text: "Run the workflow" } },
    { message_id: "activity-1", role: "system", kind: "agent_activity", content: { event_key: "n1:started", text: "Collector started working." } },
  ];
  assert.deepEqual(
    Array.from(harness.fns.getVisibleOrchestratorMessages(messages).map((message) => message.message_id)),
    ["user-1", "activity-1"],
  );
});

test("task workflow preserves DAG order, parallel branches, and the Human Gate", () => {
  const { renderTaskGuideRail } = createPanelHarness();
  const html = renderTaskGuideRail(dagDetail());
  assert.equal((html.match(/class="task-workflow-level /g) || []).length, 4);
  assert.match(html, /class="task-workflow-level is-parallel"/);
  assert.match(html, /2 parallel/);
  assert.match(html, /After Collect sources/);
  assert.match(html, /Collect sources/);
  assert.match(html, /Human review/);
  assert.match(html, /data-task-gate="gate-1"/);
  assert.match(html, /data-action="resolve-task-agent-dag-gate"[^>]+data-decision="continue"/);
  assert.match(html, /data-action="resolve-task-agent-dag-gate"[^>]+data-decision="stop"/);
  assert.match(html, /data-task-gate-response="gate-1"/);
});

test("task workflow exposes pause and resume without leaving the conversation", () => {
  const { renderTaskGuideRail } = createPanelHarness();
  const detail = dagDetail();
  assert.match(renderTaskGuideRail(detail), /data-action="pause-agent-dag" data-dag-id="dag-1"[^>]*>Pause Agents/);
  detail.agent_dag.status = "paused";
  assert.match(renderTaskGuideRail(detail), /data-action="resume-agent-dag" data-dag-id="dag-1"[^>]*>Resume Agents/);
  detail.agent_dag.status = "completed";
  assert.doesNotMatch(renderTaskGuideRail(detail), /data-action="(?:pause|resume)-agent-dag"/);
});

test("task workflow renders dispatch receipt recovery without generic gate controls", () => {
  const { renderTaskGuideRail } = createPanelHarness();
  const html = renderTaskGuideRail(dagDetail({
    session: { status: "waiting_human" },
    task_checkpoint: { status: "failed" },
    agent_dag: {
      ...dagDetail().agent_dag,
      status: "waiting_human",
      nodes: [{ ...dagDetail().agent_dag.nodes[0], status: "failed" }, ...dagDetail().agent_dag.nodes.slice(1)],
    },
    agent_dag_gates: [{
      gate_id: "gate-receipt",
      dag_id: "dag-1",
      node_id: "n5",
      status: "pending",
      gate_type: "input",
      category: "dispatch_receipt",
      prompt: "Previous dispatch has no verifiable Runtime Worker receipt.",
    }],
  }));

  assert.match(html, /data-task-gate="gate-receipt"/);
  assert.match(html, /no verifiable result\. Abandon it to let My Mate try to resume the workflow\./);
  assert.match(html, /data-decision="abandon"/);
  assert.match(html, /Abandon previous attempt/);
  assert.match(html, /<header>[\s\S]*?Progress[\s\S]*?badge warn">Needs your decision/);
  assert.doesNotMatch(html, /data-task-gate-response="gate-receipt"/);
  assert.doesNotMatch(html, /data-decision="(?:continue|stop)"/);
});

function activityMessage(event, extra = {}) {
  return {
    message_id: `m-${event}`,
    kind: "agent_activity",
    role: "orchestrator",
    content: { event, node_id: "n5", agent_name: "Reviewer", agent_role: "worker", model: "kimi", summary: "Step update", ...extra },
  };
}

function activityDetailsTag(html) {
  return html.match(/<details class="conversation-agent-activity-detail"[^>]*>/)?.[0] || "";
}

test("a recovered failure retains its original evidence without presenting a current failure", () => {
  const detail = dagDetail();
  detail.agent_dag.nodes.find((node) => node.node_id === "n5").status = "completed";
  detail.agent_dag_gates = [];
  const failed = { ...activityMessage("failed", { agent_dag_id: "dag-1", summary: "Earlier transport failure" }), created_at: "2026-10-18T01:00:00Z" };
  detail.messages = [failed, { ...activityMessage("completed", { agent_dag_id: "dag-1" }), created_at: "2026-10-18T02:00:00Z" }];
  const { renderAgentActivityMessage } = createPanelHarness({ workspaceDetail: detail });
  const html = renderAgentActivityMessage(failed);
  assert.match(html, />Earlier attempt</u);
  assert.match(html, />Recovered</u);
  assert.match(html, /Earlier transport failure/u);
  assert.doesNotMatch(html, />Failed<|is-running|aria-busy/u);
  assert.equal(failed.content.event, "failed");
});

test("accepted partial work no longer presents a historical child blocker as a current decision", () => {
  assert.match(readAppSource(), /import\s*\{[^}]*\bpendingAgentDagGateForStep\b[^}]*\}\s*from\s*"\.\/task-workspace-model\.js"/u);
  for (const [nodeStatus, partialAccepted, pendingGate = false] of [["completed", true], ["running", true], ["completed", false], ["completed", true, true]]) {
    const detail = dagDetail();
    if (!pendingGate) detail.agent_dag_gates = [];
    detail.agent_dag.nodes.find(node => node.node_id === "n5").status = nodeStatus;
    const delegation = detail.agent_delegations.find(item => item.node_id === "n5");
    delegation.partial_accepted = partialAccepted;
    delegation.result_status = "partial";
    delegation.child_session_status = "waiting_human";
    const { renderAgentActivityMessage } = createPanelHarness({ workspaceDetail: detail });
    const message = activityMessage("waiting_human");
    const html = renderAgentActivityMessage(message);
    if (nodeStatus === "completed" && partialAccepted && !pendingGate) {
      assert.match(html, />Partial accepted</u);
      assert.match(html, /known gaps/u);
      assert.doesNotMatch(html, />Waiting</u);
    } else {
      assert.match(html, />Waiting</u);
      assert.doesNotMatch(html, />Partial accepted</u);
    }
    assert.equal(message.content.event, "waiting_human");
    assert.equal(delegation.child_session_status, "waiting_human");
  }
});

test("agent_activity entries start folded, even when the step needs attention (docs/146 U-23)", () => {
  const { renderAgentActivityMessage } = createPanelHarness();
  for (const event of ["blocked", "waiting_human", "failed"]) {
    const tag = activityDetailsTag(renderAgentActivityMessage(activityMessage(event)));
    assert.ok(!/\bopen>$/.test(tag), `${event} should start folded`);
  }
  const completed = activityDetailsTag(renderAgentActivityMessage(activityMessage("completed", { summary: "All done." })));
  assert.ok(!/\bopen>$/.test(completed));
  const started = activityDetailsTag(renderAgentActivityMessage(activityMessage("started")));
  assert.ok(!/\bopen>$/.test(started));
});

test("agent_activity expansion persists via agentActivityExpanded keyed by message id", () => {
  const harness = createPanelHarness({
    ui: { agentActivityExpanded: { "m-completed": true, "m-blocked": false } },
  });
  const opened = activityDetailsTag(harness.renderAgentActivityMessage(activityMessage("completed", { summary: "All done." })));
  assert.match(opened, /data-agent-activity-key="m-completed" open>$/);
  // An explicit fold wins over the needs-attention default.
  const folded = activityDetailsTag(harness.renderAgentActivityMessage(activityMessage("blocked")));
  assert.ok(!/\bopen>$/.test(folded));
});

test("folded activity exposes the actual result and leaves model details inside disclosure", () => {
  const { renderAgentActivityMessage } = createPanelHarness();
  const html = renderAgentActivityMessage(activityMessage("completed", {
    summary: JSON.stringify({ summary: "Reviewed 12 files; found two accessibility issues.", node_id: "internal-node" }),
    model: "inspection-model",
  }));
  const summary = html.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || "";
  assert.match(summary, /Reviewed 12 files; found two accessibility issues\./);
  assert.doesNotMatch(summary, /inspection-model|internal-node|Workflow update/);
  assert.match(html, /inspection-model/);
  assert.doesNotMatch(activityDetailsTag(html), /\bopen>$/);
});

test("completed Agent activity renders its returned result inside the card", () => {
  const harness = createPanelHarness({
    workspaceDetail: {
      agent_dag: { dag_id: "dag-1" },
      agent_delegations: [{
        dag_id: "dag-1",
        node_id: "n5",
        status: "completed",
        agent_name: "Researcher",
        latest_summary: "The source report confirms three findings.",
        messages: [{
          message_id: "child-result",
          role: "orchestrator",
          kind: "text",
          content: { text: "The source report confirms three findings." },
        }],
      }],
    },
  });
  const html = harness.renderAgentActivityMessage(activityMessage("completed", {
    agent_dag_id: "dag-1",
    node_id: "n5",
    summary: "The source report confirms three findings.",
  }));
  assert.match(html, /data-agent-result-preview/);
  assert.match(html, /data-agent-result-inline/);
  assert.match(html, /Returned/);
  assert.match(html, /The source report confirms three findings\./);
});

test("completed Agent activity leaves the full result to the open Task activity rail", () => {
  const harness = createPanelHarness({
    ui: { taskRailVisibilityTouched: true, taskRailCollapsed: false },
    workspaceDetail: {
      agent_dag: { dag_id: "dag-1" },
      agent_delegations: [{
        dag_id: "dag-1",
        node_id: "n5",
        status: "completed",
        agent_name: "Researcher",
        messages: [{
          message_id: "child-result",
          role: "orchestrator",
          kind: "text",
          content: { text: "The full result belongs in the Task activity rail." },
        }],
      }],
    },
  });
  const html = harness.renderAgentActivityMessage(activityMessage("completed", {
    agent_dag_id: "dag-1",
    node_id: "n5",
    summary: "The full result belongs in the Task activity rail.",
  }));
  assert.match(html, /data-agent-result-preview/);
  assert.doesNotMatch(html, /data-agent-result-inline/);
  assert.match(html, /The full result belongs in the Task activity rail\./);
});

test("completed long Agent results preview the conclusion instead of the setup narrative", () => {
  const { renderAgentActivityMessage } = createPanelHarness({
    workspaceDetail: {
      agent_dag: { dag_id: "dag-1" },
      agent_delegations: [{
        dag_id: "dag-1",
        node_id: "n5",
        status: "completed",
        agent_name: "Researcher",
        latest_summary: `${"setup narrative ".repeat(80)}结论与下一步建议：三项指标已经核验。`,
      }],
    },
  });
  const html = renderAgentActivityMessage(activityMessage("completed", {
    agent_dag_id: "dag-1",
    node_id: "n5",
    summary: `${"setup narrative ".repeat(80)}结论与下一步建议：三项指标已经核验。`,
  }));
  const summary = html.match(/<span class="conversation-activity-summary"[^>]*>([\s\S]*?)<\/span>/)?.[1] || "";
  assert.match(summary, /结论与下一步建议：三项指标已经核验/);
  assert.doesNotMatch(summary, /setup narrative setup narrative setup narrative/);
});

test("structured Agent results preview their returned text instead of field names", () => {
  const { renderAgentActivityMessage } = createPanelHarness({
    workspaceDetail: {
      agent_dag: { dag_id: "dag-1" },
      agent_delegations: [{
        dag_id: "dag-1",
        node_id: "n5",
        status: "completed",
        agent_name: "Researcher",
        latest_summary: JSON.stringify({ text: "The Agent returned the verified finding." }),
      }],
    },
  });
  const html = renderAgentActivityMessage(activityMessage("completed", {
    agent_dag_id: "dag-1",
    node_id: "n5",
    summary: JSON.stringify({ text: "The Agent returned the verified finding." }),
  }));
  const summary = html.match(/<span class="conversation-activity-summary" data-agent-result-inline[^>]*>([^<]*)<\/span>/)?.[1] || "";
  assert.match(summary, /The Agent returned the verified finding\./);
  assert.doesNotMatch(summary, /Returned Text\./);
});

test("review receipts show a single verdict with its reasons in the collapsed card", () => {
  const { renderAgentActivityMessage } = createPanelHarness({
    workspaceDetail: { agent_delegations: [{
      dag_id: "dag-1", node_id: "n5", status: "completed", node_name: "Verify totals", model: "claude-default",
      result_output: { verdict: "accepted", issues: ["No physical count was provided."] },
    }] },
  });
  const html = renderAgentActivityMessage(activityMessage("completed", {
    agent_dag_id: "dag-1", node_id: "n5", model: "claude-default", summary: "Reviewer returned a structured result.",
  }));
  const summary = html.match(/<summary>([\s\S]*?)<\/summary>/)?.[1];
  assert.match(summary, /Verify totals[\s\S]*Claude Code/);
  assert.match(summary, /Accepted · No physical count was provided\./);
  assert.equal((summary.match(/No physical count/g) || []).length, 1);
});

test("app.js source contract: progressive disclosure state and wiring stay intact", () => {
  const source = readAppSource();
  // Expansion state maps live in state.ui with documented keys.
  assert.match(source, /conversationTurnExpanded: \{\}/);
  assert.match(source, /conversationStepExpanded: \{\}/);
  assert.match(source, /agentActivityExpanded: \{\}/);
  assert.match(source, /taskGuideGroupsExpanded: \{\}/);
  assert.match(source, /taskContextExpanded: false/);
  // Turn / step expansion keys are wired to the disclosure elements.
  assert.match(source, /data-conversation-turn-key=/);
  assert.match(source, /data-conversation-step-key=/);
  // Delegation aggregate + user-controlled run book disclosure.
  const panelStart = source.indexOf("function renderAgentDelegationPanel");
  const panelEnd = source.indexOf("function taskTimelineItemAction", panelStart);
  const panel = source.slice(panelStart, panelEnd);
  assert.match(panel, /\$\{running\} running`/);
  assert.match(panel, /\$\{completed\} completed`/);
  assert.match(panel, /\$\{attentionCount\} blocked \/ waiting`/);
  assert.match(panel, /const progressOpen = state\.ui\.taskProgressExpanded/);
  assert.match(panel, /including while a Human[\s\S]*Gate is waiting/);
  assert.match(source, /message\.role === "assistant"/);
  assert.doesNotMatch(source, /!hasDelegationGroup \|\| message\.kind !== "agent_activity"/);
  assert.match(source, /function getConversationMessageCount\(/);
  assert.match(source, /const conversationMessageCount = getConversationMessageCount\(state\.workspaceDetail, visibleMessages\)/);
  assert.match(source, /data-action="load-earlier-conversation-messages"/);
  assert.match(source, /agentInspection: emptyAgentInspectionState\(\)/);
  assert.match(agentInspectionViewSource, /\[\["conversation", "Conversation"\], \["outputs", "Outputs"\]\]/);
  // The Main Conversation must not embed the expandable Orchestrator run
  // book. The single-line Task activity header entry is the only route to the
  // full Workflow surface.
  const conversationStart = source.indexOf("function renderOrchestratorConversation");
  const conversationEnd = source.indexOf("function renderProposalAssignmentEditor", conversationStart);
  const conversation = source.slice(conversationStart, conversationEnd);
  assert.doesNotMatch(conversation, /renderAgentDelegationPanel\(/);
  assert.match(source, /function renderTaskActivityHeaderEntry/);
  assert.match(source, /class="task-activity-header-entry/);
  assert.match(agentInspectionViewSource, /buildEventConversation\(rawEvents\)/);
  assert.match(agentInspectionViewSource, /const reviewer = String\(item\.role \|\| item\.agent_role/);
  assert.match(agentInspectionViewSource, /agent-activity-event .*agent\.narrative/);
  assert.match(agentInspectionViewSource, /data-agent-conversation-transcript/);
  assert.match(agentInspectionViewSource, /renderConversationPresentation\(presentation, \{/);
  assert.doesNotMatch(agentInspectionViewSource, /entry\.text === presentation\.result\.text/);
  // Workflow uses durable dependencies rather than regrouping nodes by status.
  const railStart = source.indexOf("function renderTaskGuideRail");
  const railEnd = source.indexOf("function renderTaskOutputsRail", railStart);
  const rail = source.slice(railStart, railEnd);
  assert.match(rail, /buildTaskWorkflowGraph\(detail\)/);
  assert.match(rail, /class="task-workflow-map"/);
  assert.match(rail, /level\.map\(renderWorkflowNode\)/);
  // Native Activity disclosure toggles must survive a subsequent partial render.
  assert.match(source, /details\.task-activity-panel/);
  assert.match(source, /taskActivityController\.setTimelineExpanded\(taskActivity\.open\)/);
});
