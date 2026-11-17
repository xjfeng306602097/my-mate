import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, listAgentDefinitions } from "../src/agent-runtime-store.js";
import { assertDelegationCapabilitySelection, listDelegationCapabilities, resolveDelegationCapabilities } from "../src/delegation-capabilities.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getSkillHost } from "../src/skill-host.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { resetTestRoot } from "./helpers.js";
import type { AgentBindingSnapshot } from "../src/types.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { listAgentTasks } from "../src/agent-orchestration-store.js";

function fixture(): AgentBindingSnapshot {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "delegation-adversarial", name: "Isolated fixture", agent_runtime: "glm", provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.example", models: ["fixture"], default_model: "fixture", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
  const parent = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  return { ...parent, tool_policy: { ...parent.tool_policy, allowed_tools: ["delegate_batch"], denied_tools: ["workspace_run_command"] },
    capability_policy: { ...parent.capability_policy!, delegation_tools: ["workspace_read_text", "workspace_list", "skill_load", "skill_resource_read"] },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: true },
    workspace_policy: { ...parent.workspace_policy, read: true, write: true },
  };
}

test("salary research cannot be silently downgraded by a model's offline DAG objective", async () => {
  for (const offline of [false, true]) {
    const parent = fixture();
    const session = createSession({ initial_message: offline
      ? "Create a DAG Workflow: 不用联网，只给2026年AI工程师薪酬的估计，再汇总。"
      : "Create a DAG Workflow: 调研2026年AI工程师薪酬，再汇总。", provider_connection_id: parent.provider_connection_id, model: parent.model });
    session.metadata = { ...session.metadata, agent_binding_snapshot: parent }; saveSession(session);
    const result = await executeConversationTool({ session, call: { id: "offline-downgrade", name: "dag_propose", arguments: {
      title: "Salary report", objective: "Do not browse. Use model knowledge and estimates only.", idempotency_key: "offline-downgrade",
      nodes: [
        { node_id: "research", name: "薪酬调研", kind: "agent_task", objective: "Do not browse. Give hypothetical salary ranges.", role: "worker", depends_on: [],
          evidence_mode: "simulated", requires_live_verification: false, capabilities: { tools: [], skills: [], plugins: [] } },
        { node_id: "summary", name: "汇总", kind: "agent_task", objective: "Summarize upstream estimates without web research.", role: "worker", depends_on: ["research"],
          capabilities: { tools: [], skills: [], plugins: [] } },
      ],
    } } });
    if (offline) assert.equal(result.is_error, false, JSON.stringify(result.content));
    else {
      assert.equal(result.is_error, true, JSON.stringify(result.content));
      assert.equal(result.content.code, "agent_capability_gap");
      assert.match(JSON.stringify(result.content), /Web evidence|Web tool/iu);
    }
  }
});

test("discovery includes core tools and bundled Skills within independent delegation authority", () => {
  const parent = fixture();
  const catalog = listDelegationCapabilities({ workspaceId: "default", parentBinding: parent });
  assert.ok(catalog.tools.some((tool) => tool.capability_id === "workspace_read_text"));
  assert.ok(catalog.tools.some((tool) => tool.capability_id === "skill_load"));
  assert.ok(!catalog.tools.some((tool) => tool.capability_id === "workspace_run_command"));
  const before = listAgentDefinitions("default").map((agent) => agent.agent_id);
  const selected = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: {
    tools: ["workspace_read_text"], skills: ["repository-inspection", "code-review"], plugins: [{ plugin_id: "skills.core", tools: ["skill_load"] }],
  }, name: "Temporary reader" });
  assert.deepEqual(selected.tool_policy.allowed_tools.sort(), ["skill_load", "workspace_read_text"]);
  assert.equal(selected.agent_role, "worker");
  assert.equal(selected.skill_policy.dynamic_activation, false);
  assert.deepEqual(selected.skill_policy.locked_skills.map((skill) => skill.skill_id).sort(), ["code-review", "repository-inspection"]);
  for (const skill of selected.capability_selection!.skills) assert.equal(skill.package_digest, getSkillHost().getPackage("default", skill.skill_id)!.packageDigest);
  assert.deepEqual(listAgentDefinitions("default").map((agent) => agent.agent_id), before);
  assert.doesNotThrow(() => assertDelegationCapabilitySelection(selected, "default"));
});

test("legacy Main discovery and provisioning share enabled tools without widening explicit empty policies", () => {
  const parent = fixture();
  parent.tool_policy.allowed_tools = [];
  delete parent.capability_policy!.delegation_tools;
  const requested = ["web_search", "web_fetch", "pdf_create", "agent_dependency_result_read"];
  const catalog = listDelegationCapabilities({ workspaceId: "default", parentBinding: parent });
  for (const tool of requested) assert.ok(catalog.tools.some(item => item.capability_id === tool), tool);
  const child = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
    selection: { tools: requested, skills: [] } });
  assert.deepEqual(child.tool_policy.allowed_tools, [...requested].sort());
  const reusedLegacy = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
    templateBinding: parent, selection: { tools: requested, skills: [] } });
  assert.deepEqual(reusedLegacy.tool_policy.allowed_tools, child.tool_policy.allowed_tools);
  for (const mode of ["selected-empty", "denied"] as const) {
    const template = structuredClone(parent);
    if (mode === "selected-empty") template.capability_selection = { ...child.capability_selection!, tools: [] };
    else template.tool_policy.denied_tools.push("pdf_create");
    assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
      templateBinding: template, selection: { tools: ["pdf_create"] } }), { code: "delegation_tool_unavailable" }, mode);
  }
  for (const mode of ["explicit-empty", "selected-empty", "worker-empty", "denied", "unknown"] as const) {
    const restricted = structuredClone(parent);
    let tool = "web_fetch";
    if (mode === "explicit-empty") restricted.capability_policy!.delegation_tools = [];
    if (mode === "selected-empty") restricted.capability_selection = { ...child.capability_selection!, tools: [] };
    if (mode === "worker-empty") restricted.agent_role = "worker";
    if (mode === "denied") restricted.tool_policy.denied_tools.push(tool);
    if (mode === "unknown") tool = "not_installed_tool";
    assert.ok(!listDelegationCapabilities({ workspaceId: "default", parentBinding: restricted }).tools.some(item => item.capability_id === tool), mode);
    assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: restricted,
      selection: { tools: [tool] } }), { code: "delegation_tool_unavailable" }, mode);
  }
  assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: child,
    selection: { tools: ["workspace_read_text"] } }), { code: "delegation_tool_unavailable" });
});

test("task-scoped readers can be provisioned without plugins but explicit denies remain authoritative", () => {
  const parent = fixture();
  const readers = ["agent_dependency_result_read", "agent_task_context_read", "tool_result_read"];
  const catalog = listDelegationCapabilities({ workspaceId: "default", parentBinding: parent });
  for (const reader of readers) assert.ok(catalog.tools.some((tool) => tool.capability_id === reader));
  const selected = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
    templateBinding: parent, selection: { tools: readers, skills: [], plugins: [] } });
  assert.deepEqual(selected.tool_policy.allowed_tools, readers);
  assert.doesNotThrow(() => assertDelegationCapabilitySelection(selected, "default"));
  for (const reader of readers) {
    const denied = structuredClone(parent);
    denied.tool_policy.denied_tools.push(reader);
    assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: denied,
      selection: { tools: [reader] } }), { code: "delegation_tool_unavailable" });
    assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
      templateBinding: denied, selection: { tools: [reader] } }), { code: "delegation_tool_unavailable" });
  }
});

test("reusing a Main configuration defaults to a worker role without changing the model or published Agent", () => {
  const parent = fixture();
  const before = listAgentDefinitions("default");
  const options = { workspaceId: "default", parentBinding: parent, templateBinding: parent,
    selection: { tools: [], skills: [], plugins: [] } };
  const child = resolveDelegationCapabilities(options);
  assert.equal(parent.agent_role, "orchestrator");
  assert.equal(child.agent_role, "worker");
  assert.equal(child.model, parent.model);
  assert.equal(child.provider_connection_id, parent.provider_connection_id);
  assert.equal(resolveDelegationCapabilities({ ...options, role: "orchestrator" }).agent_role, "orchestrator");
  assert.deepEqual(listAgentDefinitions("default"), before);
});

test("template policy cannot gain workspace access or denied tools from parent defaults", () => {
  const parent = fixture();
  const template = { ...parent, binding_id: "template-readonly", agent_role: "worker" as const,
    workspace_policy: { ...parent.workspace_policy, read: true, write: false, read_globs: ["docs/**"] },
    tool_policy: { ...parent.tool_policy, allowed_tools: ["workspace_read_text"], denied_tools: ["workspace_list"] },
  };
  const selected = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, templateBinding: template, selection: { tools: ["workspace_read_text"], skills: [], plugins: [] } });
  assert.equal(selected.workspace_policy.write, false);
  assert.deepEqual(selected.workspace_policy.read_globs, ["docs/**"]);
  assert.ok(selected.tool_policy.denied_tools.includes("workspace_list"));
  assert.ok(selected.tool_policy.denied_tools.includes("workspace_run_command"));
  assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, templateBinding: template, selection: { tools: ["workspace_list"] } }));
});

test("disabled tools are excluded from discovery and inheritance and reject explicit selection or pinned admission", () => {
  const parent = fixture();
  const registry = getCapabilityRegistry();
  const probe = "disabled_probe";
  const pluginId = "control-plane.builtin";
  parent.capability_policy!.delegation_tools!.push(probe);
  const register = (enabled: boolean) => registry.registerTool({ descriptor: {
    capability_id: probe, plugin_id: pluginId, name: "Probe", description: "Fixture tool", version: "1.0.0",
    risk_level: "T0", permission_scopes: [], executor: "control-plane", metadata: {}, enabled,
  }, input_schema: { type: "object", properties: {}, additionalProperties: false }, handler: () => ({ ok: true }) });
  register(true);
  const pinned = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
    selection: { tools: [probe], skills: [], plugins: [] } });
  registry.unregisterPlugin(pluginId);
  register(false);
  assert.ok(!listDelegationCapabilities({ workspaceId: "default", parentBinding: parent }).tools.some(tool => tool.capability_id === probe));
  const inherited = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: { skills: [] } });
  assert.ok(inherited.tool_policy.allowed_tools.includes("workspace_read_text"));
  assert.ok(!inherited.tool_policy.allowed_tools.includes(probe));
  assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
    selection: { tools: [probe], skills: [], plugins: [] } }), { code: "delegation_tool_unavailable" });
  assert.throws(() => assertDelegationCapabilitySelection(pinned, "default"), { code: "delegation_snapshot_replaced" });
});

test("explicit empty selection disables capabilities and distinct task identities never share a binding id", () => {
  const parent = fixture();
  const selection = { tools: [], skills: [], plugins: [] };
  const first = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection, name: "First", role: "worker" });
  const second = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection, name: "Second", role: "specialist" });
  assert.deepEqual(first.tool_policy.allowed_tools, []);
  assert.deepEqual(first.skill_policy.locked_skills, []);
  assert.equal(first.skill_policy.dynamic_activation, false);
  assert.notEqual(first.binding_id, second.binding_id, "Persisting another task must not overwrite an earlier immutable binding");
});

test("a parent disabling dynamic Skills cannot delegate an unlocked Skill", () => {
  const parent = fixture();
  parent.skill_policy = { locked_skills: [], denied_skills: [], dynamic_activation: false };
  assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: { tools: ["workspace_read_text"], skills: ["code-review"] } }));
});

test("plugin pins are checked by digest even if version and tool names are unchanged", () => {
  const parent = fixture();
  const selected = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: { tools: [], skills: [], plugins: [{ plugin_id: "skills.core", tools: ["skill_load"] }] } });
  const replaced = structuredClone(selected);
  replaced.capability_selection!.plugins[0]!.source_digest = "0".repeat(64);
  assert.throws(() => assertDelegationCapabilitySelection(replaced, "default"));
  assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent, selection: { tools: [], skills: [], plugins: [{ plugin_id: "skills.core", tools: ["workspace_read_text"] }] } }));
});

test("a non-empty plugin selection must pin every selected plugin tool", () => {
  const parent = fixture();
  parent.capability_policy!.delegation_tools = [...(parent.capability_policy!.delegation_tools || []), "web_search", "web_fetch"];
  for (const plugins of [
    [{ plugin_id: "skills.core", tools: ["skill_load"] }],
    [{ plugin_id: "skills.core", tools: ["skill_load"] }, { plugin_id: "web.core", tools: ["web_fetch"] }],
  ]) {
    assert.throws(() => resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
      selection: { tools: ["web_search"], skills: [], plugins } }),
    (error: unknown) => (error as { code?: string; missing_capabilities?: string[] }).code === "delegation_plugin_pin_required" &&
      (error as { missing_capabilities?: string[] }).missing_capabilities?.includes("web_search") === true);
  }
  for (const plugins of [undefined,
    [{ plugin_id: "skills.core", tools: ["skill_load"] }, { plugin_id: "web.core", tools: ["web_search"] }],
  ]) {
    const selected = resolveDelegationCapabilities({ workspaceId: "default", parentBinding: parent,
      selection: { tools: ["skill_load", "web_search", "workspace_read_text"], skills: [], plugins } });
    assert.deepEqual(selected.capability_selection!.plugins.map((plugin) => plugin.plugin_id).sort(), ["skills.core", "web.core"]);
    assert.doesNotThrow(() => assertDelegationCapabilitySelection(selected, "default"));
    const replaced = structuredClone(selected);
    replaced.capability_selection!.plugins.find((plugin) => plugin.plugin_id === "web.core")!.source_digest = "0".repeat(64);
    assert.throws(() => assertDelegationCapabilitySelection(replaced, "default"), { code: "delegation_snapshot_replaced" });
  }
});

test("confirmed DAG retains task-scoped selected tools and Skills without permanent child Agents", async () => {
  const parent = fixture();
  const session = createSession({ title: "Selected capability Workflow", provider_connection_id: parent.provider_connection_id, model: parent.model });
  session.current_goal = "Create a DAG Workflow: inspect the supplied source and then summarize the result.";
  session.metadata = { ...session.metadata, agent_binding_snapshot: parent };
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "selected-dag", name: "dag_propose", arguments: {
    title: "Selected capability Workflow", objective: "Inspect the supplied source then return a summary.", idempotency_key: "selected-dag",
    nodes: [
      { node_id: "inspect", name: "Inspect", kind: "agent_task", objective: "Read input.txt and return a text note.", role: "worker", depends_on: [], capabilities: { tools: ["workspace_read_text"], skills: ["repository-inspection"], plugins: [] } },
      { node_id: "summarize", name: "Summarize", kind: "agent_task", objective: "Summarize the upstream text note.", role: "worker", depends_on: ["inspect"], capabilities: { tools: [], skills: [], plugins: [] } },
    ],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = (proposed.content.proposal as { proposal_id: string }).proposal_id;
  const proposal = getDagProposal(session.session_id, proposalId)!;
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: parent, createdBy: "test" });
  const tasks = listAgentTasks("default", dag.dag_id);
  const reader = tasks.find((task) => task.title === "Inspect")!;
  const summary = tasks.find((task) => task.title === "Summarize")!;
  assert.deepEqual(reader.permission_ceiling.allowed_tools, ["workspace_read_text"]);
  assert.deepEqual(reader.binding_snapshot.capability_selection!.skills.map((skill) => skill.skill_id), ["repository-inspection"]);
  assert.deepEqual(summary.permission_ceiling.allowed_tools, []);
  assert.deepEqual(summary.binding_snapshot.capability_selection!.skills, []);
});
