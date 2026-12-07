function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function providerReferenceKindLabel(kind) {
  return {
    agent: "Agent",
    session: "Task",
    schedule: "Schedule",
    workflow_template: "Workflow",
    agent_run: "Agent run",
    agent_dag: "DAG run",
    workflow_run: "Workflow run",
  }[kind] || kind;
}

export function renderProviderConnectionRemovalView({
  state,
  replacementProviderConnections,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const lifecycle = state?.providerConnectionLifecycle;
  const connection = state?.registryEditor?.connection || {};
  const sourceId = connection.connectionId;
  if (!lifecycle?.open) return "";
  const persisted = (state?.providerConnections || []).find((item) => item.connection_id === sourceId);
  if ((persisted?.status || connection.status) !== "disabled") {
    return `
      <section class="provider-removal-panel" aria-live="polite">
        <div class="provider-removal-heading">
          <div><strong>Delete connection</strong><span>Disable this Connection before references can be reviewed and permanent deletion can be enabled.</span></div>
          <span class="badge warn">Disable required</span>
        </div>
        <div class="provider-delete-ready">
          <span><strong>Your configuration is still protected</strong><small>Disabling prevents future executions from selecting this Connection. Existing running work is not deleted and may still need to finish or be stopped.</small></span>
          <button class="secondary danger-action" data-action="disable-provider-connection" ${state.registryDisabling ? "disabled" : ""}>${state.registryDisabling ? "Disabling..." : "Disable and review references"}</button>
        </div>
      </section>
    `;
  }
  if (lifecycle.loading) {
    return `<section class="provider-removal-panel" aria-live="polite"><div class="provider-removal-heading"><div><strong>Checking references</strong><span>Finding Agents, tasks, schedules, workflows, and running executions.</span></div><span class="badge neutral">Scanning</span></div></section>`;
  }
  const report = lifecycle.report;
  if (!report) {
    return `<section class="provider-removal-panel"><div class="provider-removal-heading"><div><strong>Connection removal</strong><span>${escapeHtml(lifecycle.error || "Reference information is unavailable.")}</span></div><button class="secondary compact-button" data-action="inspect-provider-connection-references">Retry</button></div></section>`;
  }
  const replacements = typeof replacementProviderConnections === "function"
    ? replacementProviderConnections(sourceId)
    : [];
  const target = replacements.find((item) => item.connection_id === lifecycle.targetConnectionId) || null;
  const references = report.references || [];
  const blockers = references.filter((item) => item.blocking);
  const migratable = references.filter((item) => item.migratable);
  const referenceRows = references.length
    ? references.map((item) => `
        <div class="provider-reference-row ${item.blocking ? "blocking" : "migratable"}">
          <span class="badge ${item.blocking ? "danger" : "neutral"}">${escapeHtml(providerReferenceKindLabel(item.kind))}</span>
          <span><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(item.detail)}</small></span>
          <small>${escapeHtml(item.status)}</small>
        </div>
      `).join("")
    : `<div class="provider-reference-empty"><strong>No active references</strong><span>Historical run snapshots remain readable and do not block deletion.</span></div>`;
  const migrationControls = migratable.length && !blockers.length
    ? `<div class="provider-migration-controls">
        <label>Replacement Connection
          <select data-field="connectionRemoval.targetConnectionId">
            <option value="">Select connection</option>
            ${replacements.map((item) => `<option value="${escapeHtml(item.connection_id)}" ${item.connection_id === lifecycle.targetConnectionId ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}
          </select>
        </label>
        <label>Model
          <select data-field="connectionRemoval.targetModel" ${target ? "" : "disabled"}>
            ${(target?.models || []).map((model) => `<option value="${escapeHtml(model)}" ${model === lifecycle.targetModel ? "selected" : ""}>${escapeHtml(model)}</option>`).join("") || '<option value="">Select connection first</option>'}
          </select>
        </label>
        <button class="primary" data-action="migrate-provider-connection-references" ${!target || !lifecycle.targetModel || lifecycle.migrating ? "disabled" : ""}>${lifecycle.migrating ? "Migrating..." : `Migrate ${migratable.length} reference${migratable.length === 1 ? "" : "s"}`}</button>
      </div>`
    : "";
  const blockerMessage = blockers.length
    ? `<div class="alert danger">${blockers.length} running execution${blockers.length === 1 ? " is" : "s are"} still using this Connection. Finish or cancel them before migration.</div>`
    : "";
  const deleteControls = report.can_delete
    ? lifecycle.confirmDelete
      ? `<div class="provider-delete-confirm"><span><strong>Delete permanently?</strong><small>The encrypted managed credential will also be removed. Historical evidence remains available.</small></span><button class="secondary" data-action="cancel-delete-provider-connection">Cancel</button><button class="secondary danger-action" data-action="confirm-delete-provider-connection" ${lifecycle.deleting ? "disabled" : ""}>${lifecycle.deleting ? "Deleting..." : "Delete permanently"}</button></div>`
      : `<div class="provider-delete-ready"><span><strong>Ready to delete</strong><small>No future execution depends on this Connection.</small></span><button class="secondary danger-action" data-action="prepare-delete-provider-connection">Delete connection</button></div>`
    : "";
  return `
    <section class="provider-removal-panel" aria-live="polite">
      <div class="provider-removal-heading">
        <div><strong>Connection removal</strong><span>${report.blocking_count} blocking / ${report.migratable_count} migratable / ${report.historical_count} historical</span></div>
        <button class="secondary compact-button" data-action="inspect-provider-connection-references">Refresh</button>
      </div>
      ${lifecycle.error ? `<div class="alert danger">${escapeHtml(lifecycle.error)}</div>` : ""}
      ${blockerMessage}
      <div class="provider-reference-list">${referenceRows}</div>
      ${migrationControls}
      ${!replacements.length && migratable.length && !blockers.length ? '<div class="alert warn">Create and verify another Connection before migrating these references.</div>' : ""}
      ${deleteControls}
    </section>
  `;
}
