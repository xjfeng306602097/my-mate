function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringList(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : [];
}

function toolsRequestWorkspaceWrite(tools) {
  return stringList(tools).some((tool) => {
    const normalized = tool.toLowerCase();
    return normalized.startsWith("workspace_") && /write|apply|patch|delete|move|rename|run_command/u.test(normalized);
  });
}

export function proposalRequiresWorkspaceWrite(proposal = {}, assignments = []) {
  const durableProposal = record(proposal);
  const capabilityRequirements = Array.isArray(durableProposal.capability_plan?.requirements)
    ? durableProposal.capability_plan.requirements
    : [];
  if (capabilityRequirements.some((requirement) => requirement?.permission_policy?.workspace_write === true)) {
    return true;
  }

  const canonicalNodes = Array.isArray(durableProposal.dag_definition?.nodes)
    ? durableProposal.dag_definition.nodes
    : [];
  const draftNodes = Array.isArray(durableProposal.dag_draft?.draft_template?.nodes)
    ? durableProposal.dag_draft.draft_template.nodes
    : [];
  return [...assignments, ...canonicalNodes, ...draftNodes].some((node) =>
    node?.permission_ceiling?.workspace_write === true ||
    toolsRequestWorkspaceWrite(node?.allowed_tools) ||
    toolsRequestWorkspaceWrite(node?.config?.allowed_tools)
  );
}

function workspaceAuthorizationError(cause = null) {
  const detail = cause?.message ? ` ${cause.message}` : "";
  return Object.assign(
    new Error(`Sandbox edit authorization is required before this DAG can start.${detail}`),
    {
      code: "desktop_workspace_write_authorization_required",
      stage: "workspace_authorization",
      recoverable: true,
      cause,
    },
  );
}

export async function confirmProposalAfterWorkspaceAuthorization(input) {
  const requiresWorkspaceWrite = proposalRequiresWorkspaceWrite(input.proposal, input.assignments);
  if (requiresWorkspaceWrite) {
    let binding = null;
    try {
      binding = await input.ensureWorkspaceBinding(input.sessionId, "sandbox-write");
    } catch (error) {
      throw workspaceAuthorizationError(error);
    }
    if (!binding || binding.access !== "sandbox-write" || (binding.status && binding.status !== "active")) {
      throw workspaceAuthorizationError();
    }
  }

  await input.saveAssignments();
  return input.confirmProposal();
}
