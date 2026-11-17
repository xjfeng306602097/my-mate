export function buildTaskExecutionRouteRequest({ mode, templateId = null, source = "user", templates = [] } = {}) {
  const template = templates.find((item) => item.template_id === templateId) || null;
  return {
    mode,
    template_id: mode === "template" ? templateId : null,
    template_version: mode === "template" ? template?.version || null : null,
    source,
    reason: mode === "template"
      ? `The user selected published Workflow ${template?.name || templateId}.`
      : mode === "direct"
        ? "The user selected Main Agent only execution."
        : mode === "workflow"
          ? "The user asked My Mate to plan this Task as a Workflow for review."
          : "The user asked My Mate to choose the smallest suitable execution path.",
  };
}

export function taskComposerWorkflowSearchValue(template = {}) {
  const name = template.name || template.template_id;
  const stepCount = template.nodes?.length || template.node_count || 0;
  return `${name} ${template.template_id} v${template.version} ${stepCount} steps`.toLocaleLowerCase();
}

/** A workflow the person saved from a finished task (as opposed to one that shipped or was authored in the editor). */
export function isUserSavedWorkflow(template = {}) {
  const origin = template?.metadata?.promoted_from;
  return Boolean(origin) && typeof origin === "object" && !Array.isArray(origin) && typeof origin.dag_id === "string" && origin.dag_id !== "";
}

/** Saved workflows first, everything else stays under Advanced. Order inside each group is the caller's. */
export function groupWorkflowChoices(workflows = []) {
  const saved = [];
  const other = [];
  for (const template of Array.isArray(workflows) ? workflows : []) (isUserSavedWorkflow(template) ? saved : other).push(template);
  return { saved, other };
}
