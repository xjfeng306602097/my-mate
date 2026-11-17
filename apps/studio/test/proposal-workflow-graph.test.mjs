import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createAppRenderHarness, createStudioState, indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";
import { buildDagLayout } from "../src/dag-layout.js";
import { proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective } from "../src/proposal-presentation-model.js";

function graphHarness(proposal = null, planner = {}) {
  const state = createStudioState();
  state.planner = { ...state.planner, proposalOverrides: {}, activeProposal: proposal, ...planner };
  return createAppRenderHarness({ functions: ["renderDagProposalGraph"], state,
    globals: { buildDagLayout, proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective } });
}

test("review-ready proposals render all ten nodes and nine deduplicated dependencies without creating a run", () => {
  const nodes = [
    { node_id: "ux", name: "UX/UI", depends_on: [] },
    { node_id: "architecture", name: "Architecture", depends_on: [] },
    { node_id: "frontend", name: "Frontend", depends_on: ["ux"] },
    { node_id: "backend", name: "Backend", depends_on: ["architecture"] },
    { node_id: "review", name: "Review", depends_on: ["frontend", "backend"], kind: "review_loop", loop: { max_iterations: 3 } },
    { node_id: "human", name: "Human acceptance", depends_on: ["review"], kind: "human_gate" },
    { node_id: "revision", name: "Revision", depends_on: ["human"], condition: { path: "human.decision", operator: "equals", value: "rejected" } },
    { node_id: "reacceptance", name: "Reacceptance", depends_on: ["revision"], kind: "human_gate" },
    { node_id: "testing", name: "Testing", depends_on: ["human"], kind: "end" },
    { node_id: "revision_testing", name: "Revision testing", depends_on: ["reacceptance"], kind: "end" },
  ];
  const edges = nodes.flatMap(node => node.depends_on.map(from => ({ from_node_id: from, to_node_id: node.node_id })));
  const proposal = { proposal_id: "proposal", status: "review_ready", compiled_agent_dag_id: null, dag_definition: { nodes, edges } };
  const before = JSON.stringify(proposal);
  const { fns } = graphHarness(proposal);
  const html = fns.renderDagProposalGraph();
  assert.equal((html.match(/data-proposal-node-id=/g) || []).length, 10);
  assert.equal((html.match(/data-proposal-edge-from=/g) || []).length, 9);
  assert.ok(html.includes("10 steps / 9 dependencies"));
  assert.match(html, /data-proposal-node-id="revision_testing"/);
  assert.match(html, /Up to 3 iterations/);
  assert.match(html, /human.decision equals &quot;rejected&quot;/);
  assert.match(html, /not live execution status/);
  assert.match(html, /tabindex="0"/);
  assert.doesNotMatch(html, /data-action="(?:dag_run|launch-proposal-run|open-agent-delegation-conversation)"/);
  assert.equal(JSON.stringify(proposal), before);
});

test("legacy template proposals retain explicit dependency edges and edited model routes", () => {
  const { fns } = graphHarness(null, { dagDraft: { draft_template: {
    nodes: [{ id: "first", name: "First" }, { id: "second", name: "Second" }],
    edges: [{ from: "first", to: "second" }],
  } }, proposalOverrides: { second: { model: "chosen-model" } } });
  const html = fns.renderDagProposalGraph();
  assert.match(html, /data-proposal-edge-from="first" data-proposal-edge-to="second"/);
  assert.match(html, /chosen-model/);
  assert.match(html, /After First/);
});

test("canonical definitions do not inherit topology from stale legacy drafts", () => {
  const { fns } = graphHarness({ dag_definition: { nodes: [{ node_id: "only", name: "Only" }], edges: [] } },
    { dagDraft: { draft_template: { edges: [{ from: "stale", to: "only" }] } } });
  assert.ok(fns.renderDagProposalGraph().includes("1 steps / 0 dependencies"));
});

test("proposal labels and conditional values are escaped rather than rendered as markup", () => {
  const { fns } = graphHarness({ dag_definition: { nodes: [{ node_id: '"unsafe', name: "<script>alert(1)</script>",
    condition: { path: "<img>", operator: "equals", value: "<svg>" } }], edges: [] } });
  const html = fns.renderDagProposalGraph();
  assert.doesNotMatch(html, /<script>|<img>|<svg>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /data-proposal-node-id="&quot;unsafe"/);
});

test("explicit rework policies draw return arrows without creating cyclic dependency edges", () => {
  const { fns } = graphHarness({ dag_definition: { nodes: [
    { node_id: "developer", name: "Developer <A>" },
    { node_id: "review", name: "Review", depends_on: ["developer"], rework: {
      when: { path: "output.approved", operator: "equals", value: false },
      allowed_target_node_ids: ["developer"], target_node_ids_path: "output.revision_node_ids", return_to_node_id: "review", max_rounds: 8,
    } },
    { node_id: "human", name: "Acceptance", kind: "human_gate", depends_on: ["review"], rework: {
      when: { path: "output.decision", operator: "equals", value: "rejected" },
      allowed_target_node_ids: [], return_to_node_id: "review", max_rounds: 5,
    } },
  ], edges: [] } });
  const html = fns.renderDagProposalGraph();
  assert.ok(html.includes("3 steps / 2 dependencies"));
  assert.equal((html.match(/data-proposal-rework-source=/g) || []).length, 2);
  assert.match(html, /revise selected steps \(Developer &lt;A&gt;\), then return to Review/);
  assert.match(html, /Up to 5 revision rounds/);
  assert.doesNotMatch(html, /data-proposal-edge-from="review" data-proposal-edge-to="developer"/);
  assert.doesNotMatch(html, /data-workflow-rework-from="human" data-workflow-rework-to="review"/);
  assert.match(html, /data-workflow-rework-from="review" data-workflow-rework-to="developer"/);
  assert.match(html, /data-workflow-rework-from="human" data-workflow-rework-to="developer"/);
  assert.match(html, /data-proposal-rework-source="human"[^]*?revise selected steps \(Developer &lt;A&gt;\), then return to Review/);
  assert.match(html, /驳回后定向返工/);
  assert.match(html, /按需返工/);
});

test("an absent proposal does not invent a workflow", () => {
  assert.equal(graphHarness().fns.renderDagProposalGraph(), "");
});

test("proposal review mounts the topology and does not truncate assignment cards after eight steps", () => {
  const state = createStudioState();
  const nodes = Array.from({ length: 10 }, (_, index) => ({ node_id: `step-${index}`, name: `Step ${index}`, kind: "agent_task" }));
  state.planner = { ...state.planner, proposalOverrides: {}, activeProposal: {
    proposal_id: "proposal-ten", status: "review_ready", dag_definition: { nodes, edges: [] },
  } };
  const globals = { buildDagLayout, proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective,
    renderProposalAssignmentEditor: (node) => `<article data-assignment-node="${node.node_id}"></article>`,
    renderValidationGroups: () => "", plannerValidationBadge: () => ({}), getActiveProposalSessionId: () => "session",
    dagProposalReviewPresentation: () => ({ visible: true, canConfirm: true }),
    proposalConfirmationErrorPresentation: () => null, renderProposalWarningsMarkup: () => "",
    renderProposalTracePanel: () => "", proposalStatusLabel: () => "Ready for approval", statusTone: () => "neutral" };
  const harness = createAppRenderHarness({ functions: ["renderDagProposalSummary"], state, globals,
    exclude: Object.keys(globals) });
  const html = harness.fns.renderDagProposalSummary();
  assert.equal((html.match(/data-assignment-node=/g) || []).length, 10);
  assert.equal((html.match(/data-proposal-node-id=/g) || []).length, 10);
  assert.match(html, /data-action="confirm-dag-proposal"/);
});

test("Preview workflow identifies the exact session and proposal rather than the previous compiled run", () => {
  const harness = graphHarness({ proposal_id: "development-plan", dag_definition: { nodes: [{ node_id: "development" }], edges: [] } });
  harness.state.selectedSessionId = "session-with-old-weather-dag";
  harness.state.workspaceDetail = { agent_dag: { dag_id: "old-weather-run" } };
  const html = harness.fns.renderDagProposalGraph();
  assert.match(html, /data-action="preview-proposal-workflow"/);
  assert.match(html, /data-session-id="session-with-old-weather-dag" data-proposal-id="development-plan"/);
  assert.ok(html.includes(">Preview workflow</button>"));
  assert.doesNotMatch(html, /<dialog|old-weather-run|expand-proposal-workflow-map/);
});

test("full panel uses its selected proposal and model snapshot, not the active planner or editor", () => {
  const state = createStudioState({ activeNav: "templates" });
  state.planner.proposalOverrides = { isolated: { model: "wrong-model" } };
  state.planner.activeProposal = { dag_definition: { nodes: [{ node_id: "weather" }], edges: [] } };
  state.workflowPreview = { sessionId: "session", proposalId: "selected", proposal: {
    summary: "Development <plan>", dag_definition: { nodes: [{ node_id: "isolated", name: "Development" }], edges: [] },
  }, overrides: { isolated: { model: "frozen-model" } } };
  const { fns } = createAppRenderHarness({ functions: ["renderDesktopCenter"], state,
    globals: { buildDagLayout, proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective } });
  const html = fns.renderDesktopCenter(false, [], {});
  assert.match(html, /data-workflow-proposal-id="selected" data-workflow-session-id="session"/);
  assert.match(html, /data-proposal-node-id="isolated"/);
  assert.match(html, /frozen-model/);
  assert.match(html, /Development &lt;plan&gt;/);
  assert.doesNotMatch(html, /weather|wrong-model|data-field=|data-action="(?:save-draft|publish-draft|confirm-dag-proposal|preview-proposal-workflow)"/);
  state.workflowPreview.proposal = null;
  assert.doesNotMatch(fns.renderDesktopCenter(false, [], {}), /data-proposal-node-id=/);
});

test("embedded preview uses the real title picker and a single quiet workflow card", () => {
  const state = createStudioState({ activeNav: "orchestrator", selectedSessionId: "session" });
  state.workspaceDetail = { session: { session_id: "session" }, workflow_runs: [] };
  state.workflowPreview = { embedded: true, sessionId: "session", proposalId: "plan", pickerOpen: true, proposal: {
    session_id: "session", proposal_id: "plan", title: "Chosen plan", status: "review_ready", dag_definition: { nodes: [{ node_id: "one", name: "Research" }], edges: [] },
  }, overrides: {} };
  const { fns } = createAppRenderHarness({ functions: ["renderDesktopCenter"], state,
    globals: { buildDagLayout, proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective } });
  const html = fns.renderDesktopCenter(false, [], {});
  assert.match(html, /aria-labelledby="conversation-workflow-tab-workflows"/);
  assert.match(html, /class="conversation-workflow-picker" open/);
  assert.match(html, /Choose a workflow/);
  assert.match(html, /Chosen plan/);
  assert.match(html, /viewing does not approve or start/);
  assert.doesNotMatch(html, /class="workflow-preview-summary"|data-action="confirm-dag-proposal"/);
});

const appFunctions = indexAppFunctions(readAppSource());
function previewNavigationHarness() {
  const state = createStudioState({ activeNav: "orchestrator", activeView: "review", selectedSessionId: "session",
    editor: { name: "Unsaved workflow", nodes: [{ id: "local" }] }, missionQuery: "", sessionQuery: "" });
  state.planner.activeProposal = { proposal_id: "selected-plan", status: "review_ready", compiled_agent_dag_id: null };
  state.planner.proposalOverrides = { development: { model: "chosen" } };
  let templateLoads = 0;
  const window = { location: { pathname: "/", search: "?nav=orchestrator&session=session" },
    history: { replaceState: (_state, _unused, target) => { window.location.search = target.slice(target.indexOf("?")); } } };
  const names = ["openProposalWorkflowPreview", "activateWorkflowPreview", "switchDesktopNav", "buildStudioLocationState", "hydrateStudioLocationState"];
  const fns = vm.runInNewContext(`${names.map(name => appFunctions.get(name).source).join("\n")}\n({${names.join(",")}})`, {
    state, window, URLSearchParams, structuredClone,
    DESKTOP_NAV_ITEMS: new Set(["orchestrator", "templates", "library", "missions", "sessions"]),
    ADVANCED_NAV_IDS: new Set(["templates"]),
    getActiveProposalSessionId: () => state.selectedSessionId,
    shouldPersistWorkspaceRunSelection: () => false, shouldPersistWorkspaceLocationState: () => false,
    isWorkspaceSurfaceNav: () => false, stopAgentDagDetailPolling: () => {}, stopWorkflowPreviewPolling: () => {},
    loadWorkflowPreview: async () => {}, render: () => {},
    refreshWorkflowPreviewSurface: () => {}, captureTaskWorkspaceScroll: () => ({ sessionId: "session", chatTop: 123 }),
    loadTemplates: async () => { templateLoads++; },
  });
  return { state, fns, window, templateLoads: () => templateLoads };
}

test("preview navigation and return preserve unsaved editor, composer, and proposal state", () => {
  const harness = previewNavigationHarness();
  const { state, fns, window } = harness;
  const editor = state.editor;
  const plannerBefore = JSON.stringify(state.planner);
  fns.openProposalWorkflowPreview("session", "selected-plan");
  assert.equal(state.activeNav, "orchestrator");
  assert.equal(state.workflowPreview.embedded, true);
  assert.equal(state.workflowPreview.conversationScroll.chatTop, 123);
  assert.equal(state.activeView, "review");
  assert.equal(state.editor, editor);
  assert.equal(JSON.stringify(state.planner), plannerBefore);
  assert.equal(harness.templateLoads(), 0);
  assert.equal(new URLSearchParams(window.location.search).get("proposal"), "selected-plan");
  state.planner.proposalOverrides.development.model = "later-edit";
  assert.equal(state.workflowPreview.overrides.development.model, "chosen");
  assert.notEqual(state.workflowPreview.proposal, state.planner.activeProposal);
  fns.switchDesktopNav(state.workflowPreview.returnNav);
  assert.equal(state.activeNav, "orchestrator");
  assert.equal(state.workflowPreview, null);
  assert.equal(state.editor, editor);
  assert.equal(new URLSearchParams(window.location.search).has("proposal"), false);
  assert.equal(state.planner.activeProposal.compiled_agent_dag_id, null);
});

test("reload retains exact proposal identity and sanitizes the return destination", () => {
  const { state, fns, window } = previewNavigationHarness();
  window.location.search = "?nav=templates&session=session&proposal=older-plan&return_nav=javascript:bad";
  fns.hydrateStudioLocationState();
  assert.equal(state.workflowPreview.proposalId, "older-plan");
  assert.equal(state.workflowPreview.sessionId, "session");
  assert.equal(state.workflowPreview.returnNav, "orchestrator");
  assert.equal(state.workflowPreview.proposal, null);
  assert.equal(state.workflowPreview.loading, true);
});

test("reload restores a workflow panel inside the conversation without changing sessions", () => {
  const { state, fns, window } = previewNavigationHarness();
  window.location.search = "?nav=orchestrator&session=session&dag=weather";
  fns.hydrateStudioLocationState();
  assert.equal(state.activeNav, "orchestrator");
  assert.equal(state.workflowPreview.embedded, true);
  assert.equal(state.workflowPreview.dagId, "weather");
  assert.equal(state.workflowPreview.proposalId, "");
  fns.buildStudioLocationState();
  assert.equal(new URLSearchParams(window.location.search).get("dag"), "weather");
});

test("conversation workflow history has its own reloadable URL without selecting a false DAG", () => {
  const { state, fns, window } = previewNavigationHarness();
  window.location.search = "?nav=templates&session=session&workflows=1&return_nav=orchestrator";
  fns.hydrateStudioLocationState();
  assert.equal(state.workflowPreview.historyOnly, true);
  assert.equal(state.workflowPreview.dagId, "");
  assert.equal(state.workflowPreview.proposalId, "");
  fns.buildStudioLocationState();
  assert.equal(new URLSearchParams(window.location.search).get("workflows"), "1");
});

test("navigation rejects stale controls from another session", () => {
  const { state, fns, window } = previewNavigationHarness();
  fns.openProposalWorkflowPreview("other-session", "other-plan");
  assert.equal(state.activeNav, "orchestrator");
  assert.equal(state.workflowPreview, undefined);
  assert.equal(window.location.search, "?nav=orchestrator&session=session");
});

test("failed or stale preview hydration never falls back to a different plan", async () => {
  const selection = { sessionId: "session", proposalId: "selected", proposal: null };
  const state = { workflowPreview: selection };
  let resolveRequest;
  const globals = { state, render: () => {}, refreshWorkflowPreviewSurface: () => {}, stopWorkflowPreviewPolling: () => {}, scheduleWorkflowPreviewPolling: () => {},
    proposalOverridesFromAssignments: () => ({}),
    loadSessionWorkflowHistory: async () => {}, request: () => new Promise(resolve => { resolveRequest = resolve; }) };
  const load = vm.runInNewContext(`${appFunctions.get("loadWorkflowPreview").source}\nloadWorkflowPreview`, globals);
  const first = load();
  resolveRequest({ proposal: { proposal_id: "wrong-plan" } });
  await first;
  assert.match(selection.error, /unavailable/);
  assert.equal(selection.proposal, null);
  const stale = load();
  state.workflowPreview = null;
  resolveRequest({ proposal: { proposal_id: "selected" } });
  await stale;
  assert.equal(state.workflowPreview, null);
  assert.equal(selection.proposal, null);
});
