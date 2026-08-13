// DOM-level regression coverage for the right-panel progressive disclosure:
// the Agent delegation aggregate row, the Task guide status groups, and the
// agent_activity disclosure defaults. Rendered with the real app.js functions
// through test/helpers/app-render-harness.mjs — no browser required.

import test from "node:test";
import assert from "node:assert/strict";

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
  taskProgressPresentation,
} from "../src/task-workspace-model.js";
import { buildTaskExecutionRouteModel, taskExecutionRouteLabel } from "../src/task-execution-route-model.js";
import { agentActivityDisplayStatus, isAgentDelegationRunning } from "../src/agent-run-status-model.js";
import {
  agentFieldLabel,
  buildSubAgentConversationPresentation,
  parseAgentStructuredResult,
  visibleAgentResultEntries,
} from "../src/agent-conversation-presenter.js";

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
      agentFieldLabel,
      buildSubAgentConversationPresentation,
      visibleAgentResultEntries,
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
  assert.deepEqual(visible.map((message) => message.message_id), ["user-1", "assistant-1", "assistant-2"]);
  assert.equal(harness.fns.getMessageText(messages[2]), "The report is ready.");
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
    harness.fns.getVisibleOrchestratorMessages(messages).map((message) => message.message_id),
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

test("agent_activity entries needing attention start expanded; routine ones stay folded", () => {
  const { renderAgentActivityMessage } = createPanelHarness();
  for (const event of ["blocked", "waiting_human", "failed"]) {
    const tag = activityDetailsTag(renderAgentActivityMessage(activityMessage(event)));
    assert.match(tag, /\bopen>$/, `${event} should start expanded`);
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
  assert.match(source, /agentDelegationTab: "conversation"/);
  assert.match(source, /\[\["conversation", "Conversation"\], \["outputs", "Outputs"\]\]/);
  // The Main Conversation must not embed the expandable Orchestrator run
  // book. The single-line Task activity header entry is the only route to the
  // full Workflow surface.
  const conversationStart = source.indexOf("function renderOrchestratorConversation");
  const conversationEnd = source.indexOf("function renderProposalAssignmentEditor", conversationStart);
  const conversation = source.slice(conversationStart, conversationEnd);
  assert.doesNotMatch(conversation, /renderAgentDelegationPanel\(/);
  assert.match(source, /function renderTaskActivityHeaderEntry/);
  assert.match(source, /class="task-activity-header-entry/);
  assert.match(source, /buildAgentEventConversation\(rawEvents\)/);
  assert.match(source, /const reviewer = String\(item\.role \|\| item\.agent_role/);
  assert.match(source, /agent-activity-event .*agent\.narrative/);
  assert.match(source, /conversation: \(presentation\.conversation \|\| \[\]\)\.filter\(\(entry\) => !\["event", "progress"\]/);
  // Workflow uses durable dependencies rather than regrouping nodes by status.
  const railStart = source.indexOf("function renderTaskGuideRail");
  const railEnd = source.indexOf("function renderTaskOutputsRail", railStart);
  const rail = source.slice(railStart, railEnd);
  assert.match(rail, /buildTaskWorkflowGraph\(detail\)/);
  assert.match(rail, /class="task-workflow-map"/);
  assert.match(rail, /level\.map\(renderWorkflowNode\)/);
  // Native Activity disclosure toggles must survive a subsequent partial render.
  assert.match(source, /details\.task-activity-panel/);
  assert.match(source, /state\.ui\.taskTimelineExpanded = taskActivity\.open/);
});
