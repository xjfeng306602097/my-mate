import {
  openWorkspaceChangeSets,
  reconcileWorkspaceChangeSelection,
  selectWorkspaceChangeSet,
  selectWorkspaceFile,
} from "./workspace-change-diff-model.js";

function emptyWorkspaceDiffPreview(requestId = 0) {
  return {
    open: false,
    loading: false,
    error: null,
    changeSetId: "",
    relativePath: "",
    detail: null,
    artifactDetails: {},
    requestId,
  };
}

export function emptyWorkspaceReviewState() {
  return {
    selectedChangeSetId: "",
    selectedFile: "",
    artifactDetails: {},
    confirmAction: "",
    preview: emptyWorkspaceDiffPreview(),
  };
}

export function workspaceChangeArtifactPreviewKey(changeSetId, relativePath) {
  return `${changeSetId}:${relativePath}`;
}

export function workspaceChangesForReview(items, selectedChangeSetId = "") {
  const all = Array.isArray(items) ? items : [];
  const open = openWorkspaceChangeSets(all);
  const selected = all.find((item) => item.change_set_id === selectedChangeSetId);
  if (selected && !open.some((item) => item.change_set_id === selected.change_set_id)) {
    return [selected, ...open];
  }
  return open;
}

export function reconcileWorkspaceReview(current, items) {
  const selection = reconcileWorkspaceChangeSelection(items, {
    changeSetId: current?.selectedChangeSetId || "",
    relativePath: current?.selectedFile || "",
  });
  return {
    ...current,
    selectedChangeSetId: selection.changeSetId,
    selectedFile: selection.relativePath,
  };
}

export function selectWorkspaceReviewChangeSet(current, items, changeSetId = "") {
  const selected = selectWorkspaceChangeSet(items, changeSetId);
  return {
    ...current,
    selectedChangeSetId: selected?.change_set_id || "",
    selectedFile: selectWorkspaceFile(selected)?.relative_path || "",
    confirmAction: "",
  };
}

export function selectWorkspaceReviewFile(current, items, relativePath = "") {
  const selected = selectWorkspaceChangeSet(items, current?.selectedChangeSetId || "");
  return {
    ...current,
    selectedFile: selectWorkspaceFile(selected, relativePath)?.relative_path || "",
    confirmAction: "",
  };
}

export function setWorkspaceReviewSelection(current, changeSetId = "", relativePath = "") {
  return {
    ...current,
    selectedChangeSetId: changeSetId,
    selectedFile: relativePath,
    confirmAction: "",
  };
}

export function stageWorkspaceReviewAction(current, mode = "") {
  return {
    ...current,
    confirmAction: ["apply", "reject"].includes(mode) ? mode : "",
  };
}

export function cacheWorkspaceReviewArtifact(current, changeSetId, relativePath, detail) {
  if (!changeSetId || !relativePath || !detail) return current;
  const key = workspaceChangeArtifactPreviewKey(changeSetId, relativePath);
  return {
    ...current,
    artifactDetails: {
      ...(current?.artifactDetails || {}),
      [key]: detail,
    },
  };
}

export function openWorkspaceReviewPreview(current, changeSetId, relativePath = "") {
  const requestId = Number(current?.preview?.requestId || 0) + 1;
  return {
    ...current,
    preview: {
      open: true,
      loading: true,
      error: null,
      changeSetId,
      relativePath,
      detail: null,
      artifactDetails: {},
      requestId,
    },
  };
}

export function completeWorkspaceReviewPreview(current, identity, detail) {
  if (!isWorkspaceReviewPreviewCurrent(current, identity)) return current;
  const changes = Array.isArray(detail?.changes) ? detail.changes : [];
  const requestedPath = identity?.relativePath || "";
  const selectedPath = changes.some((change) => change.relative_path === requestedPath)
    ? requestedPath
    : changes[0]?.relative_path || "";
  let error = null;
  if (!selectedPath) error = "This Change Set does not contain any files.";
  else if (requestedPath && selectedPath !== requestedPath) {
    error = "The selected file is no longer part of this Change Set.";
  }
  return {
    ...current,
    preview: {
      ...current.preview,
      loading: false,
      error,
      relativePath: selectedPath,
      detail,
    },
  };
}

export function failWorkspaceReviewPreview(current, identity, error) {
  if (!isWorkspaceReviewPreviewCurrent(current, identity)) return current;
  return {
    ...current,
    preview: {
      ...current.preview,
      loading: false,
      error: error || "Workspace Diff could not be loaded.",
    },
  };
}

export function selectWorkspaceReviewPreviewFile(current, relativePath = "") {
  if (!current?.preview?.open) return current;
  return {
    ...current,
    preview: {
      ...current.preview,
      relativePath,
      error: null,
    },
  };
}

export function cacheWorkspaceReviewPreviewArtifact(current, identity, relativePath, detail) {
  if (!detail || !isWorkspaceReviewPreviewCurrent(current, identity)) return current;
  return {
    ...current,
    preview: {
      ...current.preview,
      artifactDetails: {
        ...(current.preview.artifactDetails || {}),
        [relativePath]: detail,
      },
    },
  };
}

export function closeWorkspaceReviewPreview(current) {
  return {
    ...current,
    preview: emptyWorkspaceDiffPreview(Number(current?.preview?.requestId || 0) + 1),
  };
}

export function resetWorkspaceReviewTransientState(current) {
  return {
    ...closeWorkspaceReviewPreview(current),
    confirmAction: "",
  };
}

export function workspaceReviewPreviewIdentity(current) {
  return {
    changeSetId: current?.preview?.changeSetId || "",
    relativePath: current?.preview?.relativePath || "",
    requestId: current?.preview?.requestId,
  };
}

export function isWorkspaceReviewPreviewCurrent(current, identity = {}) {
  const preview = current?.preview;
  return Boolean(
    preview?.open &&
    preview.changeSetId === identity.changeSetId &&
    preview.requestId === identity.requestId,
  );
}
