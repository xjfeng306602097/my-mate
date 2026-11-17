import { createHash, randomUUID } from "node:crypto";
import { getCapabilityRegistry, type CapabilityDescriptor } from "./capability-registry.js";
import { hasCapabilityGrant } from "./capability-grant-store.js";
import { getSkillHost } from "./skill-host.js";
import { getCapabilityPluginHost } from "./plugin-host.js";
import { createAgentBindingSnapshot, normalizeAgentBindingSnapshot, saveAgentBindingSnapshot } from "./agent-runtime-store.js";
import type { AgentBindingSnapshot, DelegationCapabilitySelectionSnapshot, ModelRequirement } from "./types.js";
import { delegationToolAuthority as authority, effectiveAgentTaskTools, TASK_SCOPED_READERS } from "./agent-task-file-contract.js";

export interface DelegationCapabilitySelection {
  tools?: string[];
  skills?: string[];
  plugins?: Array<{ plugin_id: string; tools: string[] }>;
}

export interface DelegationCapabilityCatalog {
  tools: Array<Pick<CapabilityDescriptor, "capability_id" | "plugin_id" | "version" | "permission_scopes" | "executor" | "risk_level"> & { source: string }>;
  skills: Array<{ skill_id: string; version: string; package_digest: string; required_tools: string[]; required_capabilities: string[]; permission_scopes: string[] }>;
  plugins: Array<{ plugin_id: string; version: string; source: string; source_digest: string; tools: string[] }>;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const strings = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()))] : [];
const delegationToolNames = (workspaceId: string): string[] => [...new Set([...getCapabilityRegistry().availableToolNames(workspaceId), ...TASK_SCOPED_READERS])];
function parentAuthority(workspaceId: string, binding: AgentBindingSnapshot): Set<string> {
  // Legacy Main bindings use the enabled tool catalog; explicit selections remain strict.
  if (binding.agent_role === "orchestrator" && !binding.capability_selection &&
      binding.capability_policy?.delegation_tools === undefined && binding.tool_policy.allowed_tools.length === 0) {
    return authority({ ...binding, tool_policy: { ...binding.tool_policy, allowed_tools: delegationToolNames(workspaceId) } });
  }
  return authority(binding);
}
function fail(code: string, message: string, missing: string[] = []): never { throw Object.assign(new Error(message), { code, missing_capabilities: missing }); }

function skillSelection(workspaceId: string, ids: string[], available: Set<string>, denied: Set<string>) {
  const skills = getSkillHost().listPackages(workspaceId);
  return ids.map((raw) => {
    const [skillId, requestedVersion] = raw.split("@", 2);
    const item = skills.find((candidate) => candidate.skill_id === skillId && (!requestedVersion || candidate.version === requestedVersion));
    if (!item) fail("delegation_skill_unavailable", `Skill ${skillId} is unavailable or denied.`, [skillId]);
    if (item.status !== "ready" || denied.has(skillId)) fail("delegation_skill_unavailable", `Skill ${skillId} is unavailable or denied.`, [skillId]);
    const resolved = getSkillHost().getPackage(workspaceId, skillId);
    if (!resolved || resolved.status.status !== "ready") fail("delegation_skill_unavailable", `Skill ${skillId} is unavailable or denied.`, [skillId]);
    const required = [...new Set(strings(item.required_capabilities))];
    const missing = required.filter((tool) => !available.has(tool));
    if (missing.length) fail("delegation_skill_missing_tools", `Skill ${skillId} requires unavailable tools: ${missing.join(", ")}.`, missing);
    if (item.permission_scopes.length && item.source !== "bundled" && !hasCapabilityGrant({ workspace_id: workspaceId, subject_kind: "skill", subject_id: item.skill_id, version: item.version, digest: resolved.packageDigest }, item.permission_scopes)) {
      fail("delegation_skill_grant_missing", `Skill ${skillId} has no active permission grant.` , item.permission_scopes);
    }
    return { item, packageDigest: resolved.packageDigest, required };
  });
}

export function listDelegationCapabilities(input: { workspaceId: string; parentBinding: AgentBindingSnapshot }): DelegationCapabilityCatalog {
  const allowed = parentAuthority(input.workspaceId, input.parentBinding);
  const registry = getCapabilityRegistry();
  const descriptors = registry.listCapabilities(input.workspaceId).filter((item) => item.kind === "tool" && item.enabled && allowed.has(item.capability_id));
  const plugins = getCapabilityPluginHost().listPlugins();
  const pluginMap = new Map(plugins.map((plugin) => [plugin.plugin_id, plugin]));
  const tools = descriptors.map((item) => ({ capability_id: item.capability_id, plugin_id: item.plugin_id, version: item.version, permission_scopes: [...item.permission_scopes], executor: item.executor, risk_level: item.risk_level, source: pluginMap.get(item.plugin_id)?.source || "core" }));
  for (const name of delegationToolNames(input.workspaceId)) if (allowed.has(name) && !tools.some((tool) => tool.capability_id === name)) tools.push({ capability_id: name, plugin_id: "control-plane.builtin", version: "builtin", permission_scopes: [], executor: "control-plane", risk_level: "T0", source: "core" });
  const deniedSkills = new Set(input.parentBinding.skill_policy.denied_skills);
  const skills = getSkillHost().listPackages(input.workspaceId).filter((item) => item.status === "ready" && !deniedSkills.has(item.skill_id) && (input.parentBinding.skill_policy.dynamic_activation || input.parentBinding.skill_policy.locked_skills.some((locked) => locked.skill_id === item.skill_id && (!locked.version || locked.version === item.version))) && (item.source === "bundled" || !item.permission_scopes.length || hasCapabilityGrant({ workspace_id: input.workspaceId, subject_kind: "skill", subject_id: item.skill_id, version: item.version, digest: getSkillHost().getPackage(input.workspaceId, item.skill_id)?.packageDigest || "" }, item.permission_scopes))).map((item) => { const pkg = getSkillHost().getPackage(input.workspaceId, item.skill_id); return { skill_id: item.skill_id, version: item.version, package_digest: pkg?.packageDigest || "", required_tools: [...item.allowed_tools], required_capabilities: [...item.required_capabilities], permission_scopes: [...item.permission_scopes] }; });
  const pluginRows = [...new Set(descriptors.map((item) => item.plugin_id))].map((pluginId) => {
    const plugin = pluginMap.get(pluginId);
    const selected = descriptors.filter((item) => item.plugin_id === pluginId);
    return { plugin_id: pluginId, version: plugin?.version || selected[0]?.version || "unknown", source: plugin?.source || "core", source_digest: String(selected[0]?.metadata?.authorization_digest || digest(selected.map((item) => [item.capability_id, item.version]))), tools: selected.map((item) => item.capability_id) };
  });
  return { tools, skills, plugins: pluginRows };
}

export function resolveDelegationCapabilities(input: {
  workspaceId: string;
  parentBinding: AgentBindingSnapshot;
  templateBinding?: AgentBindingSnapshot | null;
  selection?: DelegationCapabilitySelection;
  taskScoped?: boolean;
  role?: AgentBindingSnapshot["agent_role"];
  name?: string;
  modelRequirement?: ModelRequirement | null;
  defaultRoute?: { provider_connection_id: string; model: string } | null;
}): AgentBindingSnapshot {
  for (const [label, value] of [["tools", input.selection?.tools], ["skills", input.selection?.skills]] as const) if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()))) fail("delegation_selection_invalid", `${label} must be an array of non-empty strings.`);
  if (input.selection?.plugins !== undefined && (!Array.isArray(input.selection.plugins) || input.selection.plugins.some((plugin) => !plugin || typeof plugin.plugin_id !== "string" || !Array.isArray(plugin.tools) || plugin.tools.some((tool) => typeof tool !== "string" || !tool.trim())))) fail("delegation_selection_invalid", "plugins must enumerate non-empty tool names.");
  const parent = normalizeAgentBindingSnapshot(input.parentBinding);
  const template = input.templateBinding ? normalizeAgentBindingSnapshot(input.templateBinding) : null;
  const allowed = parentAuthority(input.workspaceId, parent);
  if (template) {
    const templateTools = new Set(effectiveAgentTaskTools({ binding: template, allowedTools: [...allowed] }));
    for (const tool of allowed) if (!templateTools.has(tool)) allowed.delete(tool);
  }
  const available = new Map(getCapabilityRegistry().listCapabilities(input.workspaceId).filter((item) => item.kind === "tool" && item.enabled).map((item) => [item.capability_id, item]));
  for (const name of delegationToolNames(input.workspaceId)) {
    if (!available.has(name)) available.set(name, { capability_id: name, plugin_id: "control-plane.builtin", kind: "tool", name, description: "Core host capability", version: "builtin", risk_level: "T0", permission_scopes: [], executor: "control-plane", enabled: true, execution_policy: null, metadata: {} });
  }
  const requestedTools = input.selection?.tools === undefined ? [...allowed].filter((tool) => available.has(tool)) : strings(input.selection.tools);
  const pluginRequests = input.selection?.plugins === undefined
    ? [...new Set(requestedTools.map((tool) => available.get(tool)?.plugin_id).filter((pluginId): pluginId is string => Boolean(pluginId) && pluginId !== "control-plane.builtin"))].map((pluginId) => ({ plugin_id: pluginId, tools: requestedTools.filter((tool) => available.get(tool)?.plugin_id === pluginId) }))
    : input.selection.plugins;
  if (input.selection?.plugins !== undefined && input.selection.plugins.length === 0 && requestedTools.some((tool) => available.get(tool)?.plugin_id && available.get(tool)?.plugin_id !== "control-plane.builtin")) fail("delegation_plugin_pin_required", "Plugin tools require an explicit plugin selection.");
  const pluginStatuses = new Map(getCapabilityPluginHost().listPlugins().map((plugin) => [plugin.plugin_id, plugin]));
  for (const request of pluginRequests) {
    const plugin = pluginStatuses.get(request.plugin_id);
    if (!plugin || !plugin.loaded || plugin.status !== "ready") fail("delegation_plugin_unavailable", `Plugin ${request.plugin_id} is unavailable.`, [request.plugin_id]);
    for (const tool of strings(request.tools)) requestedTools.push(tool);
    const pluginDescriptors = strings(request.tools).map((tool) => available.get(tool)).filter((item): item is CapabilityDescriptor => Boolean(item));
    const scopes = [...new Set(pluginDescriptors.flatMap((item) => item.permission_scopes))];
    const sourceDigest = String(pluginDescriptors[0]?.metadata?.authorization_digest || digest(plugin?.capabilities || []));
    if (scopes.length && plugin && plugin.source !== "bundled" && !hasCapabilityGrant({ workspace_id: input.workspaceId, subject_kind: "plugin", subject_id: request.plugin_id, version: plugin.version, digest: sourceDigest }, scopes)) fail("delegation_plugin_grant_missing", `Plugin ${request.plugin_id} has no active permission grant.`, scopes);
  }
  const selectedTools = [...new Set(requestedTools)];
  const missing = selectedTools.filter((tool) => !allowed.has(tool) || !available.has(tool));
  if (missing.length) fail("delegation_tool_unavailable", `Delegation tools are unavailable or outside parent authority: ${missing.join(", ")}.`, missing);
  for (const request of pluginRequests) {
    const descriptorTools = selectedTools.filter((tool) => available.get(tool)?.plugin_id === request.plugin_id);
    const unknown = strings(request.tools).filter((tool) => !descriptorTools.includes(tool));
    if (unknown.length) fail("delegation_plugin_tool_mismatch", `Plugin ${request.plugin_id} does not own selected tools: ${unknown.join(", ")}.`, unknown);
  }
  const unpinnedTools = selectedTools.filter((tool) => {
    const pluginId = available.get(tool)?.plugin_id;
    return pluginId && pluginId !== "control-plane.builtin" && !pluginRequests.some((request) => request.plugin_id === pluginId && strings(request.tools).includes(tool));
  });
  if (unpinnedTools.length) fail("delegation_plugin_pin_required", `Plugin tools require an explicit plugin selection: ${unpinnedTools.join(", ")}.`, unpinnedTools);
  const parentSkills = parent.skill_policy.locked_skills.map((skill) => `${skill.skill_id}${skill.version ? `@${skill.version}` : ""}`);
  const templateSkills = template?.skill_policy.locked_skills.map((skill) => `${skill.skill_id}${skill.version ? `@${skill.version}` : ""}`) || parentSkills;
  const skillIds = input.selection?.skills === undefined ? templateSkills : strings(input.selection.skills);
  const parentLocked = new Set(parentSkills);
  const templateLocked = new Set(templateSkills);
  if (!parent.skill_policy.dynamic_activation || (template && !template.skill_policy.dynamic_activation)) {
    const unexpected = skillIds.filter((skill) => (!parent.skill_policy.dynamic_activation && !parentLocked.has(skill)) || (template && !template.skill_policy.dynamic_activation && !templateLocked.has(skill)));
    if (unexpected.length) fail("delegation_skill_dynamic_disabled", `Dynamic Skill activation is disabled for: ${unexpected.join(", ")}.`, unexpected);
  }
  const deniedSkills = new Set([...parent.skill_policy.denied_skills, ...(template?.skill_policy.denied_skills || [])]);
  const selectedSkills = skillSelection(input.workspaceId, skillIds, new Set(selectedTools), deniedSkills);
  const snapshotSelection: DelegationCapabilitySelectionSnapshot = {
    tools: [...selectedTools].sort(),
    skills: selectedSkills.map(({ item, packageDigest }) => ({ skill_id: item.skill_id, version: item.version, package_digest: packageDigest })),
    plugins: pluginRequests.map((request) => { const plugin = pluginStatuses.get(request.plugin_id)!; return { plugin_id: request.plugin_id, version: plugin.version, source_digest: String(available.get(request.tools[0] || "")?.metadata?.authorization_digest || digest(plugin.capabilities)), tools: strings(request.tools).sort() }; }),
    template_binding_id: template?.binding_id || null,
    template_agent_id: template?.agent_id || null,
    task_scoped: input.taskScoped === undefined ? !template : input.taskScoped,
  };
  const base = template || parent;
  const parentProjects = parent.workspace_policy.allowed_project_ids;
  const baseProjects = base.workspace_policy.allowed_project_ids;
  if (parentProjects.length && baseProjects.length && !parentProjects.some((id) => baseProjects.includes(id))) fail("delegation_workspace_scope_empty", "Parent and template workspace scopes have no intersection.");
  const restrictGlobs = (parentGlobs: string[] = [], baseGlobs: string[] = []) => parentGlobs.includes("**/*") ? [...baseGlobs] : baseGlobs.includes("**/*") ? [...parentGlobs] : [...new Set(baseGlobs.filter((glob) => parentGlobs.includes(glob)))];
  const derived = normalizeAgentBindingSnapshot({ ...base, binding_id: `binding_${randomUUID()}`, binding_mode: "pinned", agent_name: input.name?.trim() || base.agent_name, agent_role: snapshotSelection.task_scoped ? (input.role || "worker") : (template?.agent_role === "orchestrator" ? (input.role || "worker") : (template?.agent_role || input.role || "worker")), tool_policy: { ...base.tool_policy, allowed_tools: [...selectedTools].sort(), denied_tools: [...new Set([...parent.tool_policy.denied_tools, ...base.tool_policy.denied_tools])] }, capability_policy: { ...(base.capability_policy || { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] }), delegation_tools: [] }, skill_policy: { ...base.skill_policy, locked_skills: selectedSkills.map(({ item }) => ({ skill_id: item.skill_id, version: item.version })), dynamic_activation: false }, workspace_policy: { ...base.workspace_policy, read: parent.workspace_policy.read && base.workspace_policy.read, write: parent.workspace_policy.write && base.workspace_policy.write, allowed_project_ids: parentProjects.length ? baseProjects.filter((id) => parentProjects.includes(id)) : [...baseProjects], read_globs: restrictGlobs(parent.workspace_policy.read_globs, base.workspace_policy.read_globs), write_globs: restrictGlobs(parent.workspace_policy.write_globs, base.workspace_policy.write_globs), deny_globs: [...new Set([...(parent.workspace_policy.deny_globs || []), ...(base.workspace_policy.deny_globs || [])])] }, capability_selection: snapshotSelection });
  if (input.modelRequirement) {
    const route = createAgentBindingSnapshot({ workspaceId: input.workspaceId, agentId: base.agent_id, agentVersion: base.agent_version,
      modelRequirement: input.modelRequirement, defaultRoute: input.defaultRoute,
      requiredTools: derived.tool_policy.allowed_tools.filter(tool => !derived.tool_policy.denied_tools.includes(tool)),
    });
    Object.assign(derived, { provider_id: route.provider_id, provider_connection_id: route.provider_connection_id,
      model: route.model, model_deployment_id: route.model_deployment_id, connection_revision: route.connection_revision,
      resolved_route: route.resolved_route, model_routing_policy: route.model_routing_policy });
  }
  return saveAgentBindingSnapshot(derived);
}

export function assertDelegationCapabilitySelection(binding: AgentBindingSnapshot, workspaceId: string): void {
  const selection = binding.capability_selection;
  if (!selection) return;
  const catalog = listDelegationCapabilities({ workspaceId, parentBinding: binding });
  const availableTools = new Set(catalog.tools.map((tool) => tool.capability_id));
  const missingTools = selection.tools.filter((tool) => binding.tool_policy.denied_tools.includes(tool) || (!availableTools.has(tool) && !delegationToolNames(workspaceId).includes(tool)));
  if (missingTools.length) fail("delegation_snapshot_replaced", `Pinned delegation tools are no longer available: ${missingTools.join(", ")}.`, missingTools);
  for (const skill of selection.skills) {
    const current = getSkillHost().getPackage(workspaceId, skill.skill_id);
    if (!current || current.status.status !== "ready" || current.status.version !== skill.version || current.packageDigest !== skill.package_digest) fail("delegation_snapshot_replaced", `Pinned Skill ${skill.skill_id} was replaced or disabled.`, [skill.skill_id]);
  }
  const plugins = new Map(getCapabilityPluginHost().listPlugins().map((plugin) => [plugin.plugin_id, plugin]));
  for (const plugin of selection.plugins) {
    const current = plugins.get(plugin.plugin_id);
    if (!current || current.status !== "ready" || !current.loaded || current.version !== plugin.version) fail("delegation_snapshot_replaced", `Pinned plugin ${plugin.plugin_id} was replaced or disabled.`, [plugin.plugin_id]);
    const currentDescriptors = getCapabilityRegistry().listCapabilities(workspaceId).filter((item) => item.plugin_id === plugin.plugin_id);
    const currentDigest = String(currentDescriptors[0]?.metadata?.authorization_digest || digest(current.capabilities));
    if (currentDigest !== plugin.source_digest) fail("delegation_snapshot_replaced", `Pinned plugin ${plugin.plugin_id} source changed.`, [plugin.plugin_id]);
  }
}
