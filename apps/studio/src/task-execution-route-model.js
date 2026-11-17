import { missionSpecOf } from "./mission-projection-model.js";

export const TASK_EXECUTION_ROUTE_MODES = ["auto", "direct", "workflow", "template"];
const INTERNAL_ROUTE_TEMPLATE_IDS = new Set(["conversation-direct"]);

const NON_EXECUTABLE_NODE_KINDS = new Set([
  "end", "condition", "join", "combine", "wait", "human_gate", "approval", "human_input", "fanout",
]);

function countExecutableDelegations(detail) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const dagNodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  if (!dagNodes.length) return delegations.length;
  const kindByNode = new Map(dagNodes.map((node) => [node.node_id, node]));
  return delegations.filter((item) => {
    const node = kindByNode.get(item?.node_id);
    const kind = String(node?.kind ?? node?.node_kind ?? "").toLowerCase();
    return !NON_EXECUTABLE_NODE_KINDS.has(kind);
  }).length;
}

function executableTemplateId(value) {
  if (typeof value !== "string") return "";
  const templateId = value.trim();
  return templateId && !INTERNAL_ROUTE_TEMPLATE_IDS.has(templateId.toLocaleLowerCase()) ? templateId : "";
}

export function normalizeTaskExecutionRoutePreference(value = {}) {
  const mode = TASK_EXECUTION_ROUTE_MODES.includes(value?.mode) ? value.mode : "auto";
  const templateId = mode === "template" ? executableTemplateId(value?.template_id) : "";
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
  if (planner.executionRouteMode === "direct" || planner.executionRouteMode === "workflow") {
    return normalizeTaskExecutionRoutePreference({ mode: planner.executionRouteMode, source: "user" });
  }
  return normalizeTaskExecutionRoutePreference({ mode: "auto" });
}

export function buildTaskExecutionRouteModel({ detail = null, planner = {}, templates = [] } = {}) {
  const preference = taskExecutionRoutePreference(detail, planner);
  const sessionMetadata = detail?.session?.metadata || {};
  const persistedOrchestrationDecision = sessionMetadata.orchestration_decision || null;
  const persistedExecutionShape = typeof sessionMetadata.execution_shape_recommended === "string"
    ? {
        recommended_shape: sessionMetadata.execution_shape_recommended,
        selected_shape: sessionMetadata.execution_shape_selected || null,
        selection_status: sessionMetadata.execution_shape_status || "recommended",
        proposal_source: persistedOrchestrationDecision?.requires_dag
          ? persistedOrchestrationDecision?.mode || "dynamic"
          : null,
        reason: persistedOrchestrationDecision?.reason || null,
      }
    : null;
  const decision = detail?.execution_shape_decision ||
    detail?.orchestration_state?.current_decision ||
    persistedExecutionShape;
  const proposalDecision = detail?.dag_proposal?.orchestration_decision || null;
  const missionSpec = missionSpecOf(detail);
  const selectedTemplateId = executableTemplateId(proposalDecision?.selected_template_id) ||
    executableTemplateId(missionSpec?.route?.selectedTemplateId) ||
    executableTemplateId(preference.template_id) ||
    null;
  const template = templates.find((item) => item.template_id === selectedTemplateId) || null;
  const actualMode = proposalDecision?.mode ||
    (decision?.selected_shape === "durable_dag" && selectedTemplateId ? "template" : null) ||
    (decision?.selected_shape === "durable_dag" ? "dynamic" : null) ||
    (decision?.selected_shape === "delegated" ? "delegated" : null) ||
    decision?.selected_shape ||
    (!selectedTemplateId && !detail?.session?.confirmed_proposal_id &&
      ["completed", "cancelled"].includes(String(detail?.session?.status || "")) &&
      persistedOrchestrationDecision?.turn_execution_shape === "direct" ? "direct" : null) ||
    (preference.mode === "template"
      ? "template"
      : preference.mode === "direct"
        ? "direct"
        : preference.mode === "workflow"
          ? "dynamic"
          : "pending");
  const locked = Boolean(
    detail?.session?.active_run_ids?.length ||
    ["running", "waiting_human", "failed", "cancelled"].includes(String(detail?.session?.status || "")) ||
    ["running", "waiting_human", "paused", "failed", "cancelled"].includes(String(detail?.agent_dag?.status || "")) ||
    ["in_progress", "resumable", "waiting_human", "failed"].includes(String(detail?.task_checkpoint?.status || "")) ||
    (detail?.session?.status !== "completed" &&
      (detail?.session?.confirmed_proposal_id || detail?.session?.latest_run_id)),
  );
  const recommended = decision?.selection_status === "recommended" ||
    (actualMode === "pending" && decision?.recommended_shape && decision.recommended_shape !== "direct");
  const workflowSuggested = Boolean(
    decision?.recommended_shape === "durable_dag" &&
    decision?.selection_status === "recommended" &&
    !decision?.proposal_source &&
    !proposalDecision &&
    !["completed", "cancelled"].includes(String(detail?.session?.status || "")),
  );
  const reason = proposalDecision?.reason || decision?.reason || preference.reason || (
    preference.mode === "template"
      ? "This Task is pinned to a published Workflow selected by the user."
      : preference.mode === "direct"
        ? "The user asked the Main Agent to keep this Task direct."
        : preference.mode === "workflow"
          ? "My Mate plans this Task as a Workflow and shows you the plan before anything starts."
          : "My Mate will choose the smallest suitable execution path."
  );
  const delegatedAgentCount = countExecutableDelegations(detail);
  return {
    preference,
    actualMode,
    selectedTemplateId,
    selectedTemplateVersion: template?.version || preference.template_version || null,
    selectedTemplateName: template?.name || selectedTemplateId || null,
    locked,
    recommended,
    recommendedShape: decision?.recommended_shape || null,
    workflowSuggested,
    reason,
    delegatedAgentCount,
    canChange: !locked,
  };
}

export function taskExecutionRouteLabel(model) {
  if (model.workflowSuggested) return "Workflow suggested";
  if (model.actualMode === "template") {
    const version = model.selectedTemplateVersion ? ` v${model.selectedTemplateVersion}` : "";
    return model.recommended
      ? `Suggested: ${model.selectedTemplateName || "Workflow"}${version}`
      : `Workflow: ${model.selectedTemplateName || "Selected"}${version}`;
  }
  if (model.actualMode === "dynamic") return "Workflow";
  if (model.actualMode === "delegated") {
    const count = Number(model.delegatedAgentCount) || 0;
    return count > 0 ? `Delegated · ${count} ${count === 1 ? "agent" : "agents"}` : "Delegated";
  }
  if (model.actualMode === "direct") return "Main Agent";
  return "Auto";
}

export function taskExecutionRoutePreferenceLabel(model) {
  if (model?.preference?.mode === "direct") return "Main Agent only";
  if (model?.preference?.mode === "workflow") return "Workflow";
  if (model?.preference?.mode === "template") {
    const version = model.selectedTemplateVersion ? ` v${model.selectedTemplateVersion}` : "";
    return `Workflow: ${model.selectedTemplateName || "Selected"}${version}`;
  }
  return "Auto";
}

export function taskExecutionRouteHasOverride(model) {
  return model?.preference?.mode === "direct" || model?.preference?.mode === "workflow" || model?.preference?.mode === "template";
}

function firstExecutableTemplateId(values) {
  for (const value of values) {
    const templateId = executableTemplateId(value);
    if (templateId) return templateId;
  }
  return "";
}

export function currentPlannerTemplateId({ planner = {}, detail = null } = {}) {
  const proposal = planner.activeProposal || null;
  const missionSpec = missionSpecOf(detail);
  return firstExecutableTemplateId([
    planner.templateId,
    planner.dagDraft?.template_recommendation?.selected_template?.template_id,
    planner.dagDraft?.planner_context?.source_template_id,
    missionSpec?.route?.selectedTemplateId,
    detail?.session?.metadata?.task_execution_route?.template_id,
    proposal?.metadata?.execution_template_id,
    proposal?.dag_definition?.source?.template_id,
  ]);
}

export function buildDurableProposalCreateRequest({
  sessionId,
  inputs = {},
  templateId = "",
  planRevision = null,
  conformanceStatus = "",
} = {}) {
  const normalizedTemplateId = executableTemplateId(templateId);
  const useDynamicDraft = conformanceStatus === "failed" && !normalizedTemplateId;
  const body = { inputs };
  if (normalizedTemplateId) body.template_id = normalizedTemplateId;
  if (planRevision?.revision) {
    body.source_revision = planRevision.revision;
    body.source_option = planRevision.option;
  }
  return {
    path: `/api/sessions/${encodeURIComponent(sessionId || "")}/${useDynamicDraft ? "dag-draft" : "dag-proposals"}`,
    body: useDynamicDraft ? { inputs } : body,
  };
}

export function parseWorkflowCommand(input, templates = []) {
  const text = typeof input === "string" ? input.trim() : "";
  if (/^\/single$/iu.test(text)) return { kind: "select", mode: "direct", templateId: null };
  if (/^\/auto$/iu.test(text)) return { kind: "select", mode: "auto", templateId: null };
  const match = text.match(/^\/workflow(?:\s+(.+))?$/iu);
  if (!match) return null;
  const argument = String(match[1] || "").trim();
  if (!argument) return { kind: "open_picker" };
  if (/^auto$/iu.test(argument)) return { kind: "select", mode: "auto", templateId: null };
  if (/^(?:none|direct|single)$/iu.test(argument)) return { kind: "select", mode: "direct", templateId: null };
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
