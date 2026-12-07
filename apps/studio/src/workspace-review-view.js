import {
  countWorkspaceChangeKinds,
  formatWorkspaceBytes,
  selectWorkspaceChangeSet,
  selectWorkspaceFile,
  workspaceChangeKindSymbol,
  workspaceChangeTone,
} from "./workspace-change-diff-model.js";
import { renderInlineDiffCommentBox } from "./diff-line-comments.js";
import {
  buildSplitDiffRows,
  computeInlineWordDiff,
  highlightDiffCodeLine,
  highlightDiffCodeWithWordDiff,
  normalizeDiffViewMode,
  summarizeDiffLineStats,
} from "./diff-syntax-highlighter.js";
import { taskResultPresentation } from "./task-workspace-model.js";
import {
  workspaceChangeArtifactPreviewKey,
  workspaceChangesForReview,
} from "./workspace-review-store.js";

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function workspaceRootLabel(root) {
  const parts = String(root || "").replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.at(-1) || "Workspace";
}

export function createWorkspaceReviewView(dependencies = {}) {
  const escapeHtml = dependencies.escapeHtml || defaultEscapeHtml;
  const formatWorkspaceTimestamp = dependencies.formatWorkspaceTimestamp || ((value) => String(value || ""));
  const renderArtifactTablePreview = dependencies.renderArtifactTablePreview || (() => "");
  const isActionLoading = dependencies.isActionLoading || (() => false);
  // A reply is still adding to this Change Set; apply and reject wait for it.
  const isChangeSetUpdating = dependencies.isChangeSetUpdating || (() => false);
  const getDiffViewMode = dependencies.getDiffViewMode || (() => "unified");
  const getDiffWrap = dependencies.getDiffWrap || (() => false);

  function renderDiffToolbar(mode, wrap, filePath = "") {
    const normalized = normalizeDiffViewMode(mode);
    const isWrap = Boolean(wrap);
    return (
      `<div class="workspace-diff-mode-toggle" role="group" aria-label="Diff view layout">` +
      `<button type="button" class="workspace-diff-mode-btn${normalized === "unified" ? " is-active" : ""}" data-action="set-workspace-diff-mode" data-mode="unified" aria-pressed="${normalized === "unified" ? "true" : "false"}">Unified</button>` +
      `<button type="button" class="workspace-diff-mode-btn${normalized === "split" ? " is-active" : ""}" data-action="set-workspace-diff-mode" data-mode="split" aria-pressed="${normalized === "split" ? "true" : "false"}">Split</button>` +
      `</div>` +
      `<button type="button" class="workspace-diff-tool-btn${isWrap ? " is-active" : ""}" data-action="toggle-workspace-diff-wrap" aria-pressed="${isWrap ? "true" : "false"}" title="${isWrap ? "Disable line wrapping" : "Wrap long lines"}">Wrap</button>` +
      `${filePath ? `<button type="button" class="workspace-diff-tool-btn" data-action="copy-diff-file-path" data-path="${escapeHtml(filePath)}" title="Copy relative file path">Copy path</button>` : ""}`
    );
  }

  function renderDiffStatMeter(change) {
    const stats = summarizeDiffLineStats(change?.diff);
    if (!stats.added && !stats.deleted) return "";
    return (
      `<span class="workspace-diff-stat-group" aria-label="${escapeHtml(`${stats.added} added, ${stats.deleted} deleted`)}">` +
      `<b class="is-added">+${escapeHtml(String(stats.added))}</b>` +
      `<b class="is-deleted">-${escapeHtml(String(stats.deleted))}</b>` +
      `<span class="workspace-diff-stat-blocks" aria-hidden="true">${stats.blocks.map((kind) => `<i class="is-${kind}"></i>`).join("")}</span>` +
      `</span>`
    );
  }

  function renderWorkspaceDiff(change, artifactDetail = null, commentState = null, options = {}) {
    const diff = change?.diff;
    if (!diff || diff.status !== "available") {
      if (artifactDetail?.preview_kind === "table" && artifactDetail?.table_preview) {
        return renderArtifactTablePreview(artifactDetail.table_preview);
      }
      const reason = diff?.status === "binary"
        ? "Binary file preview is unavailable. Review its size and hashes before applying."
        : diff?.status === "too_large"
          ? "This text file is too large for the bounded inline preview."
          : "This older Change Set does not include an inline preview.";
      return `
        <div class="workspace-diff-unavailable">
          <strong>Preview unavailable</strong>
          <span>${escapeHtml(reason)}</span>
          <dl>
            <div><dt>Before size</dt><dd>${escapeHtml(change?.before_size_bytes == null ? "not present" : formatWorkspaceBytes(change?.before_size_bytes))}</dd></div>
            <div><dt>After size</dt><dd>${escapeHtml(change?.after_size_bytes == null ? "deleted" : formatWorkspaceBytes(change?.after_size_bytes))}</dd></div>
            <div><dt>Before SHA-256</dt><dd>${escapeHtml(change?.before_sha256 || "not present")}</dd></div>
            <div><dt>After SHA-256</dt><dd>${escapeHtml(change?.after_sha256 || "deleted")}</dd></div>
          </dl>
        </div>
      `;
    }
    const filePath = String(change?.relative_path || "");
    const activeComment = commentState?.active && commentState.active.filePath === filePath
      ? commentState.active
      : null;
    const viewMode = normalizeDiffViewMode(options?.viewMode);
    const wrap = Boolean(options?.wrap);
    const lines = Array.isArray(diff.lines) ? diff.lines : [];

    // Precompute 1:1 paired inline word diffs for contiguous deleted/added lines
    const wordDiffByIndex = new Map();
    const splitRows = buildSplitDiffRows(lines);
    for (const row of splitRows) {
      if (row.kind === "pair" && row.left && row.right && row.leftIndex !== null && row.rightIndex !== null) {
        const inlineDiff = computeInlineWordDiff(row.left.text, row.right.text);
        if (inlineDiff) {
          wordDiffByIndex.set(row.leftIndex, { side: "del", segments: inlineDiff.left });
          wordDiffByIndex.set(row.rightIndex, { side: "add", segments: inlineDiff.right });
        }
      }
    }

    if (viewMode === "split") {
      const renderSplitCell = (side, line, lineIndex) => {
        if (!line || lineIndex === null) {
          return `<div class="workspace-diff-split-cell is-${side} is-empty"><span class="diff-ln"></span><span class="diff-mk"></span><code> </code></div>`;
        }
        const marker = line.kind === "added" ? "+" : line.kind === "deleted" ? "-" : " ";
        const lineNo = side === "left" ? (line.old_line ?? "") : (line.new_line ?? "");
        const displayLine = line.new_line ?? line.old_line ?? lineIndex + 1;
        const isSelected = Boolean(activeComment && lineIndex >= activeComment.startIndex && lineIndex <= activeComment.endIndex);
        const wordDiff = wordDiffByIndex.get(lineIndex) || null;
        const codeHtml = wordDiff
          ? highlightDiffCodeWithWordDiff(line.text || " ", filePath, wordDiff.segments, wordDiff.side, escapeHtml)
          : highlightDiffCodeLine(line.text || " ", filePath, escapeHtml);
        return (
          `<div class="workspace-diff-split-cell is-${side} is-${escapeHtml(line.kind)}${isSelected ? " is-comment-selected" : ""}" ` +
          `data-diff-line-index="${lineIndex}" data-diff-file="${escapeHtml(filePath)}" data-diff-old-line="${escapeHtml(line.old_line ?? "")}" data-diff-new-line="${escapeHtml(line.new_line ?? "")}" data-diff-kind="${escapeHtml(line.kind)}">` +
          `<span class="diff-ln">${escapeHtml(lineNo)}</span>` +
          `<span class="diff-mk">${marker}</span>` +
          `<code>${codeHtml}</code>` +
          `<button type="button" class="workspace-diff-line-comment-trigger" data-action="select-diff-line" data-diff-line-index="${lineIndex}" data-diff-file="${escapeHtml(filePath)}" title="Add review comment on line ${escapeHtml(displayLine)} (Shift+click for range)" aria-label="Add review comment on line ${escapeHtml(displayLine)}">+</button>` +
          `</div>`
        );
      };
      return `
        <div class="workspace-diff-lines is-split${wrap ? " is-wrap" : ""}" role="table" aria-label="Side-by-side line changes" data-diff-view-mode="split">
          ${splitRows.map((row) => {
            if (row.kind === "skip") {
              return `<div class="workspace-diff-line is-skip" role="row" data-diff-line-index="${row.index}" data-diff-file="${escapeHtml(filePath)}" data-diff-old-line="" data-diff-new-line="" data-diff-kind="skip"><span></span><span></span><span>...</span><code>${escapeHtml(row.line?.text || "")}</code></div>`;
            }
            const showInlineBox = Boolean(
              activeComment &&
              (row.leftIndex === activeComment.endIndex || row.rightIndex === activeComment.endIndex),
            );
            return (
              `<div class="workspace-diff-split-row" role="row">` +
              `${renderSplitCell("left", row.left, row.leftIndex)}` +
              `${renderSplitCell("right", row.right, row.rightIndex)}` +
              `</div>` +
              `${showInlineBox ? renderInlineDiffCommentBox(activeComment, escapeHtml) : ""}`
            );
          }).join("") || '<div class="workspace-diff-unavailable"><span>No textual line changes.</span></div>'}
        </div>
      `;
    }

    return `
      <div class="workspace-diff-lines${wrap ? " is-wrap" : ""}" role="table" aria-label="Line changes" data-diff-view-mode="unified">
        ${lines.map((line, index) => {
          if (line.kind === "skip") {
            return `<div class="workspace-diff-line is-skip" role="row" data-diff-line-index="${index}" data-diff-file="${escapeHtml(filePath)}" data-diff-old-line="" data-diff-new-line="" data-diff-kind="skip"><span></span><span></span><span>...</span><code>${escapeHtml(line.text)}</code></div>`;
          }
          const marker = line.kind === "added" ? "+" : line.kind === "deleted" ? "-" : " ";
          const isSelected = Boolean(
            activeComment && index >= activeComment.startIndex && index <= activeComment.endIndex,
          );
          const displayLine = line.new_line ?? line.old_line ?? index + 1;
          const wordDiff = wordDiffByIndex.get(index) || null;
          const codeHtml = wordDiff
            ? highlightDiffCodeWithWordDiff(line.text || " ", filePath, wordDiff.segments, wordDiff.side, escapeHtml)
            : highlightDiffCodeLine(line.text || " ", filePath, escapeHtml);
          const lineRow = `
            <div class="workspace-diff-line is-${escapeHtml(line.kind)}${isSelected ? " is-comment-selected" : ""}" role="row" data-diff-line-index="${index}" data-diff-file="${escapeHtml(filePath)}" data-diff-old-line="${escapeHtml(line.old_line ?? "")}" data-diff-new-line="${escapeHtml(line.new_line ?? "")}" data-diff-kind="${escapeHtml(line.kind)}">
              <span>${escapeHtml(line.old_line ?? "")}</span>
              <span>${escapeHtml(line.new_line ?? "")}</span>
              <span>${marker}</span>
              <code>${codeHtml}</code>
              <button type="button" class="workspace-diff-line-comment-trigger" data-action="select-diff-line" data-diff-line-index="${index}" data-diff-file="${escapeHtml(filePath)}" title="Add review comment on line ${escapeHtml(displayLine)} (Shift+click for range)" aria-label="Add review comment on line ${escapeHtml(displayLine)}">+</button>
            </div>
          `;
          const inlineBox = activeComment && index === activeComment.endIndex
            ? renderInlineDiffCommentBox(activeComment, escapeHtml)
            : "";
          return `${lineRow}${inlineBox}`;
        }).join("") || '<div class="workspace-diff-unavailable"><span>No textual line changes.</span></div>'}
      </div>
    `;
  }

  function renderWorkspaceChangeReview(context = {}) {
    const workspaceChanges = context.workspaceChanges || [];
    const review = context.review || {};
    const workspaceDetail = context.workspaceDetail || null;
    const desktop = context.desktop || {};
    const changeSets = workspaceChangesForReview(workspaceChanges, review.selectedChangeSetId);
    const selected = selectWorkspaceChangeSet(changeSets, review.selectedChangeSetId);
    if (!selected) return "";
    const selectedFile = selectWorkspaceFile(selected, review.selectedFile);
    const counts = countWorkspaceChangeKinds(selected);
    const confirmAction = review.confirmAction;
    const acceptance = selected.session_id && workspaceDetail?.session?.session_id === selected.session_id
      ? taskResultPresentation(workspaceDetail)
      : null;
    const updating = isChangeSetUpdating(selected);
    const actionable = !updating && selected.status === "pending" && (!acceptance || acceptance.canApplyChangeSet);
    const rejectable = !updating && ["pending", "blocked", "apply_failed"].includes(selected.status);
    const sourceProject = (desktop.projects || []).find(
      (project) => String(project.rootPath || "").toLocaleLowerCase() === String(selected.source_root || "").toLocaleLowerCase(),
    );
    const appliedFilePath = selectedFile?.kind === "deleted" ? "" : selectedFile?.relative_path || "";
    const activeSourceWorkspace = String(desktop.workspace?.rootPath || "").toLocaleLowerCase() === String(selected.source_root || "").toLocaleLowerCase();
    const canOpenAppliedFile = Boolean(sourceProject || activeSourceWorkspace);
    const generatedOutputReview = selected.origin === "artifact";
    const artifactDetail = selectedFile
      ? review.artifactDetails?.[
          workspaceChangeArtifactPreviewKey(selected.change_set_id, selectedFile.relative_path)
        ] || null
      : null;
    return `
      <section class="workspace-change-review" aria-label="Workspace change review">
        <header class="workspace-change-review-header">
          <div>
            <div class="workspace-change-title-row">
              <span class="badge ${workspaceChangeTone(selected.status)}">${escapeHtml(selected.status)}</span>
              <h3>${escapeHtml(generatedOutputReview ? "Generated files ready" : workspaceRootLabel(selected.source_root))}</h3>
            </div>
            <p>${escapeHtml(generatedOutputReview
              ? `Save to ${workspaceRootLabel(selected.source_root)}`
              : [selected.run_id, selected.node_run_id].filter(Boolean).join(" / ") || "Workspace change review")}</p>
          </div>
          <div class="workspace-change-actions">
            ${selected.status === "applied" && desktop.available ? `<button class="primary" data-action="open-applied-workspace-file" data-target="${selectedFile?.kind === "deleted" ? "explorer" : "open-with"}" data-path="${escapeHtml(appliedFilePath)}" data-project-id="${escapeHtml(sourceProject?.projectId || "")}" ${canOpenAppliedFile ? "" : "disabled"}>${selectedFile?.kind === "deleted" ? "Open folder" : "Open with..."}</button>` : `<button class="secondary danger-action" data-action="stage-workspace-change-action" data-mode="reject" ${!rejectable || isActionLoading("workspace-change", selected.change_set_id) ? "disabled" : ""}>${generatedOutputReview ? "Keep in task only" : "Reject"}</button><button class="primary" data-action="apply-workspace-change" ${!actionable || isActionLoading("workspace-change", selected.change_set_id) ? "disabled" : ""}>${generatedOutputReview ? "Save to workspace" : "Apply changes"}</button>`}
          </div>
        </header>
        ${updating ? `<div class="workspace-change-updating" role="status"><strong>My Mate is still working on these files</strong><span>Apply or reject them when this reply finishes; the review will then show everything changed so far.</span></div>` : ""}
        ${selected.blocked_reason ? `<div class="workspace-change-blocked"><strong>Application blocked</strong><span>${escapeHtml(selected.blocked_reason)}</span></div>` : ""}
        ${selected.status === "pending" && acceptance && !acceptance.canApplyChangeSet ? `<div class="workspace-change-blocked"><strong>Application blocked</strong><span>${escapeHtml(acceptance.detail || (workspaceDetail?.agent_dag ? `Required DAG acceptance checks have not all passed (${acceptance.label}).` : `Required task acceptance evidence has not passed (${acceptance.label}).`))}</span></div>` : ""}
        ${confirmAction ? `
          <div class="workspace-change-confirm ${confirmAction === "apply" ? "is-apply" : "is-reject"}">
            <span>${confirmAction === "apply" ? generatedOutputReview ? `Save ${selected.changes.length} generated file${selected.changes.length === 1 ? "" : "s"} to the Task Workspace?` : `Apply ${selected.changes.length} reviewed file change${selected.changes.length === 1 ? "" : "s"} to the source workspace?` : generatedOutputReview ? "Keep these files downloadable in the Task without saving them to the Workspace?" : "Reject this Change Set without modifying the source workspace?"}</span>
            <div>
              <button class="secondary" data-action="cancel-workspace-change-action">Cancel</button>
              <button class="${confirmAction === "apply" ? "primary" : "secondary danger-action"}" data-action="confirm-workspace-change-action" data-mode="${confirmAction}">${confirmAction === "apply" && generatedOutputReview ? "Save files" : "Confirm"}</button>
            </div>
          </div>
        ` : ""}
        <div class="workspace-change-summary" aria-label="Change summary">
          <span><strong>${selected.changes.length}</strong> files</span>
          <span class="is-added"><strong>${counts.added}</strong> added</span>
          <span class="is-modified"><strong>${counts.modified}</strong> modified</span>
          <span class="is-deleted"><strong>${counts.deleted}</strong> deleted</span>
        </div>
        <div class="workspace-change-layout">
          <aside class="workspace-change-set-list" aria-label="Workspace change sets requiring review">
            <div class="workspace-change-pane-title"><strong>Pending reviews</strong><span>${changeSets.length}</span></div>
            ${changeSets.map((item) => `
              <button class="workspace-change-set-item ${item.change_set_id === selected.change_set_id ? "selected" : ""}" data-action="select-workspace-change-set" data-change-set-id="${escapeHtml(item.change_set_id)}">
                <span class="status-dot ${workspaceChangeTone(item.status)}"></span>
                <span><strong>${escapeHtml(item.origin === "artifact" ? "Generated files" : workspaceRootLabel(item.source_root))}</strong><small>${escapeHtml(`${item.changes?.length || 0} files / ${formatWorkspaceTimestamp(item.created_at)}`)}</small></span>
              </button>
            `).join("")}
          </aside>
          <aside class="workspace-change-file-list" aria-label="Changed files">
            <div class="workspace-change-pane-title"><strong>Files</strong><span>${selected.changes.length}</span></div>
            ${selected.changes.map((change) => `
              <button class="workspace-change-file ${change.relative_path === selectedFile?.relative_path ? "selected" : ""}" data-action="select-workspace-change-file" data-path="${escapeHtml(change.relative_path)}">
                <span class="workspace-change-kind is-${escapeHtml(change.kind)}">${workspaceChangeKindSymbol(change.kind)}</span>
                <span><strong>${escapeHtml(change.relative_path)}</strong><small>${escapeHtml(formatWorkspaceBytes(change.after_size_bytes ?? change.before_size_bytes))}</small></span>
              </button>
            `).join("")}
          </aside>
          <section class="workspace-diff-pane">
            <div class="workspace-diff-header">
              <div><strong>${escapeHtml(selectedFile?.relative_path || "Select a file")}</strong><small>${selectedFile ? escapeHtml(`${selectedFile.kind} / ${formatWorkspaceBytes(selectedFile.after_size_bytes ?? selectedFile.before_size_bytes)}`) : ""}</small></div>
              <div class="workspace-diff-header-actions">
                ${selectedFile ? renderDiffStatMeter(selectedFile) : ""}
                ${selectedFile?.diff?.status === "available" ? renderDiffToolbar(review.diffViewMode || context.diffViewMode || getDiffViewMode(), review.diffWrap ?? context.diffWrap ?? getDiffWrap(), selectedFile.relative_path) : ""}
                ${selectedFile?.diff?.truncated ? '<span class="badge neutral">Context trimmed</span>' : ""}
              </div>
            </div>
            ${selectedFile ? renderWorkspaceDiff(selectedFile, artifactDetail, review.diffComments || context.diffComments || null, { viewMode: review.diffViewMode || context.diffViewMode || getDiffViewMode(), wrap: review.diffWrap ?? context.diffWrap ?? getDiffWrap() }) : '<div class="workspace-diff-unavailable"><span>Select a changed file to inspect it.</span></div>'}
          </section>
        </div>
      </section>
    `;
  }

  function renderTaskWorkspaceChangeModal(context = {}) {
    if (!context.taskReviewOpen || context.activeNav !== "orchestrator") return "";
    const changeSet = context.workspaceDetail?.workspace_change_set || null;
    if (!changeSet || changeSet.status !== "pending") return "";
    const busy = isActionLoading("workspace-change", changeSet.change_set_id);
    const workspaceName = workspaceRootLabel(changeSet.source_root);
    const generatedOutputReview = changeSet.origin === "artifact";
    return `
      <div class="studio-dialog-backdrop task-artifact-review-backdrop">
        <section class="studio-dialog task-artifact-review-dialog" role="dialog" aria-modal="true" aria-labelledby="task-artifact-review-title" aria-describedby="task-artifact-review-description">
          <header class="studio-dialog-header">
            <div>
              <span class="badge warn">Review required</span>
              <h3 id="task-artifact-review-title">${generatedOutputReview ? "Save generated files?" : "Review workspace changes"}</h3>
            </div>
            <button class="icon-button" data-action="close-task-generated-files" title="Close" aria-label="Close generated file review">&times;</button>
          </header>
          <div class="studio-dialog-body">
            <p id="task-artifact-review-description">${generatedOutputReview ? `These verified files remain downloadable from the Task. Save them to the ${escapeHtml(workspaceName)} Workspace when you want them available in the project folder.` : `Review the verified Diff, then apply these changes to ${escapeHtml(workspaceName)} without leaving this Task.`}</p>
            ${renderWorkspaceChangeReview(context)}
          </div>
          <footer class="studio-dialog-footer task-artifact-review-footer">
            <button class="secondary" data-action="close-task-generated-files" ${busy ? "disabled" : ""}>Close</button>
          </footer>
        </section>
      </div>
    `;
  }

  function renderWorkspaceDiffPreviewModal(preview = {}, publication = {}) {
    if (!preview.open) return "";
    const changeSet = preview.detail;
    const change = changeSet?.changes?.find((item) => item.relative_path === preview.relativePath) || null;
    const status = changeSet?.status || "loading";
    return `
      <div class="artifact-preview-backdrop workspace-diff-preview-backdrop">
        <section class="artifact-preview-modal workspace-diff-preview-modal" role="dialog" aria-modal="true" aria-label="Workspace Diff preview">
          <header class="artifact-preview-header">
            <div><span class="task-start-kicker">Review changes</span><h3>${escapeHtml(changeSet?.changes?.length ? `${changeSet.changes.length} changed file${changeSet.changes.length === 1 ? "" : "s"}` : "Workspace changes")}</h3><p>${change ? escapeHtml(`${preview.relativePath} / ${change.kind}`) : "Loading reviewed changes..."}</p></div>
            <button class="icon-button" data-action="close-workspace-diff-preview" title="Close" aria-label="Close Workspace Diff preview">&#10005;</button>
          </header>
          <div class="artifact-preview-body workspace-diff-preview-body">
            ${preview.loading ? '<div class="artifact-preview-status"><strong>Loading Diff...</strong></div>' : ""}
            ${preview.error ? `<div class="alert danger">${escapeHtml(preview.error)}</div>` : ""}
            ${!preview.loading && !preview.error && change ? `<div class="workspace-diff-review-layout">
              <nav class="workspace-diff-review-files" aria-label="Changed files">
                ${changeSet.changes.map((item) => `<button type="button" class="workspace-diff-review-file ${item.relative_path === preview.relativePath ? "selected" : ""}" data-action="select-workspace-diff-preview-file" data-path="${escapeHtml(item.relative_path)}" title="${escapeHtml(item.relative_path)}"><span><span class="workspace-change-kind is-${escapeHtml(item.kind)}" aria-hidden="true">${workspaceChangeKindSymbol(item.kind)}</span><strong>${escapeHtml(item.relative_path)}</strong></span><small>${escapeHtml(item.kind)}</small></button>`).join("")}
              </nav>
              <section class="workspace-diff-review-content">
                <div class="workspace-diff-review-title">
                  <strong>${escapeHtml(preview.relativePath)}</strong>
                  <div class="workspace-diff-header-actions">
                    ${renderDiffStatMeter(change) || `<span><b class="is-added">+${escapeHtml(String(change.diff?.lines?.filter((line) => line.kind === "added").length || 0))}</b><b class="is-deleted">-${escapeHtml(String(change.diff?.lines?.filter((line) => line.kind === "deleted").length || 0))}</b></span>`}
                    ${change.diff?.status === "available" ? renderDiffToolbar(preview.diffViewMode || getDiffViewMode(), preview.diffWrap ?? getDiffWrap(), preview.relativePath) : ""}
                  </div>
                </div>
                ${renderWorkspaceDiff(change, preview.artifactDetails?.[preview.relativePath] || null, preview.diffComments || null, { viewMode: preview.diffViewMode || getDiffViewMode(), wrap: preview.diffWrap ?? getDiffWrap() })}
              </section>
            </div>` : ""}
            ${publication.available && changeSet?.review_digest ? `<details><summary>Validation evidence</summary>${publication.commands?.length
              ? `<ul>${publication.commands.map(command => `<li><code>${escapeHtml(command.label)}</code> · ${escapeHtml(command.status)}</li>`).join("")}</ul>`
              : "<p>No command receipts are recorded for this change set.</p>"}</details>` : ""}
          </div>
          <footer class="artifact-preview-footer"><span class="badge ${workspaceChangeTone(status)}">${escapeHtml(status)}</span><div><button class="secondary" data-action="close-workspace-diff-preview">Close</button>${status === "pending" ? `<button class="primary" data-action="review-task-workspace-change" data-change-set-id="${escapeHtml(preview.changeSetId)}">Review & apply</button>` : ""}${publication.available && status === "pending" && changeSet?.review_digest
            ? `<button class="secondary" data-action="publish-task-pull-request" ${publication.loading ? "disabled" : ""}>${publication.loading ? "Publishing…" : "Create pull request"}</button>` : ""}</div></footer>
        </section>
      </div>
    `;
  }

  return {
    renderTaskWorkspaceChangeModal,
    renderWorkspaceChangeReview,
    renderWorkspaceDiff,
    renderWorkspaceDiffPreviewModal,
  };
}
