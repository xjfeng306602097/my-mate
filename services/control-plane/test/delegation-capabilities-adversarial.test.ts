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
