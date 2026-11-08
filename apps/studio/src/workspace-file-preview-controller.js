import { workspaceChangeTextSnapshot } from "./workspace-change-diff-model.js";

export function createWorkspaceFilePreviewController({ getState, request, render, activatePreview }) {
  return async function openWorkspaceFilePreview(changeSetId, relativePath, transactionId = "") {
    const state = getState();
    const sessionId = state.selectedSessionId;
    if (!sessionId || (!changeSetId && !transactionId) || !relativePath) return;
    const workspaceKey = `workspace:${transactionId || changeSetId}:${relativePath}`;
    const existing = state.workspaceFilesByTask?.[sessionId]?.find(file => file.workspaceKey === workspaceKey);
    const show = preview => {
      if (activatePreview) activatePreview(preview);
      else {
        preview.open = true;
        state.artifactPreview = preview;
        if (state.browserPreview) state.browserPreview.expanded = false;
      }
      render();
    };
    if (existing && (existing.loading || existing.detail || !existing.error)) { show(existing); return; }
    const preview = { open: true, loading: true, error: null, tab: "preview", artifactId: "", taskId: sessionId, workspaceKey, name: relativePath, detail: null, compare: null };
    const isVisible = () => getState().artifactPreview === preview && getState().selectedSessionId === sessionId;
    const isCurrent = () => isVisible() || getState().workspaceFilesByTask?.[sessionId]?.includes(preview);
    show(preview);
    try {
      if (transactionId) {
        const detail = await request(`/api/sessions/${encodeURIComponent(sessionId)}/workspace-sandbox-file?path=${encodeURIComponent(relativePath)}&transaction_id=${encodeURIComponent(transactionId)}`);
        if (isCurrent()) preview.detail = detail;
        return;
      }
      const changeSet = await request(`/api/runtime/workspace-change-sets/${encodeURIComponent(changeSetId)}`);
      if (!isCurrent()) return;
      const change = changeSet.changes?.find((item) => item.relative_path === relativePath);
      const content = workspaceChangeTextSnapshot(change);
      if (content === null) throw new Error("A complete text snapshot is unavailable for this file. Use View diff to inspect the bounded changes, or open the saved file with its desktop application.");
      preview.detail = {
        workspace_snapshot: true,
        artifact: { name: relativePath, size_bytes: change.after_size_bytes, created_at: changeSet.created_at },
        content,
        preview_kind: /\.(md|markdown)$/i.test(relativePath) ? "markdown" : "text",
      };
    } catch (error) {
      if (isCurrent()) preview.error = error.message;
    } finally {
      if (isCurrent()) {
        preview.loading = false;
        if (isVisible()) render();
      }
    }
  };
}
