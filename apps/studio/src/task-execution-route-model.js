export const TASK_EXECUTION_ROUTE_MODES = ["auto", "direct", "template"];

export function normalizeTaskExecutionRoutePreference(value = {}) {
  const mode = TASK_EXECUTION_ROUTE_MODES.includes(value?.mode) ? value.mode : "auto";
  const templateId = mode === "template" && typeof value?.template_id === "string"
    ? value.template_id.trim()
    : "";
  return {
    schema_version: 1,
    mode: mode === "template" && !templateId ? "auto" : mode,
    template_id: templateId || null,
    template_version: Number.isInteger(value?.template_version) ? value.template_version : null,
    source: ["default", "user", "library", "command"].includes(value?.source) ? value.source : "default",
    reason: typeof value?.reason === "string" ? value.reason.trim() || null : null,
    updated_at: typeof value?.updated_at === "string" ? value.updated_at : null,
  };
}

export function taskExecutionRoutePreference(detail, planner = {}) {
  const persisted = detail?.session?.metadata?.task_execution_route;
  if (persisted && typeof persisted === "object" && !Array.isArray(persisted)) {
    return normalizeTaskExecutionRoutePreference(persisted);
  }
  if (planner.templateLocked && typeof planner.templateId === "string" && planner.templateId.trim()) {
    return normalizeTaskExecutionRoutePreference({
      mode: "template",
      template_id: planner.templateId,
      source: "user",
    });
  }
  if (planner.executionRouteMode === "direct") {
    return normalizeTaskExecutionRoutePreference({ mode: "direct", source: "user" });
  }
  return normalizeTaskExecutionRoutePreference({ mode: "auto" });
}

export function buildTaskExecutionRouteModel({ detail = null, planner = {}, templates = [] } = {}) {
  const preference = taskExecutionRoutePreference(detail, planner);
  const decision = detail?.execution_shape_decision ||
    detail?.orchestration_state?.current_decision ||
    null;
  const proposalDecision = detail?.dag_proposal?.orchestration_decision || null;
  const selectedTemplateId = proposalDecision?.selected_template_id ||
    detail?.mission_spec?.route?.selectedTemplateId ||
    detail?.mission_spec_contract?.route?.selectedTemplateId ||
    preference.template_id ||
    null;
  const template = templates.find((item) => item.template_id === selectedTemplateId) || null;
  const actualMode = proposalDecision?.mode ||
    (decision?.selected_shape === "durable_dag" && selectedTemplateId ? "template" : null) ||
    (decision?.selected_shape === "durable_dag" ? "dynamic" : null) ||
    (decision?.selected_shape === "delegated" ? "delegated" : null) ||
    decision?.selected_shape ||
    (preference.mode === "template" ? "template" : preference.mode === "direct" ? "direct" : "pending");
  const locked = Boolean(
    detail?.session?.confirmed_proposal_id ||
    detail?.session?.latest_run_id ||
    ["running", "completed", "failed", "cancelled"].includes(String(detail?.agent_dag?.status || "")),
  );
  const recommended = decision?.selection_status === "recommended" ||
    (actualMode === "pending" && decision?.recommended_shape && decision.recommended_shape !== "direct");
  const reason = proposalDecision?.reason || decision?.reason || preference.reason || (
    preference.mode === "template"
      ? "This Task is pinned to a published Workflow selected by the user."
      : preference.mode === "direct"
        ? "The user asked the Main Agent to keep this Task direct."
        : "My Mate will choose the smallest suitable execution path."
  );
  return {
    preference,
    actualMode,
    selectedTemplateId,
    selectedTemplateVersion: template?.version || preference.template_version || null,
    selectedTemplateName: template?.name || selectedTemplateId || null,
    locked,
    recommended,
    reason,
    canChange: !locked,
  };
}

export function taskExecutionRouteLabel(model) {
  if (model.actualMode === "template") {
    const version = model.selectedTemplateVersion ? ` v${model.selectedTemplateVersion}` : "";
    return model.recommended
      ? `Suggested: ${model.selectedTemplateName || "Workflow"}${version}`
      : `Workflow: ${model.selectedTemplateName || "Selected"}${version}`;
  }
  if (model.actualMode === "dynamic") return "Dynamic DAG";
  if (model.actualMode === "delegated") return "Delegated";
  if (model.actualMode === "direct") return "Direct";
  return "Auto";
}

export function parseWorkflowCommand(input, templates = []) {
  const text = typeof input === "string" ? input.trim() : "";
  const match = text.match(/^\/workflow(?:\s+(.+))?$/iu);
  if (!match) return null;
  const argument = String(match[1] || "").trim();
  if (!argument) return { kind: "open_picker" };
  if (/^auto$/iu.test(argument)) return { kind: "select", mode: "auto", templateId: null };
  if (/^(?:none|direct)$/iu.test(argument)) return { kind: "select", mode: "direct", templateId: null };
  const normalized = argument.toLocaleLowerCase();
  const published = templates.filter((item) => item.status === "published");
  const exact = published.find((item) =>
    String(item.template_id || "").toLocaleLowerCase() === normalized ||
    String(item.name || "").toLocaleLowerCase() === normalized);
  if (exact) return { kind: "select", mode: "template", templateId: exact.template_id };
  const matches = published.filter((item) =>
    String(item.template_id || "").toLocaleLowerCase().includes(normalized) ||
    String(item.name || "").toLocaleLowerCase().includes(normalized));
  return matches.length === 1
    ? { kind: "select", mode: "template", templateId: matches[0].template_id }
    : { kind: "not_found", query: argument, matches };
}
