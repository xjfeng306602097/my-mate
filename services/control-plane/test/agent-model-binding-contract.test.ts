import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, ensureBootstrapAgentTools, getPublishedAgentVersion, rebindAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { providerModelConfigurationRevision, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot, startTestServer } from "./helpers.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { listAgentTasks } from "../src/agent-orchestration-store.js";

function seed() {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connections = ["alpha", "beta"].map(model => {
    const connection = upsertProviderConnection({ connection_id: `binding-${model}`, name: model, agent_runtime: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: [model], default_model: model, api_key: "isolated-fixture-secret", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: "2026-09-29T00:00:00Z", model, duration_ms: 1, detail: "Deterministic fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
    return connection;
  });
  const bootstrap = createAgentBindingSnapshot({ providerConnectionId: connections[0]!.connection_id });
  return { bootstrap, connections };
}

test("already-upgraded system bootstrap discovers models without rewriting pinned or user versions", () => {
  const { bootstrap } = seed();
  const v1 = getPublishedAgentVersion(bootstrap.agent_id)!;
  const v2 = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "Bootstrap", createdBy: "system", version: { ...v1, tool_policy: { ...v1.tool_policy, allowed_tools: v1.tool_policy.allowed_tools.filter(tool => tool !== "provider_model_search") }, metadata: { ...v1.metadata, bootstrap_tool_policy: "registered_v3" } } }).version;
  assert.equal(v2.version, 2);
  const upgraded = ensureBootstrapAgentTools(bootstrap.agent_id)!;
  assert.equal(upgraded.version, 3);
  assert.ok(upgraded.tool_policy.allowed_tools.includes("provider_model_search"));
  assert.equal(ensureBootstrapAgentTools(bootstrap.agent_id)!.version, 3);
  assert.equal(createAgentBindingSnapshot({ agentId: bootstrap.agent_id, agentVersion: 2 }).tool_policy.allowed_tools.includes("provider_model_search"), false);
  const user = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "User policy", createdBy: "user", version: { ...upgraded, tool_policy: v2.tool_policy } }).version;
  assert.equal(ensureBootstrapAgentTools(bootstrap.agent_id)!.version, user.version);
  assert.equal(getPublishedAgentVersion(bootstrap.agent_id)!.tool_policy.allowed_tools.includes("provider_model_search"), false);
});

test("new route snapshots and explicit connection migration retain consistent validated route evidence", () => {
  const { bootstrap, connections } = seed();
  const source = createAgentBindingSnapshot({ agentId: bootstrap.agent_id, modelRequirement: normalizeModelRequirement({ mode: "exact", model: "alpha" })! });
  assert.equal(source.connection_revision, source.resolved_route!.connection_revision);
  assert.equal(source.connection_revision, providerModelConfigurationRevision(connections[0]!, "alpha"));
  const migrated = rebindAgentBindingSnapshot(source, { providerConnectionId: connections[1]!.connection_id, model: "beta" });
  assert.notEqual(migrated.binding_id, source.binding_id);
  assert.equal(migrated.model, "beta");
  assert.equal(migrated.resolved_route!.model, migrated.model);
  assert.equal(migrated.resolved_route!.provider_connection_id, migrated.provider_connection_id);
  assert.equal(migrated.resolved_route!.connection_revision, migrated.connection_revision);
  assert.equal(migrated.resolved_route!.requirement.model, "beta");
  assert.deepEqual(migrated.model_routing_policy!.fallback_models, []);
  assert.equal(source.resolved_route!.model, "alpha");
  recordProviderConnectionVerification(connections[1]!.connection_id, { status: "verified", tested_at: "2026-09-29T01:00:00Z", model: "beta", duration_ms: 1, detail: "Tools no longer supported", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  assert.throws(() => rebindAgentBindingSnapshot(source, { providerConnectionId: connections[1]!.connection_id, model: "beta" }), /tool_continuation/);
});

test("HTTP bind shares the resolver and rejects conflicting legacy fields", async () => {
  const { bootstrap } = seed();
  const server = await startTestServer();
  try {
    const bind = (body: unknown) => fetch(`${server.baseUrl}/api/agents/${bootstrap.agent_id}/bind`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const response = await bind({ model_requirement: { mode: "exact", model: "beta" } });
    assert.equal(response.status, 201);
    const snapshot = await response.json() as { model: string; resolved_route: { model: string } };
    assert.equal(snapshot.model, "beta");
    assert.equal(snapshot.resolved_route.model, "beta");
    const unknown = await bind({ model_requirement: { mode: "exact", model: "missing" } });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { code: string }).code, "agent_model_route_blocked");
    const conflict = await bind({ provider_connection_id: "binding-alpha", model_requirement: { mode: "exact", model: "beta", provider_connection_id: "binding-beta" } });
    assert.equal(conflict.status, 400);
    assert.equal((await conflict.json() as { code: string }).code, "model_requirement_invalid");
    const malformed = await bind({ model_requirement: false });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { code: string }).code, "model_requirement_invalid");
  } finally { await server.close(); }
});

test("model tools preserve reviewed routes without a MissionSpec and compile one role on two models", async () => {
  const { bootstrap } = seed();
  const worker = upsertAgentDefinition({ agentId: "reusable-analyst", name: "Reusable analyst", version: {
    role: "worker", model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, deployment_id: null, allow_runtime_override: true },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
  } });
  const session = createSession({ title: "Two models one role", provider_connection_id: bootstrap.provider_connection_id, model: bootstrap.model });
  session.current_goal = "Create a DAG Workflow: two independent analyses of supplied facts, then summarize both.";
  saveSession(session);
  const search = await executeConversationTool({ session, call: { id: "search", name: "provider_model_search", arguments: { query: "beta" } } });
  assert.equal(search.is_error, false, JSON.stringify(search.content));
  assert.equal((search.content.candidates as Array<{ model: string }>)[0]!.model, "beta");
  const proposed = await executeConversationTool({ session, call: { id: "proposal", name: "dag_propose", arguments: {
    title: "Two models one role", objective: session.current_goal, idempotency_key: "two-models-one-role",
    nodes: ["alpha", "beta", "summary"].map(model => ({ node_id: model, name: model, kind: "agent_task", agent_id: worker.definition.agent_id, role: "worker",
      objective: model === "summary" ? "Combine both upstream analyses into one text response." : "Analyze supplied facts: A=10, B=20. Return their total.",
      model_requirement: { mode: "exact", model: model === "summary" ? "alpha" : model }, allowed_tools: [], depends_on: model === "summary" ? ["alpha", "beta"] : [],
    })),
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = getDagProposal(session.session_id, String((proposed.content.proposal as Record<string, unknown>).proposal_id))!;
  assert.equal(proposal.status, "review_ready", JSON.stringify(proposal.warnings));
  assert.equal(proposal.mission_spec_contract, null);
  assert.deepEqual(proposal.assignments.map(assignment => assignment.resolved_route?.model), ["alpha", "beta", "alpha"]);
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: bootstrap, createdBy: "test" });
  const tasks = listAgentTasks("default", compiled.dag_id);
  assert.equal(tasks.length, 3);
  for (const task of tasks) {
    assert.equal(task.binding_snapshot.agent_id, worker.definition.agent_id);
    assert.equal(task.binding_snapshot.agent_version, worker.version.version);
    assert.equal(task.binding_snapshot.model, task.title === "summary" ? "alpha" : task.title);
  }
  assert.equal(new Set(tasks.map(task => task.binding_snapshot.binding_id)).size, 3);
});
