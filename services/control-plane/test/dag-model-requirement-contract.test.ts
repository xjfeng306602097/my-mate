import assert from "node:assert/strict";
import test from "node:test";
import { resolveAgentCapabilities } from "../src/agent-capability-resolver.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { buildProposalAgentRequirements, createDagProposal, refreshDagProposalCapabilityPlan, updateDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag, normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { getProviderConnection, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
import { createSession } from "../src/session-store.js";
import type { DagDefinition, DagProposalAssignment } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function seed() {
  resetTestRoot();
  upsertProviderConnection({ connection_id: "route-contract", name: "Route contract", agent_runtime: "codex", protocol: "openai-compatible", base_url: "http://127.0.0.1:19994/v1", models: ["main-model", "small-model"], default_model: "main-model", api_key: "local-fixture", credential_source: "managed", metadata: {} });
  for (const model of ["main-model", "small-model"]) recordProviderConnectionVerification("route-contract", { status: "verified", tested_at: new Date().toISOString(), model, duration_ms: 1, detail: "deterministic", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  upsertAgentDefinition({ agentId: "route-contract-worker", name: "Reusable analyst", version: { role: "worker", model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true }, tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 } } });
  return createAgentBindingSnapshot({ agentId: "route-contract-worker", providerConnectionId: "route-contract", model: "main-model" });
}

function definition(): DagDefinition {
  return normalizeDagDefinition({ schema_version: 1, definition_id: "route-contract-definition", revision: 1, source: { kind: "manual", template_id: null, message_id: null }, title: "Two models", objective: "Analyze independently", nodes: ["main-model", "small-model"].map((model, index) => ({ node_id: `analyst-${index}`, name: `Analyst ${index}`, kind: "agent_task", objective: "Analyze the supplied facts", agent_selector: { agent_id: "route-contract-worker", agent_version: 1, role: "worker", capability_tags: [] }, model_requirement: normalizeModelRequirement({ mode: "exact", model })!, depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {}, autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: { allowed_tools_explicit: true } })), edges: [], state_schema: {}, initial_state: {}, policy: { require_reviewer: false }, metadata: {}, created_at: new Date().toISOString() });
}

function assignment(nodeId: string): DagProposalAssignment {
  return { node_id: nodeId, node_name: nodeId, agent_id: "route-contract-worker", provider: null, model: null, allowed_tools: [], allowed_skills: [], input_context: null, output_contract: null, metadata: {} };
}

test("DAG normalization and capability plans retain independent model routes for one logical Agent", () => {
  seed();
  const dag = definition();
  const requirements = buildProposalAgentRequirements({ definition: dag, assignments: [] });
  const plan = resolveAgentCapabilities({ workspaceId: "default", missionId: "route-contract-mission", sessionId: "route-contract-session", missionRevisionId: "revision-1", requirements, defaultRoute: { provider_connection_id: "route-contract", model: "main-model" } });
  assert.equal(plan.status, "ready", JSON.stringify(plan.gaps));
  assert.deepEqual(requirements.map((item) => plan.selected_bindings[item.requirement_id]?.resolved_route?.model), ["main-model", "small-model"]);
  assert.ok(Object.values(plan.selected_bindings).every((item) => item?.agent_id === "route-contract-worker" && item.agent_version === 1));
  assert.throws(() => normalizeDagDefinition({ ...dag, nodes: [{ ...dag.nodes[0]!, model_requirement: false as never }] }), /model_requirement must be an object/);
  assert.deepEqual(normalizeDagDefinition(JSON.parse(JSON.stringify(dag))).nodes.map((node) => node.model_requirement), dag.nodes.map((node) => node.model_requirement));
});

test("legacy assignment model becomes an exact requirement and inherited tools require continuation", () => {
  seed();
  const dag = definition();
  delete dag.nodes[0]!.model_requirement;
  const assignments = [{ ...assignment(dag.nodes[0]!.node_id), model: "small-model" }];
  const requirements = buildProposalAgentRequirements({ definition: dag, assignments });
  assert.equal(requirements[0]!.model_requirement?.mode, "exact");
  assert.equal(requirements[0]!.model_requirement?.model, "small-model");
  recordProviderConnectionVerification("route-contract", { status: "verified", tested_at: new Date().toISOString(), model: "small-model", duration_ms: 1, detail: "text-only", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  const plan = resolveAgentCapabilities({ workspaceId: "default", missionId: "mission", sessionId: "session", missionRevisionId: "revision", requirements: [{ ...requirements[0]!, required_tools_explicit: false }], defaultRoute: { provider_connection_id: "route-contract", model: "main-model" } });
  assert.equal(plan.status, "blocked");
  assert.ok(plan.gaps.some((gap) => gap.value.includes("tool_continuation")));

  // An explicit least-privilege empty tool set must not inherit the reusable
  // Agent's published tools just for model capability validation.
  const emptyToolsDag = definition();
  emptyToolsDag.nodes[0]!.model_requirement = normalizeModelRequirement({ mode: "exact", model: "small-model" })!;
  emptyToolsDag.nodes[0]!.metadata = { ...emptyToolsDag.nodes[0]!.metadata, capabilities: { tools: [], skills: [], plugins: [] } };
  const emptyToolRequirements = buildProposalAgentRequirements({ definition: emptyToolsDag, assignments: [] });
  const textOnlyPlan = resolveAgentCapabilities({ workspaceId: "default", missionId: "mission-empty", sessionId: "session-empty", missionRevisionId: "revision-empty", requirements: [emptyToolRequirements[0]!], defaultRoute: { provider_connection_id: "route-contract", model: "main-model" } });
  assert.equal(textOnlyPlan.status, "ready", JSON.stringify(textOnlyPlan.gaps));
});

test("compiler rejects request configuration drift after review", () => {
  const parent = seed();
  const session = createSession({ title: "Route review", provider_connection_id: parent.provider_connection_id, model: parent.model, agent_id: parent.agent_id });
  const dag = definition();
  const reviewed = createAgentBindingSnapshot({ agentId: parent.agent_id, modelRequirement: dag.nodes[0]!.model_requirement, requiredTools: [] });
  const proposal = createDagProposal({ missionId: session.session_id, sessionId: session.session_id, orchestratorAgentId: parent.agent_id, sourceMessageId: null, sourceRevision: null, sourceOption: null, title: dag.title, summary: dag.objective, missionSpecContract: null, plannerContext: { provider_id: null, model: null, orchestrator_agent_id: parent.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null }, dagDraft: {}, routeCompare: null, dagDefinition: dag, assignments: [{ ...assignment(dag.nodes[0]!.node_id), resolved_route: reviewed.resolved_route }] });
  const changed = upsertProviderConnection({ ...getProviderConnection("route-contract")!, base_url: "http://127.0.0.1:19995/v1" });
  for (const model of changed.models) recordProviderConnectionVerification(changed.connection_id, { status: "verified", tested_at: new Date().toISOString(), model, duration_ms: 1, detail: "reverified", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  const passiveRefresh = refreshDagProposalCapabilityPlan({ proposal, workspaceId: "default" });
  assert.equal(passiveRefresh.plan?.gaps.some((gap) => gap.gap_id === `capability_gap_route_changed_${dag.nodes[0]!.node_id}`), true);
  assert.throws(() => compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: parent, createdBy: "test" }), (error: unknown) => (error as { code?: string }).code === "agent_model_route_changed");
});

test("active draft revision re-baselines resolved_route and compiles cleanly without false route-change drift", () => {
  const parent = seed();
  const session = createSession({ title: "Draft revision", provider_connection_id: parent.provider_connection_id, model: parent.model, agent_id: parent.agent_id });
  const dag = definition();
  const initialProposal = createDagProposal({
    missionId: session.session_id,
    sessionId: session.session_id,
    orchestratorAgentId: parent.agent_id,
    sourceMessageId: null,
    sourceRevision: null,
    sourceOption: null,
    title: dag.title,
    summary: dag.objective,
    missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: parent.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dagDraft: {},
    routeCompare: null,
    dagDefinition: dag,
    assignments: dag.nodes.map((node) => assignment(node.node_id)),
  });
  assert.equal(initialProposal.assignments[0]?.resolved_route?.model, "main-model");

  // Actively revise node 0 from main-model to small-model while the proposal is editable
  const revisedNode0 = {
    ...initialProposal.dag_definition!.nodes[0]!,
    model_requirement: normalizeModelRequirement({ mode: "exact", model: "small-model" })!,
  };
  const edited = updateDagProposal(session.session_id, initialProposal.proposal_id, (current) => ({
    ...current,
    dag_definition: {
      ...current.dag_definition!,
      revision: current.dag_definition!.revision + 1,
      nodes: [revisedNode0, ...current.dag_definition!.nodes.slice(1)],
    },
  }))!;
  const refreshed = refreshDagProposalCapabilityPlan({ proposal: edited, workspaceId: "default" });
  assert.equal(refreshed.plan?.status, "ready", JSON.stringify(refreshed.plan?.gaps));
  assert.equal(refreshed.plan?.gaps.some((gap) => gap.gap_id.startsWith("capability_gap_route_changed_")), false);
  assert.equal(refreshed.proposal.assignments[0]?.resolved_route?.model, "small-model");

  const compiled = compileDagProposalToAgentDag({
    workspaceId: "default",
    proposal: refreshed.proposal,
    orchestratorBinding: parent,
    createdBy: "test",
  });
  assert.equal(compiled.nodes[0]?.binding_snapshot.model, "small-model");
});
