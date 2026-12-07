import {
  evaluateAgentVersionReadiness,
  getAgentVersion,
  getPublishedAgentVersion,
  listAgentDefinitions,
  resolveSessionAgentBinding,
} from "./agent-runtime-store.js";
import {
  orchestrationFactId,
  saveAgentCapabilityPlan,
} from "./orchestration-fact-store.js";
import { listSkills } from "./registry-store.js";
import { getSkillHost } from "./skill-host.js";
import type {
  AgentCapabilityCandidate,
  AgentCapabilityGap,
  AgentCapabilityPlanRecord,
  AgentRequirement,
  AgentVersionRecord,
  ModelRequirement,
  AgentBindingSnapshot,
  AgentTaskRecord,
} from "./types.js";
import { normalizeModelRequirement, resolveAgentRoute } from "./provider-model-resolution.js";
import { getProviderConnection } from "./provider-connection-store.js";
import { isPlainObject, nowIso } from "./utils.js";
import { agentRolesCompatible } from "./agent-role-policy.js";
import { isAgentAvailableForRealTask } from "./test-fixture-policy.js";
import { effectiveAgentTaskTools } from "./agent-task-file-contract.js";
import { getSession } from "./session-store.js";
import { getCapabilityRegistry } from "./capability-registry.js";

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
}

function normalized(values: string[]): string[] {
  return strings(values).map((value) => value.toLocaleLowerCase());
}

function availableSkillIds(workspaceId: string): string[] {
  return [
    ...listSkills("active").map((skill) => skill.skill_id),
    ...getSkillHost().listPackages(workspaceId)
      .filter((skill) => skill.status === "ready" && skill.enabled)
      .map((skill) => skill.skill_id),
  ];
}

export function requiredSkillTools(workspaceId: string, skillIds: string[]): string[] {
  const requested = new Set(skillIds.map((skillId) => skillId.toLocaleLowerCase()));
  if (!requested.size) return [];
  const tools = [
    ...listSkills("active").map((skill) => ({ skillId: skill.skill_id, allowedTools: skill.allowed_tools })),
    ...getSkillHost().listPackages(workspaceId)
      .filter((skill) => skill.status === "ready" && skill.enabled)
      .map((skill) => ({ skillId: skill.skill_id, allowedTools: skill.allowed_tools })),
  ];
  return [...new Set(tools
    .filter((skill) => requested.has(skill.skillId.toLocaleLowerCase()))
    .flatMap((skill) => skill.allowedTools))];
}

function agentCapabilities(
  definitionMetadata: Record<string, unknown>,
  version: AgentVersionRecord,
): string[] {
  return strings([
    version.role,
    ...strings(version.capability_policy?.capability_tags),
    ...strings(definitionMetadata.capability_tags),
    ...strings(version.metadata.capability_tags),
  ]);
}

function candidateFor(input: {
  requirement: AgentRequirement;
  agentId: string;
  agentName: string;
  definitionMetadata: Record<string, unknown>;
  version: AgentVersionRecord;
  availableToolNames?: Iterable<string>;
  defaultRoute?: { provider_connection_id: string; model: string } | null;
  orchestratorBinding?: AgentBindingSnapshot;
  parentTasks?: AgentTaskRecord[];
}): { candidate: AgentCapabilityCandidate; routeMatchTier: 0 | 1 | 2 | 3 } {
  const candidateRole = input.requirement.node_id && input.version.role === "orchestrator"
    && (input.requirement.role === "worker" || input.requirement.role === "specialist")
    ? input.requirement.role : input.version.role;
  const modelRequirement = normalizeModelRequirement(input.requirement.model_requirement, input.requirement.model_constraints.model);
  const effectiveRequirement: ModelRequirement | null = modelRequirement ? {
    ...modelRequirement,
    provider_connection_id: modelRequirement.provider_connection_id || input.requirement.model_constraints.provider_connection_id,
    minimum_context_window: Math.max(modelRequirement.minimum_context_window || 0, input.requirement.model_constraints.minimum_context_window || 0) || null,
  } : (input.requirement.model_constraints.provider_connection_id || input.requirement.model_constraints.minimum_context_window) ? {
    mode: "inherit", model: null, provider_connection_id: input.requirement.model_constraints.provider_connection_id,
    minimum_context_window: input.requirement.model_constraints.minimum_context_window,
    minimum_output_tokens: null, required_capabilities: [], fallback: "forbid",
  } : null;
  const effectiveTools = effectiveAgentTaskTools({
    binding: input.version,
    allowedTools: input.requirement.required_tools_explicit === true ? input.requirement.required_tools : undefined,
    orchestratorBinding: input.orchestratorBinding,
    parentTasks: input.parentTasks,
    availableToolNames: input.availableToolNames,
  });
  const requiredTools = [...new Set([
    ...(input.requirement.required_tools_explicit === false
      ? effectiveTools
      : input.requirement.required_tools),
    ...requiredSkillTools(input.version.workspace_id, input.requirement.required_skills),
  ])];
  const route = effectiveRequirement ? resolveAgentRoute({
    workspaceId: input.version.workspace_id, modelPolicy: input.version.model_policy,
    requirement: effectiveRequirement, defaultRoute: input.defaultRoute, requiredTools,
  }) : null;
  const readiness = evaluateAgentVersionReadiness({ ...input.version, tool_policy: { ...input.version.tool_policy, allowed_tools: effectiveTools } }, {
    workspaceId: input.version.workspace_id,
    availableToolNames: input.availableToolNames,
    modelRequirement: effectiveRequirement,
    defaultRoute: input.defaultRoute,
    requiredTools,
  });
  const availableCapabilities = normalized([
    ...agentCapabilities(input.definitionMetadata, { ...input.version, role: candidateRole }),
    ...(effectiveTools.includes("web_search") && effectiveTools.includes("web_fetch") ? ["web_research"] : []),
  ]);
  const matchedCapabilities = input.requirement.capability_tags.filter((capability) =>
    availableCapabilities.includes(capability.toLocaleLowerCase()),
  );
  const missingCapabilities = input.requirement.capability_tags.filter((capability) =>
    !availableCapabilities.includes(capability.toLocaleLowerCase()),
  );
  const deniedSkills = new Set(input.version.skill_policy.denied_skills.map((skill) => skill.toLocaleLowerCase()));
  const availableSkills = new Set([
    ...input.version.skill_policy.locked_skills.map((skill) => skill.skill_id.toLocaleLowerCase()),
    ...(input.version.skill_policy.dynamic_activation
      ? availableSkillIds(input.version.workspace_id)
        .map((skillId) => skillId.toLocaleLowerCase())
        .filter((skillId) => !deniedSkills.has(skillId))
      : []),
  ]);
  const availableTools = new Set(effectiveTools.map((tool) => tool.toLocaleLowerCase()));
  const missingSkills = input.requirement.required_skills.filter(
    (skill) => !availableSkills.has(skill.toLocaleLowerCase()),
  );
  const missingTools = requiredTools.filter(
    (tool) => !availableTools.has(tool.toLocaleLowerCase()),
  );
  const issues = [...readiness.issues];
  if (modelRequirement?.provider_connection_id && input.requirement.model_constraints.provider_connection_id
    && modelRequirement.provider_connection_id !== input.requirement.model_constraints.provider_connection_id) {
    issues.push("Model requirement conflicts with the required Provider Connection.");
  }
  if (input.requirement.permission_policy.workspace_read && !input.version.workspace_policy.read) {
    issues.push("Workspace read permission is unavailable.");
  }
  if (input.requirement.permission_policy.workspace_write && !input.version.workspace_policy.write) {
    issues.push("Workspace write permission is unavailable.");
  }
  if (
    input.requirement.isolation_requirement !== "auto" &&
    input.version.runtime_policy.sandbox !== input.requirement.isolation_requirement
  ) {
    issues.push(`Required ${input.requirement.isolation_requirement} isolation is unavailable.`);
  }
  const roleMatches = agentRolesCompatible(input.requirement.role, candidateRole);
  let routeMatchTier: 0 | 1 | 2 | 3 = 0;
  if (route?.status === "resolved" && route.route) {
    const resolved = route.route;
    const requestedModel = effectiveRequirement?.model || null;
    const requestedConn = effectiveRequirement?.provider_connection_id || null;
    const connection = getProviderConnection(resolved.provider_connection_id);
    const aliases = isPlainObject(connection?.metadata?.model_aliases)
      ? connection!.metadata.model_aliases as Record<string, unknown>
      : null;
    const matchesRequestedModel = requestedModel !== null && (
      resolved.model === requestedModel
      || (aliases !== null && Object.hasOwn(aliases, requestedModel) && aliases[requestedModel] === resolved.model)
    );
    const matchesRequestedConn = !requestedConn || resolved.provider_connection_id === requestedConn;
    const matchesPolicyModel = Boolean(input.version.model_policy.model)
      && resolved.model === input.version.model_policy.model
      && (!input.version.model_policy.provider_connection_id
        || resolved.provider_connection_id === input.version.model_policy.provider_connection_id);
    if ((requestedModel ? matchesRequestedModel : Boolean(requestedConn)) && matchesRequestedConn) {
      routeMatchTier = 3;
    } else if (matchesPolicyModel) {
      routeMatchTier = 2;
    } else {
      routeMatchTier = 1;
    }
  } else if (!effectiveRequirement && readiness.state === "ready") {
    const matchesPolicyModel = Boolean(input.version.model_policy.model)
      && readiness.model === input.version.model_policy.model
      && (!input.version.model_policy.provider_connection_id
        || readiness.provider_connection_id === input.version.model_policy.provider_connection_id);
    routeMatchTier = matchesPolicyModel ? 2 : 1;
  }
  const preferredModelDegradationPenalty = effectiveRequirement?.mode === "preferred"
    && Boolean(effectiveRequirement.model)
    && route?.status === "resolved"
    ? (routeMatchTier === 2 ? 4 : routeMatchTier === 1 ? 8 : 0)
    : 0;
  const score = Math.max(
    0,
    100
      - (roleMatches ? 0 : 25)
      - missingCapabilities.length * 15
      - missingSkills.length * 20
      - missingTools.length * 15
      - issues.length * 10
      - preferredModelDegradationPenalty,
  );
  return {
    routeMatchTier,
    candidate: {
      ...(route?.route ? { resolved_route: route.route } : {}),
      agent_id: input.agentId,
      agent_version: input.version.version,
      agent_name: input.agentName,
      role: candidateRole,
      score,
      readiness:
        readiness.state === "ready" &&
        roleMatches &&
        missingCapabilities.length === 0 &&
        missingSkills.length === 0 &&
        missingTools.length === 0 &&
        issues.length === 0
          ? "ready"
          : "blocked",
      matched_capabilities: matchedCapabilities,
      missing_capabilities: missingCapabilities,
      missing_skills: [...new Set([...missingSkills, ...readiness.missing_skills])],
      missing_tools: [...new Set([...missingTools, ...readiness.missing_tools])],
      issues: [...new Set(issues)],
    },
  };
}

function gapsFor(requirement: AgentRequirement, candidates: AgentCapabilityCandidate[], availableTools: Set<string>): AgentCapabilityGap[] {
  const best = candidates[0] || null;
  if (!best) {
    const pinnedAgent = requirement.preferred_agent_id
      ? `${requirement.preferred_agent_id}${requirement.preferred_agent_version ? `@${requirement.preferred_agent_version}` : ""}`
      : null;
    return [{
      gap_id: orchestrationFactId("capability_gap"),
      requirement_id: requirement.requirement_id,
      kind: "agent",
      value: pinnedAgent || requirement.role || requirement.capability_tags.join(", ") || "general worker",
      blocking: true,
      resolution_hint: pinnedAgent
        ? "Publish or select an available version of this Agent, then revise the Proposal before confirmation."
        : "Create or enable an Agent before confirming the DAG proposal.",
    }];
  }
  const gaps: AgentCapabilityGap[] = [];
  if (!agentRolesCompatible(requirement.role, best.role)) {
    gaps.push({
      gap_id: orchestrationFactId("capability_gap"),
      requirement_id: requirement.requirement_id,
      kind: "agent",
      value: `Required role ${requirement.role}, but ${best.agent_id} is ${best.role}.`,
      blocking: true,
      resolution_hint: "Bind an Agent with the required role or revise the node role before confirmation.",
    });
  }
  for (const value of best.missing_capabilities) gaps.push({ gap_id: orchestrationFactId("capability_gap"), requirement_id: requirement.requirement_id, kind: "capability", value, blocking: true, resolution_hint: "Bind a better matching Agent or revise the node requirement." });
  for (const value of best.missing_skills) gaps.push({ gap_id: orchestrationFactId("capability_gap"), requirement_id: requirement.requirement_id, kind: "skill", value, blocking: true, resolution_hint: "Install and enable the Skill before execution." });
  for (const value of best.missing_tools) gaps.push({ gap_id: orchestrationFactId("capability_gap"), requirement_id: requirement.requirement_id, kind: "tool", value, blocking: true,
    resolution_hint: availableTools.has(value)
      ? "The Tool is enabled. Review the Agent, Main Agent delegation policy, and node tool whitelist; revise the Proposal after an explicit policy update."
      : "Enable the Tool through the Capability Registry." });
  for (const issue of best.issues) {
    const kind: AgentCapabilityGap["kind"] = /provider|model|credential/iu.test(issue)
      ? "provider"
      : /permission/iu.test(issue)
        ? "permission"
        : /isolation|runtime/iu.test(issue)
          ? "runtime"
          : "agent";
    gaps.push({ gap_id: orchestrationFactId("capability_gap"), requirement_id: requirement.requirement_id, kind, value: issue, blocking: true, resolution_hint: "Resolve the Agent readiness issue before execution." });
  }
  return gaps;
}

export function resolveAgentCapabilities(input: {
  workspaceId?: string;
  missionId: string;
  sessionId: string;
  missionRevisionId: string;
  requirements: AgentRequirement[];
  availableToolNames?: Iterable<string>;
  defaultRoute?: { provider_connection_id: string; model: string } | null;
  orchestratorBinding?: AgentBindingSnapshot;
  parentTasks?: AgentTaskRecord[];
  /** Gaps the caller found in the plan itself, such as a step's own tool list. */
  additionalGaps?: AgentCapabilityGap[];
  createdAt?: string;
}): AgentCapabilityPlanRecord {
  const workspaceId = input.workspaceId || "default";
  const availableToolNames = new Set(input.availableToolNames || getCapabilityRegistry().availableToolNames(workspaceId));
  const session = getSession(input.sessionId);
  const orchestratorBinding = input.orchestratorBinding || (session?.workspace_id === workspaceId && session.metadata.agent_binding_snapshot
    ? resolveSessionAgentBinding(session) : undefined);
  const definitions = listAgentDefinitions(workspaceId).filter((definition) => definition.status === "active" && isAgentAvailableForRealTask(definition) && (definition.metadata.task_scoped !== true || definition.metadata.task_session_id === input.sessionId));
  const candidates: AgentCapabilityPlanRecord["candidates"] = {};
  const selectedBindings: AgentCapabilityPlanRecord["selected_bindings"] = {};
  const gaps: AgentCapabilityGap[] = [];
  for (const requirement of input.requirements) {
    const ranked = definitions
      .filter((definition) => !requirement.preferred_agent_id || definition.agent_id === requirement.preferred_agent_id)
      .map((definition) => {
        const version = requirement.preferred_agent_version
          ? getAgentVersion(definition.agent_id, requirement.preferred_agent_version, workspaceId)
          : getPublishedAgentVersion(definition.agent_id, workspaceId);
        return version
          ? candidateFor({ requirement, agentId: definition.agent_id, agentName: definition.name, definitionMetadata: definition.metadata, version, availableToolNames, defaultRoute: input.defaultRoute, orchestratorBinding, parentTasks: input.parentTasks })
          : null;
      })
      .filter((entry): entry is { candidate: AgentCapabilityCandidate; routeMatchTier: 0 | 1 | 2 | 3 } => !!entry)
      .sort((left, right) => right.candidate.score - left.candidate.score
        || right.routeMatchTier - left.routeMatchTier
        || left.candidate.agent_name.localeCompare(right.candidate.agent_name))
      .map((entry) => entry.candidate);
    candidates[requirement.requirement_id] = ranked;
    const selected = ranked.find((candidate) => candidate.readiness === "ready") || null;
    selectedBindings[requirement.requirement_id] = selected
      ? { agent_id: selected.agent_id, agent_version: selected.agent_version, ...(selected.resolved_route ? { resolved_route: selected.resolved_route } : {}) }
      : null;
    if (!selected) gaps.push(...gapsFor(requirement, ranked, availableToolNames));
  }
  gaps.push(...(input.additionalGaps || []));
  const timestamp = input.createdAt || nowIso();
  const readyCount = Object.values(selectedBindings).filter(Boolean).length;
  const status: AgentCapabilityPlanRecord["status"] = gaps.some((gap) => gap.blocking)
    ? readyCount > 0 ? "partial" : "blocked"
    : "ready";
  const taskScopedAgentRecommended = gaps.length > 0 && gaps.every((gap) => gap.kind === "agent" || gap.kind === "capability");
  return saveAgentCapabilityPlan({
    schema_version: 1,
    plan_id: orchestrationFactId("agent_capability_plan"),
    mission_id: input.missionId,
    session_id: input.sessionId,
    mission_revision_id: input.missionRevisionId,
    requirements: input.requirements,
    candidates,
    selected_bindings: selectedBindings,
    gaps,
    status,
    task_scoped_agent_recommended: taskScopedAgentRecommended,
    created_at: timestamp,
    updated_at: timestamp,
  });
}
