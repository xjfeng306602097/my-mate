import {
  mergeWorkspaceChangeSet,
  mergeWorkspaceChangeSets,
  openWorkspaceChangeSets,
  selectWorkspaceChangeSet,
} from "./workspace-change-diff-model.js";
import {
  cacheWorkspaceReviewArtifact,
  cacheWorkspaceReviewPreviewArtifact,
  closeWorkspaceReviewPreview,
  completeWorkspaceReviewPreview,
  failWorkspaceReviewPreview,
  isWorkspaceReviewPreviewCurrent,
  openWorkspaceReviewPreview,
  reconcileWorkspaceReview,
  resetWorkspaceReviewTransientState,
  selectWorkspaceReviewChangeSet,
  selectWorkspaceReviewFile,
  selectWorkspaceReviewPreviewFile,
  setWorkspaceReviewSelection,
  stageWorkspaceReviewAction,
  workspaceChangeArtifactPreviewKey,
  workspaceReviewPreviewIdentity,
} from "./workspace-review-store.js";

export function createWorkspaceReviewController(dependencies = {}) {
  const {
    getWorkspaceChanges,
    setWorkspaceChanges,
    getReview,
    setReview,
    getWorkspaceDetail,
    getSelectedSessionId,
    getDesktop,
    getDesktopHost,
    getTaskReviewOpen,
    setTaskReviewOpen,
    findArtifactResult,
    request,
    render,
    switchDesktopNav,
    loadInbox,
    loadSecurityAdministration,
    loadSessionWorkspace,
    isActionLoading,
    setActionLoading,
    feedbackSessionIdForChangeSet,
    pushStudioFeedback,
    setError,
    setNotice,
  } = dependencies;
  const artifactLoads = new Map();

  function updateReview(next) {
    if (next !== getReview()) setReview(next);
    return next;
  }

  function syncChangeSet(changeSet) {
    if (!changeSet?.change_set_id) return;
    const current = getWorkspaceChanges();
    const index = current.findIndex((item) => item.change_set_id === changeSet.change_set_id);
    if (index >= 0) {
      const next = [...current];
      next[index] = mergeWorkspaceChangeSet(current[index], changeSet);
      setWorkspaceChanges(next);
    } else {
      setWorkspaceChanges([changeSet, ...current]);
    }
  }

  function mergeChanges(incomingItems) {
    const merged = mergeWorkspaceChangeSets(getWorkspaceChanges(), incomingItems || []);
    setWorkspaceChanges(merged);
    updateReview(reconcileWorkspaceReview(getReview(), merged));
    return merged;
  }

  function getOpenCount() {
    return openWorkspaceChangeSets(getWorkspaceChanges()).length;
  }

  async function loadArtifactPreview(changeSetId, relativePath) {
    if (!changeSetId || !relativePath) return null;
    const key = workspaceChangeArtifactPreviewKey(changeSetId, relativePath);
    const cached = getReview()?.artifactDetails?.[key];
    if (cached) return cached;
    if (artifactLoads.has(key)) return artifactLoads.get(key);
    const artifact = findArtifactResult(changeSetId, relativePath);
    const changeSet = getWorkspaceChanges().find((item) => item.change_set_id === changeSetId) ||
      (getWorkspaceDetail()?.workspace_change_set?.change_set_id === changeSetId
        ? getWorkspaceDetail().workspace_change_set
        : null);
    const sessionId = changeSet?.session_id || getSelectedSessionId() || "";
    if (!artifact?.artifactId || !sessionId) return null;
    const load = request(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifact.artifactId)}`,
    ).then((detail) => {
      updateReview(cacheWorkspaceReviewArtifact(getReview(), changeSetId, relativePath, detail));
      return detail;
    }).catch(() => null).finally(() => {
      artifactLoads.delete(key);
    });
    artifactLoads.set(key, load);
    return load;
  }

  async function loadDiffArtifactPreview(changeSetId, relativePath, identity = workspaceReviewPreviewIdentity(getReview())) {
    const detail = await loadArtifactPreview(changeSetId, relativePath);
    if (!detail) return null;
    updateReview(cacheWorkspaceReviewPreviewArtifact(
      getReview(),
      identity,
      relativePath,
      detail,
    ));
    return detail;
  }

  async function selectChangeSet(changeSetId) {
    updateReview(selectWorkspaceReviewChangeSet(getReview(), getWorkspaceChanges(), changeSetId));
    setError(null);
    render();
    const selected = getReview();
    await loadArtifactPreview(selected.selectedChangeSetId, selected.selectedFile);
    if (
      getReview().selectedChangeSetId === selected.selectedChangeSetId &&
      getReview().selectedFile === selected.selectedFile
    ) render();
  }

  async function selectFile(relativePath) {
    updateReview(selectWorkspaceReviewFile(getReview(), getWorkspaceChanges(), relativePath));
    render();
    const selected = getReview();
    await loadArtifactPreview(selected.selectedChangeSetId, selected.selectedFile);
    if (
      getReview().selectedChangeSetId === selected.selectedChangeSetId &&
      getReview().selectedFile === selected.selectedFile
    ) render();
  }

  function openFileReview(changeSetId, relativePath) {
    updateReview(setWorkspaceReviewSelection(
      closeWorkspaceReviewPreview(getReview()),
      changeSetId || "",
      relativePath || "",
    ));
    switchDesktopNav("inbox");
  }

  async function openTaskReview() {
    const changeSet = getWorkspaceDetail()?.workspace_change_set || null;
    if (!changeSet || changeSet.status !== "pending") return;
    syncChangeSet(changeSet);
    updateReview(setWorkspaceReviewSelection(
      getReview(),
      changeSet.change_set_id,
      changeSet.changes?.[0]?.relative_path || "",
    ));
    setTaskReviewOpen(true);
    setError(null);
    render();
    const selected = getReview();
    await loadArtifactPreview(selected.selectedChangeSetId, selected.selectedFile);
    if (
      getTaskReviewOpen() &&
      getReview().selectedChangeSetId === selected.selectedChangeSetId &&
      getReview().selectedFile === selected.selectedFile
    ) render();
  }

  async function resolve(mode) {
    const selected = selectWorkspaceChangeSet(
      getWorkspaceChanges(),
      getReview().selectedChangeSetId,
    );
    if (!selected || !["apply", "reject"].includes(mode)) return;
    if (isActionLoading("workspace-change", selected.change_set_id)) return;
    const feedbackSessionId = feedbackSessionIdForChangeSet(
      selected,
      getSelectedSessionId(),
      getWorkspaceDetail()?.session?.session_id,
    );
    setActionLoading("workspace-change", selected.change_set_id, true);
    setError(null);
    setNotice(null);
    render();
    try {
      let result = null;
      const idempotencyKey = `studio-workspace-change:${selected.change_set_id}`;
      const desktopHost = getDesktopHost();
      const desktop = getDesktop();
      if (mode === "apply" && desktopHost?.workspace?.applyChangeSet && desktop?.workspace) {
        result = await desktopHost.workspace.applyChangeSet({
          capabilityId: desktop.workspace.capabilityId,
          changeSetId: selected.change_set_id,
          idempotencyKey,
        });
      } else {
        result = await request(
          `/api/runtime/workspace-change-sets/${encodeURIComponent(selected.change_set_id)}/${mode}`,
          {
            method: "POST",
            body: JSON.stringify({
              comment: "Reviewed in My Mate Studio",
              ...(mode === "apply" ? { idempotency_key: idempotencyKey } : {}),
            }),
          },
        );
      }
      if (result?.cancelled === true) {
        updateReview(stageWorkspaceReviewAction(getReview(), ""));
        return;
      }
      updateReview(setWorkspaceReviewSelection(
        stageWorkspaceReviewAction(getReview(), ""),
        mode === "apply" ? selected.change_set_id : "",
        mode === "apply" ? (selected.changes?.[0]?.relative_path || "") : "",
      ));
      await Promise.all([
        loadInbox(false),
        loadSecurityAdministration(false),
        getSelectedSessionId() ? loadSessionWorkspace(getSelectedSessionId(), false) : Promise.resolve(),
      ]);
      const generatedOutputReview = selected.origin === "artifact";
      setTaskReviewOpen(false);
      const notice = mode === "apply"
        ? generatedOutputReview
          ? "Generated files were saved to the Task Workspace."
          : "Reviewed workspace changes were applied. The verified Diff remains available for preview."
        : generatedOutputReview
          ? "Generated files remain available in the Task, but were not saved to the Workspace."
          : "Workspace changes were rejected. The source folder was not modified.";
      setNotice(notice);
      pushStudioFeedback(mode === "apply" ? "success" : "neutral", notice, {
        title: mode === "apply" ? (generatedOutputReview ? "Files saved" : "Changes applied") : "Review completed",
        scope: "workspace-change",
        sessionId: feedbackSessionId,
      });
    } catch (error) {
      const message = error.message || `Failed to ${mode} workspace changes.`;
      setError(message);
      pushStudioFeedback("danger", message, {
        title: "Workspace review failed",
        scope: "workspace-change",
        sessionId: feedbackSessionId,
      });
    } finally {
      setActionLoading("workspace-change", selected.change_set_id, false);
      render();
    }
  }

  async function openDiffPreview(changeSetId, relativePath) {
    if (!changeSetId) return;
    updateReview(openWorkspaceReviewPreview(getReview(), changeSetId, relativePath));
    const identity = workspaceReviewPreviewIdentity(getReview());
    render();
    try {
      const detail = await request(`/api/runtime/workspace-change-sets/${encodeURIComponent(changeSetId)}`);
      if (!isWorkspaceReviewPreviewCurrent(getReview(), identity)) return;
      updateReview(completeWorkspaceReviewPreview(getReview(), identity, detail));
      const selectedPath = getReview().preview.relativePath;
      if (selectedPath) {
        await loadDiffArtifactPreview(
          changeSetId,
          selectedPath,
          workspaceReviewPreviewIdentity(getReview()),
        );
      }
    } catch (error) {
      updateReview(failWorkspaceReviewPreview(
        getReview(),
        identity,
        error.message || "Workspace Diff could not be loaded.",
      ));
    }
    if (isWorkspaceReviewPreviewCurrent(getReview(), identity)) render();
  }

  function closeDiffPreview({ shouldRender = true } = {}) {
    updateReview(closeWorkspaceReviewPreview(getReview()));
    if (shouldRender) render();
  }

  async function selectDiffFile(relativePath) {
    updateReview(selectWorkspaceReviewPreviewFile(getReview(), relativePath));
    const identity = workspaceReviewPreviewIdentity(getReview());
    await loadDiffArtifactPreview(identity.changeSetId, relativePath, identity);
    if (isWorkspaceReviewPreviewCurrent(getReview(), identity)) render();
  }

  function stageAction(mode) {
    updateReview(stageWorkspaceReviewAction(getReview(), mode));
    render();
  }

  function closeTaskReview() {
    setTaskReviewOpen(false);
    render();
  }

  function resetForTaskSwitch() {
    updateReview(resetWorkspaceReviewTransientState(getReview()));
  }

  return {
    closeDiffPreview,
    closeTaskReview,
    getOpenCount,
    loadArtifactPreview,
    loadDiffArtifactPreview,
    mergeChanges,
    openDiffPreview,
    openFileReview,
    openTaskReview,
    resetForTaskSwitch,
    resolve,
    selectChangeSet,
    selectDiffFile,
    selectFile,
    stageAction,
    syncChangeSet,
  };
}
