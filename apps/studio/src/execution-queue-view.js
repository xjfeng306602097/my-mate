import { genericStatusTone } from "./lifecycle-status-model.js";

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function defaultGetExecutionQueueItems(detail) {
  const approvals = Array.isArray(detail?.pending_approvals) ? detail.pending_approvals : [];
  const humanInputs = Array.isArray(detail?.pending_human_inputs) ? detail.pending_human_inputs : [];
  const interventions = Array.isArray(detail?.interventions) ? detail.interventions : [];
  const dagPatches = Array.isArray(detail?.dag_patches) ? detail.dag_patches : [];
  return [...approvals, ...humanInputs, ...interventions, ...dagPatches];
}

export function renderExecutionQueuePanelView(detail, {
  getExecutionQueueItems = defaultGetExecutionQueueItems,
  escapeHtml = defaultEscapeHtml,
  statusTone = genericStatusTone,
  isActionLoading = () => false,
  renderHumanInputSchemaForm = () => "",
  renderPatchReviewSummary = () => "",
  renderPatchOperationReview = () => "",
  renderPatchOutcomeReview = () => "",
  renderPatchTopologyComparison = () => "",
  renderPatchGraphPreview = () => "",
} = {}) {
  const approvals = Array.isArray(detail?.pending_approvals) ? detail.pending_approvals : [];
  const humanInputs = Array.isArray(detail?.pending_human_inputs)
    ? detail.pending_human_inputs
    : [];
  const interventions = Array.isArray(detail?.interventions) ? detail.interventions : [];
  const dagPatches = Array.isArray(detail?.dag_patches) ? detail.dag_patches : [];
  const items = getExecutionQueueItems(detail);
  const workspace = detail?.workspace_state || {};
  const latestSubtask = workspace.latest_subtask || null;

  return `
    <section class="subpanel execution-queue-panel" data-workspace-focus="execution-queue">
      <div class="subpanel-header">
        <strong>Interventions & Gates</strong>
        <span class="badge ${items.length ? "warn" : "neutral"}">${escapeHtml(String(items.length))}</span>
      </div>
      ${
        latestSubtask
          ? `
            <div class="execution-queue-highlight">
              <strong>${escapeHtml(latestSubtask.node_name || "Latest subtask")}</strong>
              <span class="badge ${statusTone(latestSubtask.status || "pending")}">${escapeHtml(latestSubtask.status || "pending")}</span>
              <small>${escapeHtml(latestSubtask.progress_message || "No progress detail yet.")}</small>
            </div>
          `
          : ""
      }
      <div class="execution-queue-list">
        ${approvals
          .map((approval) => {
            const approveLoading = isActionLoading("approval-approve", approval.approval_id);
            const rejectLoading = isActionLoading("approval-reject", approval.approval_id);
            return `
              <div class="execution-queue-item">
                <div class="execution-ledger-head">
                  <strong>${escapeHtml(approval.summary || approval.approval_id || "Approval required")}</strong>
                  <span class="badge ${statusTone(approval.status || "waiting_human")}">${escapeHtml(approval.status || "pending")}</span>
                </div>
                <p>${escapeHtml(approval.kind || "Human review")}</p>
                <div class="orchestrator-actions execution-inline-actions">
                  <button class="secondary" data-action="approve-approval" data-approval-id="${escapeHtml(approval.approval_id)}" ${approveLoading ? "disabled" : ""}>${approveLoading ? "Saving..." : approval.reconciliation_type ? "Allow retry" : "Approve"}</button>
                  <button class="secondary danger-action" data-action="reject-approval" data-approval-id="${escapeHtml(approval.approval_id)}" ${rejectLoading ? "disabled" : ""}>${rejectLoading ? "Saving..." : approval.reconciliation_type ? "Record failure" : "Reject"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
        ${humanInputs
          .map((input) => {
            const submitLoading = isActionLoading("human-input-submit", input.input_request_id);
            return `
              <div class="execution-queue-item">
                <div class="execution-ledger-head">
                  <strong>${escapeHtml(input.summary || input.input_request_id || "Human input required")}</strong>
                  <span class="badge ${statusTone(input.status || "waiting_human")}">${escapeHtml(input.status || "pending")}</span>
                </div>
                <p>${escapeHtml(input.node_name || "Submit structured input to resume the waiting node.")}</p>
                ${renderHumanInputSchemaForm(input)}
                <div class="orchestrator-actions execution-inline-actions">
                  <button class="secondary" data-action="submit-human-input" data-input-request-id="${escapeHtml(input.input_request_id)}" ${submitLoading ? "disabled" : ""}>${submitLoading ? "Submitting..." : "Submit input"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
        ${dagPatches
          .map((patch) => {
            const confirmLoading = isActionLoading("patch-confirm", patch.patch_id);
            const rejectLoading = isActionLoading("patch-reject", patch.patch_id);
            const canConfirm =
              patch.status !== "applied" &&
              patch.status !== "applied_with_errors" &&
              patch.status !== "rejected" &&
              patch.status !== "unsupported" &&
              patch.apply_supported;
            const canReject =
              patch.status !== "applied" &&
              patch.status !== "applied_with_errors" &&
              patch.status !== "rejected" &&
              patch.status !== "unsupported";
            return `
              <div class="execution-queue-item">
                <div class="execution-ledger-head">
                  <strong>${escapeHtml(patch.summary || patch.patch_id || "Runtime patch")}</strong>
                  <span class="badge ${statusTone(patch.status || "pending")}">${escapeHtml(patch.status || "proposed")}</span>
                </div>
                <p>${escapeHtml(patch.reason || "Patch proposal generated from a runtime intervention.")}</p>
                ${renderPatchReviewSummary(patch)}
                ${renderPatchOperationReview(patch)}
                ${renderPatchOutcomeReview(patch)}
                ${renderPatchTopologyComparison(patch)}
                ${renderPatchGraphPreview(patch)}
                <div class="orchestrator-actions execution-inline-actions">
                  <button class="secondary" data-action="confirm-patch" data-patch-id="${escapeHtml(patch.patch_id)}" ${confirmLoading || !canConfirm ? "disabled" : ""}>${confirmLoading ? "Applying..." : "Confirm patch"}</button>
                  <button class="secondary danger-action" data-action="reject-patch" data-patch-id="${escapeHtml(patch.patch_id)}" ${rejectLoading || !canReject ? "disabled" : ""}>${rejectLoading ? "Rejecting..." : "Reject patch"}</button>
                </div>
              </div>
            `;
          })
          .join("")}
        ${interventions
          .map(
            (intervention) => `
              <div class="execution-queue-item">
                <div class="execution-ledger-head">
                  <strong>${escapeHtml(intervention.summary || intervention.intervention_id || "Intervention")}</strong>
                  <span class="badge ${statusTone(intervention.status || "pending")}">${escapeHtml(intervention.status || "recorded")}</span>
                </div>
                <p>${escapeHtml(intervention.interpreted_intent || intervention.content || "Runtime guidance was recorded for the orchestrator.")}</p>
                <small>${escapeHtml(intervention.kind || "guidance")}</small>
              </div>
            `,
          )
          .join("")}
        ${
          !approvals.length && !humanInputs.length && !dagPatches.length && !interventions.length && !items.length
            ? '<p class="muted">No approvals, human inputs, interventions, or runtime patches are waiting.</p>'
            : ""
        }
      </div>
    </section>
  `;
}
