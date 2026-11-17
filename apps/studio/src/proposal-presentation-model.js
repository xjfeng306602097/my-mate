const AGENT_NODE_KINDS = new Set(["agent_task", "reviewer"]);

const KIND_LABELS = {
  agent_task: "Agent step",
  reviewer: "Review step",
  human_gate: "Approval gate",
  approval: "Approval gate",
  human_input: "User input",
  condition: "Decision",
  fanout: "Parallel / loop",
  combine: "Merge results",
  reducer: "Merge results",
  tool_task: "System tool",
  end: "Finish",
};

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function parseRecord(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return record(JSON.parse(value));
  } catch {
    return {};
  }
}

function stringList(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : [];
}

function contractItems(contractValue) {
  const contract = parseRecord(contractValue);
  const artifacts = stringList(contract.expected_artifacts);
  if (artifacts.length) return artifacts;
  const required = stringList(contract.required);
  if (required.length) return required;
  const properties = Object.keys(record(contract.properties));
  if (properties.length) return properties;
  return [];
}

export function proposalNodeNeedsAgent(kind) {
  return AGENT_NODE_KINDS.has(String(kind || "agent_task"));
}

export function proposalNodeKindLabel(kind) {
  const normalized = String(kind || "agent_task");
  return KIND_LABELS[normalized] || normalized.replaceAll("_", " ");
}

export function proposalStepObjective(node = {}, configValue = {}) {
  const config = record(configValue);
  const candidates = [node.objective, config.objective, config.instruction, config.instructions, config.prompt, node.description];
  return candidates.find((item) => typeof item === "string" && item.trim())?.trim() ||
    "Complete this step using the Mission context and results from previous steps.";
}

export function proposalStepContractSummary(inputContract, outputContract) {
  const receives = contractItems(inputContract);
  const delivers = contractItems(outputContract);
  return {
    receives: receives.length ? receives : ["Mission context and upstream results"],
    delivers: delivers.length ? delivers : ["A structured result for the next step"],
  };
}

export function proposalStatusLabel(status) {
  return {
    draft: "Draft",
    review_ready: "Ready for approval",
    confirmed: "Approved",
    rejected: "Rejected",
    superseded: "Replaced",
  }[status] || "Preparing";
}

/** Surface the immutable route reviewed for an assignment, with legacy fields as fallback. */
export function proposalAssignmentRoute(assignment = {}) {
  const route = record(assignment.resolved_route);
  return {
    provider: String(route.provider_connection_id || assignment.provider || ""),
    model: String(route.model || assignment.model || ""),
  };
}

export function workflowAgentOptions(definitions, versions, readinessRecords) {
  const versionsByAgent = new Map();
  for (const version of versions) {
    const existing = versionsByAgent.get(version.agent_id);
    if (!existing || version.version > existing.version) versionsByAgent.set(version.agent_id, version);
  }
  return definitions.filter((definition) => definition.status === "active")
    .map((definition) => {
      const version = versions.find((item) => item.agent_id === definition.agent_id && item.version === (definition.published_version || definition.latest_version))
        || versionsByAgent.get(definition.agent_id) || null;
      const readiness = readinessRecords.find((item) => item.agent_id === definition.agent_id && item.agent_version === (version?.version || definition.published_version || definition.latest_version)) || null;
      return { definition, version, readiness };
    })
    .sort((left, right) => (left.definition.name || left.definition.agent_id).localeCompare(right.definition.name || right.definition.agent_id));
}

export function workflowAgentBindingSummary(options, agentId) {
  const option = options.find((item) => item.definition.agent_id === agentId);
  if (!option) return null;
  const { definition, version } = option;
  const memory = version?.memory_policy || {};
  return {
    name: definition.name || definition.agent_id,
    role: version?.role || "worker",
    version: version?.version || "draft",
    skills: version?.skill_policy?.locked_skills || [],
    tools: version?.tool_policy?.allowed_tools || [],
    memoryEnabled: memory.enabled !== false,
    recallEnabled: memory.automatic_recall !== false,
    model: version?.model_policy?.model || "Inherited routing",
  };
}

export function proposalAgentAssignmentPresentation(proposal, draft, agentOptions) {
  const assignment = (proposal?.assignments || []).find((item) => item?.node_id === draft.key && item?.agent_id === draft.agentId) || null;
  const taskScopedAssignment = assignment?.metadata?.task_scoped === true;
  return {
    taskScopedAssignment,
    knownAgent: agentOptions.some(({ definition }) => definition.agent_id === draft.agentId) || taskScopedAssignment,
    bindingSummary: workflowAgentBindingSummary(agentOptions, draft.agentId) || (taskScopedAssignment ? {
      name: assignment.node_name || draft.agentId,
      role: assignment.metadata?.role || "worker",
      version: "task-scoped",
      skills: assignment.allowed_skills || [],
      tools: assignment.allowed_tools || [],
      model: assignment.model || assignment.resolved_route?.model || "Pinned task route",
    } : null),
  };
}
