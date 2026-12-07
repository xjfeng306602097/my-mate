import { buildWorkboardPage, filterWorkboardFileDeliverables, mergeArtifactWorkspaceItems, mergeWorkspaceChangeSetHistory, sessionArtifactReference } from "./workboard-files-model.js";
import { canPreviewAppliedWorkspaceHtml, groupAgentOutputs, taskOutputKeys } from "./task-workspace-model.js";
import { canPreviewWorkspaceText, formatWorkspaceBytes } from "./workspace-change-diff-model.js";
import { renderWorkspaceSnapshotAction } from "./task-files-view.js";
import { compactArtifactDiffLines } from "./artifact-preview-model.js";
import { hasPartialTaskDelivery, userTaskStatus } from "./task-status-vocabulary.js";

function taskResultFileType(item) {
  const extension = String(item?.title || "").split(".").pop()?.toUpperCase() || "";
  if (extension && extension !== String(item?.title || "").toUpperCase()) return extension.slice(0, 4);
  if (item?.kind === "workspace-change") return String(item.changeKind || "FILE").slice(0, 4).toUpperCase();
  return "FILE";
}

export function buildTaskResultItemsView(detail, { state, getExecutionDeliverables, formatWorkspaceTimestamp }) {
  const deliverables = getExecutionDeliverables(detail);
  const fileDeliverables = filterWorkboardFileDeliverables(deliverables);
  const artifacts = Array.isArray(detail?.artifacts) ? detail.artifacts.slice().reverse() : [];
  const agentOutputs = groupAgentOutputs(detail?.agent_dag_artifacts, detail?.agent_delegations);
  const artifactItems = fileDeliverables.length
    ? fileDeliverables.map((item) => ({
        kind: "artifact",
        title: item.title || "Result",
        detail: item.summary || item.uri || "Returned deliverable",
        uri: item.uri || "",
        artifactId: item.artifactId || "",
        mimeType: item.mimeType || "",
        hasPreviousVersion: item.hasPreviousVersion === true,
      }))
    : artifacts.map((artifact) => ({
        kind: "artifact",
        title: artifact.name || artifact.kind || artifact.artifact_id || "Generated result",
        detail: artifact.summary || artifact.storage_uri || artifact.path || "Generated artifact",
        uri: artifact.storage_uri || artifact.path || "",
        artifactId: artifact.artifact_id || "",
        mimeType: artifact.mime_type || "",
        hasPreviousVersion: artifact.has_previous_version === true || Number(artifact.version || 1) > 1,
      }));
  const workspaceChangeSet = detail?.workspace_change_set || null;
  const workspaceChangeItems = mergeWorkspaceChangeSetHistory(
    detail?.workspace_change_sets,
    workspaceChangeSet,
    detail?.workspace_files,
  ).map((entry) => {
        const { change, changeSet } = entry;
        const workspaceSourceProject = state.desktop.projects.find(
          (project) => String(project.rootPath || "").toLocaleLowerCase() === String(changeSet.source_root || "").toLocaleLowerCase(),
        );
        const canOpenWorkspaceChange = Boolean(workspaceSourceProject) ||
          String(state.desktop.workspace?.rootPath || "").toLocaleLowerCase() === String(changeSet.source_root || "").toLocaleLowerCase();
        const sizeBytes = change.after_size_bytes ?? change.before_size_bytes ?? 0;
        const addedLines = Number(change.added_lines || 0);
        const deletedLines = Number(change.deleted_lines || 0);
        return {
          kind: "workspace-change",
          title: change.relative_path || "Changed file",
          detail: `${String(change.kind || "modified").replace(/^./, (value) => value.toUpperCase())} / ${formatWorkspaceBytes(sizeBytes)}`,
          changeKind: change.kind || "modified",
          canPreviewWorkspaceText: canPreviewWorkspaceText(change),
          changeSetId: changeSet.change_set_id || "",
          changeSetStatus: changeSet.status || "pending",
          origin: changeSet.origin || "runtime",
          relativePath: change.relative_path || "",
          projectId: workspaceSourceProject?.projectId || "",
          canOpenWorkspaceChange,
          canPreviewWorkspaceHtml: canPreviewAppliedWorkspaceHtml({
            relativePath: change.relative_path || "",
            changeKind: change.kind || "modified",
            changeSetStatus: changeSet.status || "pending",
            sourceRoot: changeSet.source_root || "",
            currentWorkspaceRoot: state.desktop.workspace?.rootPath || "",
          }),
          uri: "",
          artifactId: "",
          mimeType: "",
          hasPreviousVersion: false,
          addedLines,
          deletedLines,
        };
      });
  const sandboxItems = (detail?.workspace_sandbox_files || []).map((file) => ({
    kind: "workspace-sandbox", title: file.relative_path, relativePath: file.relative_path,
    detail: `Sandbox / not applied / ${formatWorkspaceBytes(file.size_bytes)}`,
    sourceDetail: "Sandbox · Not applied to project", transactionId: file.transaction_id,
    canPreviewWorkspaceText: true, changeSetId: "", artifactId: "", mimeType: "",
    uri: `/api/sessions/${encodeURIComponent(detail.session.session_id)}/workspace-sandbox-file?path=${encodeURIComponent(file.relative_path)}&transaction_id=${encodeURIComponent(file.transaction_id)}&download=1`,
  }));
  const sandboxPaths = new Set(sandboxItems.map((item) => item.relativePath));
  const primaryResultItems = mergeArtifactWorkspaceItems(artifactItems, workspaceChangeItems.filter((item) => !sandboxPaths.has(item.relativePath)), detail).concat(sandboxItems);
  const primaryOutputKeys = new Set(primaryResultItems.flatMap(taskOutputKeys));
  const agentDagItems = agentOutputs.finalArtifacts
    .filter((artifact) => !taskOutputKeys(artifact).some((key) => primaryOutputKeys.has(key)))
    .map((artifact) => ({
    kind: "agent-artifact",
    title: artifact.name || artifact.artifact_id || "Agent result",
    detail: `${artifact.kind || artifact.mime_type || "Agent artifact"}${artifact.size_bytes ? ` / ${formatWorkspaceBytes(artifact.size_bytes)}` : ""}`,
    sourceDetail: [
      artifact.source_agent_name,
      artifact.source_node_name,
      artifact.verification_status ? String(artifact.verification_status).replaceAll("_", " ") : "",
      artifact.produced_at ? formatWorkspaceTimestamp(artifact.produced_at) : "",
    ].filter(Boolean).join(" / "),
    dependencyDetail: Array.isArray(artifact.upstream_node_names) && artifact.upstream_node_names.length
      ? `Uses ${artifact.upstream_node_names.join(", ")}`
      : "",
    uri: artifact.uri || "",
    artifactId: sessionArtifactReference(artifact.uri)?.artifactId === artifact.artifact_id ? artifact.artifact_id : "",
    mimeType: artifact.mime_type || "",
    hasPreviousVersion: false,
    }));
  const resultItems = [...primaryResultItems, ...agentDagItems];
  return { resultItems, workspaceChangeSet };
}


export function taskResultEmptyState(status) {
  if (status === "partial_delivery") return { title: "No file attachments", detail: "The partial result is in the conversation." };
  if (["completed", "succeeded", "success"].includes(status)) return { title: "Task completed · No file attachments", detail: "The result is in the conversation. This task did not produce a separate file." };
  if (["failed", "error"].includes(status)) return { title: "No files were produced", detail: "The task could not finish. Open the conversation to review the failure and recovery options." };
  if (["cancelled", "canceled"].includes(status)) return { title: "Task stopped · No file attachments", detail: "Open the conversation to review any saved progress." };
  if (["paused", "resumable", "waiting_human", "blocked"].includes(status)) return { title: "No files yet", detail: "The task needs attention before it can continue. Open the conversation for the next step." };
  return { title: "No files yet", detail: "Files will appear here when they are produced. You can follow progress in the conversation." };
}

function renderResultActions(item, state, e) {
  const actions = [];
  const button = (label, attrs) => `<button class="task-result-preview-action" type="button" ${attrs} aria-label="${e(`${label} ${item.title}`)}">${label}</button>`;
  if (item.changeSetId && item.changeSetStatus === "pending") actions.push(button("Review changes", `data-action="open-workspace-diff-preview" data-change-set-id="${e(item.changeSetId)}" data-path="${e(item.relativePath)}"`));
  if (item.artifactId) actions.push(button("Preview", `data-action="open-artifact-preview" data-artifact-id="${e(item.artifactId)}"`));
  if (item.changeSetId && item.canPreviewWorkspaceHtml && state.desktop.available && item.canOpenWorkspaceChange) actions.push(button("Preview site", `data-action="preview-applied-workspace-site" data-path="${e(item.relativePath)}" data-project-id="${e(item.projectId || "")}"`));
  const snapshot = renderWorkspaceSnapshotAction(item, e);
  if (snapshot) actions.push(snapshot);
  if (item.changeSetId && item.changeSetStatus !== "pending" && state.desktop.available && item.canOpenWorkspaceChange) actions.push(button(item.changeKind === "deleted" ? "Open folder" : "Open file", `data-action="open-applied-workspace-file" data-target="${item.changeKind === "deleted" ? "explorer" : "open-with"}" data-path="${e(item.changeKind === "deleted" ? "" : item.relativePath)}" data-project-id="${e(item.projectId || "")}"`));
  if (String(item.uri || "").startsWith("/api/")) actions.push(`<a class="task-result-download task-result-preview-action" href="${e(item.uri)}" download aria-label="Download ${e(item.title)}">Download</a>`);
  if (item.artifactId && item.hasPreviousVersion) actions.push(button("Compare versions", `data-action="open-artifact-changes" data-artifact-id="${e(item.artifactId)}"`));
  return `<div class="task-result-actions">${actions[0] || ""}${actions.length > 1 ? `<details class="task-result-more"><summary>More</summary><div class="task-result-secondary-actions">${actions.slice(1).join("")}</div></details>` : ""}</div>`;
}

export function renderTaskResultsView(detail, { state, buildTaskResultItems, escapeHtml, getExecutionQueueItems, statusTone, taskStatusLabel }) {
  const { resultItems, workspaceChangeSet } = buildTaskResultItems(detail);
  const addedLineCount = resultItems.reduce((total, item) => total + Number(item.addedLines || 0), 0);
  const deletedLineCount = resultItems.reduce((total, item) => total + Number(item.deletedLines || 0), 0);
  const pageModel = buildWorkboardPage(resultItems, state.ui.workboardQuery, state.ui.workboardPage, 10);
  const { items: visibleResultItems, filteredCount, page, pageCount, pageSize } = pageModel;
  if (page !== state.ui.workboardPage) state.ui.workboardPage = page;
  const visibleResultMarkup = visibleResultItems.length
    ? `<div class="task-result-list">${visibleResultItems.map((item) => `
                <article class="task-result-item">
                  <div class="task-result-file">
                    <span class="task-result-file-kind" aria-hidden="true">${escapeHtml(taskResultFileType(item))}</span>
                    <span class="task-result-file-copy"><strong title="${escapeHtml(item.detail || item.title)}">${escapeHtml(item.title)}</strong><small title="${escapeHtml(item.dependencyDetail || item.sourceDetail || item.detail)}">${escapeHtml(item.sourceDetail || item.detail || item.mimeType || "Generated file")}</small></span>
                  </div>
                  <div class="task-result-side">
                    ${item.addedLines || item.deletedLines ? `<span class="task-result-delta" aria-label="${escapeHtml(`${item.addedLines || 0} additions and ${item.deletedLines || 0} deletions`)}"><span class="is-added">+${escapeHtml(String(item.addedLines || 0))}</span><span class="is-deleted">-${escapeHtml(String(item.deletedLines || 0))}</span></span>` : `<span class="task-result-meta" title="${escapeHtml(item.detail)}">${escapeHtml(item.mimeType || item.detail || item.changeKind || "file")}</span>`}
                    ${renderResultActions(item, state, escapeHtml)}
                  </div>
                </article>`).join("")}</div>`
    : '<div class="task-workboard-empty"><strong>No matching files</strong><p>Try a different name or path.</p></div>';

  const executionStatus = hasPartialTaskDelivery(detail) ? "partial_delivery" : workspaceChangeSet?.status === "pending"
    ? "waiting_human"
    : detail?.task_checkpoint?.status || detail?.agent_dag?.status || detail?.latest_run?.status || detail?.workspace_state?.run_status || detail?.session?.status || "not started";
  const empty = taskResultEmptyState(executionStatus);
  const display = executionStatus === "partial_delivery" ? userTaskStatus(executionStatus, detail) : { tone: statusTone(executionStatus), label: taskStatusLabel(executionStatus) };
  const decisionCount = getExecutionQueueItems(detail).length + (workspaceChangeSet?.status === "pending" ? 1 : 0);
  return `
    <section class="task-workboard-panel" data-workspace-focus="task-results">
      <div class="task-results-heading">
        <div class="task-workboard-title">
          <span class="task-workboard-file-icon" aria-hidden="true">&#9636;</span>
          <div><h3>${escapeHtml(String(resultItems.length))} file${resultItems.length === 1 ? "" : "s"}</h3><div class="task-workboard-delta-summary">${addedLineCount ? `<span class="is-added">+${escapeHtml(String(addedLineCount))}</span>` : ""}${deletedLineCount ? `<span class="is-deleted">-${escapeHtml(String(deletedLineCount))}</span>` : ""}<span class="${escapeHtml(display.tone)}">${escapeHtml(display.label)}</span>${decisionCount ? `<span class="warn">${escapeHtml(`${decisionCount} to review`)}</span>` : ""}</div></div>
        </div>
        <div class="task-workboard-header-actions">
          ${detail?.session?.status === "completed" ? `<button class="secondary compact-button" type="button" data-action="create-skill-from-task">Save as Skill</button>` : ""}
          ${resultItems.length ? `<label class="task-workboard-search"><span class="visually-hidden">Search files</span><input type="search" value="${escapeHtml(state.ui.workboardQuery || "")}" data-field="workboard.query" placeholder="Search files" aria-label="Search Workboard files" /></label>` : ""}
        </div>
      </div>
      ${resultItems.length
        ? `<div class="task-workboard-list-frame">${visibleResultMarkup}<footer class="task-workboard-footer"><span>${escapeHtml(`${filteredCount ? (page - 1) * pageSize + 1 : 0}-${Math.min(page * pageSize, filteredCount)} of ${filteredCount}`)}</span><div class="task-workboard-pagination"><button type="button" data-action="workboard-page" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="Previous page" title="Previous page">&#8249;</button><span class="task-workboard-page-indicator">${page} / ${pageCount}</span><button type="button" data-action="workboard-page" data-page="${page + 1}" ${page >= pageCount ? "disabled" : ""} aria-label="Next page" title="Next page">&#8250;</button></div></footer></div>`
        : `<div class="task-workboard-empty" role="status"><strong>${escapeHtml(empty.title)}</strong><p>${escapeHtml(empty.detail)}</p><button type="button" class="secondary" data-action="show-task-conversation">View conversation</button></div>`}
    </section>
  `;
}

export function renderArtifactPreviewView(preview, { embedded = false, escapeHtml, renderArtifactMarkdown, renderArtifactTablePreview, renderArtifactTextPreview, formatFileSize, formatWorkspaceTimestamp }) {
  if (!preview.open) return "";
  const detail = preview.detail;
  const artifact = detail?.artifact || null;
  const compare = preview.compare;
  const canCompare = Boolean(detail?.previous_artifact_id);
  const downloadUri = detail?.download_uri || artifact?.storage_uri || "";
  const previewContent = detail
    ? detail.preview_kind === "markdown"
      ? `<div class="artifact-markdown-preview conversation-markdown">${renderArtifactMarkdown(detail.content)}</div>`
      : detail.preview_kind === "table"
        ? renderArtifactTablePreview(detail.table_preview)
        : detail.preview_kind === "image"
          ? `<div class="artifact-media-preview"><img src="${escapeHtml(detail.preview_uri || downloadUri)}" alt="${escapeHtml(artifact?.name || "Generated image")}" /></div>`
          : detail.preview_kind === "pdf"
            ? `<iframe class="artifact-pdf-preview" src="${escapeHtml(detail.preview_uri || downloadUri)}" title="${escapeHtml(artifact?.name || "PDF preview")}"></iframe>`
            : detail.preview_kind === "binary"
              ? `<div class="artifact-preview-status"><strong>Inline preview is not available for this file type.</strong><p>Download the verified file to open it with the appropriate desktop application.</p></div>`
              : renderArtifactTextPreview(detail.content, artifact)
    : "";
  const diffLines = compactArtifactDiffLines(compare?.lines || []);
  const changesContent = preview.compareLoading
    ? '<div class="artifact-preview-status"><strong>Comparing versions...</strong></div>'
    : compare
      ? `<div class="artifact-diff-summary"><span class="badge neutral">v${escapeHtml(String(compare.base?.version || "?"))} to v${escapeHtml(String(compare.target?.version || "?"))}</span><span class="artifact-diff-additions">+${escapeHtml(String(compare.additions || 0))}</span><span class="artifact-diff-deletions">-${escapeHtml(String(compare.deletions || 0))}</span></div>
         <div class="workspace-diff-lines artifact-diff-lines">${diffLines.map((line) => {
           const lineClass = line.type === "added" ? "is-added" : line.type === "removed" ? "is-deleted" : line.type === "skip" ? "is-skip" : "";
           const marker = line.type === "added" ? "+" : line.type === "removed" ? "-" : line.type === "skip" ? "..." : "";
           return `<div class="workspace-diff-line ${lineClass}"><span>${escapeHtml(line.old_line || "")}</span><span>${escapeHtml(line.new_line || "")}</span><span>${escapeHtml(marker)}</span><code>${escapeHtml(line.text || " ")}</code></div>`;
         }).join("")}</div>`
      : canCompare
        ? '<div class="artifact-preview-status"><strong>Select Show diff to compare with the previous version.</strong></div>'
        : '<div class="artifact-preview-status"><strong>This is the first version of this file.</strong><p>A diff becomes available after a newer version is generated.</p></div>';
  return `
    <div class="${embedded ? "workspace-file-pane" : "artifact-preview-backdrop"}">
      <section class="artifact-preview-modal" ${embedded ? 'aria-label="File preview"' : 'role="dialog" aria-modal="true" aria-label="Artifact preview"'}>
        <header class="artifact-preview-header">
          <div><span class="task-start-kicker">Generated output</span><h3>${escapeHtml(artifact?.name || "Artifact preview")}</h3><p>${artifact ? `${escapeHtml(formatFileSize(artifact.size_bytes) || artifact.mime_type || "Text file")} / ${detail.workspace_snapshot ? "Generated snapshot" : `v${escapeHtml(String(artifact.version || 1))}`} / ${escapeHtml(formatWorkspaceTimestamp(artifact.created_at))}` : "Loading file details..."}</p></div>
          <button class="icon-button" data-action="close-artifact-preview" title="Close" aria-label="Close artifact preview">&#10005;</button>
        </header>
        ${artifact && !detail.workspace_snapshot ? `<div class="artifact-preview-tabs" role="tablist" aria-label="Artifact views"><button class="artifact-preview-tab ${preview.tab === "preview" ? "selected" : ""}" role="tab" aria-selected="${preview.tab === "preview"}" data-action="select-artifact-preview-tab" data-tab="preview">Preview</button><button class="artifact-preview-tab ${preview.tab === "changes" ? "selected" : ""}" role="tab" aria-selected="${preview.tab === "changes"}" data-action="select-artifact-preview-tab" data-tab="changes" ${canCompare ? "" : "disabled"}>Changes${canCompare ? "" : " (first version)"}</button></div>` : ""}
        <div class="artifact-preview-body">
          ${preview.loading ? '<div class="artifact-preview-status"><strong>Loading preview...</strong></div>' : ""}
          ${preview.error ? `<div class="alert danger">${escapeHtml(preview.error)}</div>` : ""}
          ${!preview.loading && !preview.error ? (preview.tab === "changes" ? changesContent : previewContent) : ""}
        </div>
        <footer class="artifact-preview-footer"><span>${detail?.sandbox_preview ? "Sandbox preview only · Not applied to project" : detail?.workspace_snapshot ? "Generated snapshot; current workspace contents may differ." : artifact ? escapeHtml(`${detail.versions?.length || 1} version${detail.versions?.length === 1 ? "" : "s"}`) : ""}</span><div><button class="secondary" data-action="close-artifact-preview">Close</button>${downloadUri ? `<a class="primary artifact-download-button" href="${escapeHtml(downloadUri)}" download>Download</a>` : ""}</div></footer>
      </section>
    </div>
  `;
}
