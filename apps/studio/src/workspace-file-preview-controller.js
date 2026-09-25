import { workspaceChangeTextSnapshot } from "./workspace-change-diff-model.js";

export function createWorkspaceFilePreviewController({ getState, request, render }) {
  return async function openWorkspaceFilePreview(changeSetId, relativePath) {
    const state = getState();
    const sessionId = state.selectedSessionId;
    if (!sessionId || !changeSetId || !relativePath) return;
    const preview = { open: true, loading: true, error: null, tab: "preview", artifactId: "", detail: null, compare: null };
    const isCurrent = () => getState().artifactPreview === preview && getState().selectedSessionId === sessionId;
    state.artifactPreview = preview;
    render();
    try {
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
        render();
      }
    }
  };
}
