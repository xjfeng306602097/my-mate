export function renderTaskFilesEntry(fileCount, open) {
  const count = Math.max(0, Math.trunc(Number(fileCount) || 0));
  if (!count) return "";
  return `<button class="task-activity-header-entry task-files-header-entry ${open ? "selected" : ""}" type="button" data-action="open-task-rail-tab" data-tab="outputs" aria-expanded="${open}" aria-label="Preview and download ${count} task files" title="Preview and download generated files"><span class="task-activity-entry-icon" aria-hidden="true">&#9636;</span><span>Files</span><b>${count}</b></button>`;
}

export function renderWorkspaceSnapshotAction(item, escapeHtml) {
  if (!item.canPreviewWorkspaceText || item.artifactId) return "";
  const label = /\.html?$/i.test(item.relativePath || "") ? "View source" : "Preview";
  return `<button class="task-result-preview-action" type="button" data-action="open-workspace-file-preview" data-change-set-id="${escapeHtml(item.changeSetId)}"${item.transactionId ? ` data-transaction-id="${escapeHtml(item.transactionId)}"` : ""} data-path="${escapeHtml(item.relativePath)}" aria-label="${label} ${escapeHtml(item.title)}">${label}</button>`;
}
