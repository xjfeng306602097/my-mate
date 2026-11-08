import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import * as presentation from "../src/proposal-presentation-model.js";
import { encodeModelRoute } from "../src/proposal-model-choice-model.js";

const targets = [
  { connection: { connection_id: "conn-a", name: "Provider A" }, model: "model-a" },
  { connection: { connection_id: "conn-b", name: "Provider B" }, model: "model-b" },
];
const freeAgent = { definition: { agent_id: "writer", name: "Writer" }, version: { role: "worker", model_policy: { routing_mode: "preferred", provider_connection_id: "conn-a", model: "model-a", allow_runtime_override: true } }, readiness: { state: "ready" } };
const pinnedAgent = { definition: { agent_id: "writer", name: "Writer" }, version: { role: "worker", model_policy: { routing_mode: "pinned", provider_connection_id: "conn-a", model: "model-a", allow_runtime_override: false } }, readiness: { state: "ready" } };
const node = (id) => ({ node_id: id, name: `${id} step`, kind: "agent_task", agent_selector: { agent_id: "writer" }, allowed_tools: [], allowed_skills: [] });
const assignment = (id, route) => ({ node_id: id, agent_id: "writer", allowed_tools: [], allowed_skills: [], metadata: {},
  ...(route ? { provider: route.provider, model: route.model, resolved_route: { provider_connection_id: route.provider, model: route.model } } : {}) });

function harness(agent = freeAgent) {
  const state = createStudioState({ planner: { activeProposal: null, proposalOverrides: {}, dagDraft: null, candidatePlan: null } });
  state.providerConnections = [{ connection_id: "conn-a", name: "Provider A" }, { connection_id: "conn-b", name: "Provider B" }];
  const globals = {
    ...presentation, getConversationTargets: () => targets, getWorkflowAgentOptions: () => [agent],
    flushProposalOverridesFromDom: () => {}, render: () => {}, buildPlannerEvidenceChips: () => "", registryEvidenceChips: () => [],
    summarizeRegistryRecommendationEvidence: () => [],
  };
  const { fns } = createAppRenderHarness({
    functions: ["applyDurableProposalToPlanner", "buildDurableProposalAssignments", "syncProposalOverrideField", "renderProposalAssignmentEditor"],
    exclude: ["flushProposalOverridesFromDom", "render", "getConversationTargets", "getWorkflowAgentOptions"], globals, state,
  });
  fns.applyDurableProposalToPlanner({ proposal_id: "p1", status: "review_ready",
    dag_definition: { nodes: [node("research"), node("write")] },
    assignments: [assignment("research", { provider: "conn-a", model: "model-a" }), assignment("write", null)] });
  return { fns, state };
}
const pick = (fns, key, value) => fns.syncProposalOverrideField({ dataset: { key, field: "proposal.model_route" }, value });
const byNode = (fns) => Object.fromEntries(JSON.parse(JSON.stringify(fns.buildDurableProposalAssignments())).map((item) => [item.node_id, item]));

test("each step card offers Change model, with the plan's current model kept by default", () => {
  const { fns, state } = harness();
  const html = fns.renderProposalAssignmentEditor(state.planner.activeProposal.dag_definition.nodes[0], 0, null);
  assert.match(html, /<summary>Change model<\/summary>/);
  assert.match(html, /data-field="proposal\.model_route" data-key="research"/);
  assert.match(html, /<option value="" selected>Keep current \(model-a · Provider A\)<\/option>/);
  const inherited = fns.renderProposalAssignmentEditor(state.planner.activeProposal.dag_definition.nodes[1], 1, null);
  assert.match(inherited, /Keep current \(Task model \(inherited\)\)/);
});

test("saving without touching any model sends no model for any step", () => {
  const { fns } = harness();
  const saved = byNode(fns);
  for (const id of ["research", "write"]) assert.deepEqual([saved[id].provider, saved[id].model], [null, null], id);
});

test("only the step the person changed carries a model, and the others stay untouched", () => {
  const { fns } = harness();
  pick(fns, "write", encodeModelRoute("conn-b", "model-b"));
  const saved = byNode(fns);
  assert.deepEqual([saved.write.provider, saved.write.model], ["conn-b", "model-b"]);
  assert.deepEqual([saved.research.provider, saved.research.model], [null, null], "an inherited-by-plan step is not pinned");
});

test("choosing Keep after picking withdraws the choice", () => {
  const { fns } = harness();
  pick(fns, "write", encodeModelRoute("conn-b", "model-b"));
  pick(fns, "write", "");
  const saved = byNode(fns);
  assert.deepEqual([saved.write.provider, saved.write.model], [null, null]);
});

test("a picked model shows as the selection when the card is drawn again", () => {
  const { fns, state } = harness();
  pick(fns, "write", encodeModelRoute("conn-b", "model-b"));
  const html = fns.renderProposalAssignmentEditor(state.planner.activeProposal.dag_definition.nodes[1], 1, null);
  assert.match(html, /<option value="conn-b\|model-b" selected>/);
  assert.match(html, /data-proposal-model-route>model-b · Provider B</);
});

test("a step on a pinned Agent explains why its model cannot change instead of offering a choice that would fail", () => {
  const { fns, state } = harness(pinnedAgent);
  const html = fns.renderProposalAssignmentEditor(state.planner.activeProposal.dag_definition.nodes[0], 0, null);
  assert.doesNotMatch(html, /Change model|proposal.model_route/);
  assert.match(html, /always use its own model/);
  assert.match(html, /Change Agent/, "the way out is still offered");
});

test("a step whose Agent is unknown is asked to pick an Agent first, with no model choice in the way", () => {
  const { fns, state } = harness();
  state.planner.proposalOverrides = { ...state.planner.proposalOverrides, research: { agentId: "not-in-catalog" } };
  const html = fns.renderProposalAssignmentEditor(state.planner.activeProposal.dag_definition.nodes[0], 0, null);
  assert.doesNotMatch(html, /proposal.model_route|Change model/);
  assert.match(html, /Choose a responsible Agent/);
});
