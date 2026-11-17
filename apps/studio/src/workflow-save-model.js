// "Save as workflow": turns a completed task's workflow into a reusable one.
// Only the steps and how they connect are kept. Results, files and the task's
// own wording stay behind, and each step's model can be changed on every reuse.

const SETTLED = new Set(["completed", "skipped"]);

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

/** Mirrors the server rule so the button only shows when saving can succeed; the server still decides. */
export function canSaveRuntimeAsWorkflow(runtime) {
  const dag = runtime?.dag;
  if (!dag?.dag_id || dag.status !== "completed") return false;
  const nodes = Array.isArray(dag.nodes) ? dag.nodes : [];
  return nodes.some((node) => node.status === "completed") && nodes.every((node) => SETTLED.has(node.status));
}

export function saveWorkflowRequest(dagId, { name = "" } = {}) {
  const trimmed = String(name || "").trim();
  return { dag_id: dagId, ...(trimmed ? { name: trimmed } : {}) };
}

const FAILURE_NOTICES = {
  dag_not_completed: "Only a finished task can be saved as a workflow.",
  dag_nodes_not_settled: "Some steps did not finish, so this task cannot be saved as a workflow.",
  definition_not_found: "This task was not planned from a confirmed workflow, so there is nothing to save.",
  template_roundtrip_mismatch: "This workflow could not be saved faithfully, so nothing was saved.",
  template_exists: "A workflow with that name already exists.",
};

/** One plain sentence for what happened; never raw error codes. */
export function saveWorkflowNotice(outcome) {
  if (outcome?.error) {
    return FAILURE_NOTICES[outcome.error.code] || "The workflow could not be saved. Nothing was changed.";
  }
  const name = outcome?.template?.name || "Workflow";
  return outcome?.publish_status === "governance_required"
    ? `${name} was saved as a draft. Your workspace requires approval before it can be reused.`
    : outcome?.publish_status === "draft_requested"
      ? `${name} was saved as a draft.`
      : `${name} was saved. You can pick it when starting a new task.`;
}

export function renderSaveWorkflowButton(runtime, { saving = false, saved = false } = {}) {
  if (!canSaveRuntimeAsWorkflow(runtime)) return "";
  const dagId = escapeHtml(runtime.dag.dag_id);
  if (saved) return `<span class="badge success" data-workflow-saved="${dagId}">Saved as workflow</span>`;
  return `<button type="button" class="secondary compact-button" data-action="save-task-workflow" data-dag-id="${dagId}" ${saving ? "disabled aria-busy=\"true\"" : ""}>${saving ? "Saving…" : "Save as workflow"}</button>`;
}
