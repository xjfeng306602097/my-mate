export function buildWorkboardPage(items, query = "", requestedPage = 1, pageSize = 10) {
  const values = Array.isArray(items) ? items : [];
  const normalizedQuery = String(query || "").trim().toLocaleLowerCase();
  const filteredItems = normalizedQuery
    ? values.filter((item) => `${item?.title || ""} ${item?.detail || ""} ${item?.mimeType || ""}`.toLocaleLowerCase().includes(normalizedQuery))
    : values;
  const normalizedPageSize = Math.max(1, Math.min(100, Number(pageSize) || 10));
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / normalizedPageSize));
  const page = Math.min(Math.max(1, Number(requestedPage) || 1), pageCount);
  return {
    items: filteredItems.slice((page - 1) * normalizedPageSize, page * normalizedPageSize),
    filteredCount: filteredItems.length,
    page,
    pageCount,
    pageSize: normalizedPageSize,
  };
}

export function filterWorkboardFileDeliverables(items) {
  return (Array.isArray(items) ? items : []).filter((item) => item?.status !== "requested" && Boolean(
    item?.artifactId ||
    item?.uri ||
    item?.mimeType ||
    item?.source === "artifact"
  ));
}

function normalizedFileName(value) {
  return String(value || "")
    .replaceAll("\\", "/")
    .split("/")
    .at(-1)
    ?.trim()
    .toLocaleLowerCase() || "";
}

export function mergeArtifactWorkspaceItems(artifactItems, workspaceItems) {
  const artifacts = Array.isArray(artifactItems) ? artifactItems : [];
  const workspace = Array.isArray(workspaceItems) ? workspaceItems : [];
  const consumedArtifacts = new Set();
  const mergedWorkspace = workspace.map((workspaceItem) => {
    if (workspaceItem?.origin !== "artifact") return workspaceItem;
    const workspaceName = normalizedFileName(workspaceItem.relativePath || workspaceItem.title);
    const artifactIndex = artifacts.findIndex((artifact, index) => (
      !consumedArtifacts.has(index) &&
      workspaceName &&
      normalizedFileName(artifact?.title) === workspaceName
    ));
    if (artifactIndex < 0) return workspaceItem;
    consumedArtifacts.add(artifactIndex);
    const artifact = artifacts[artifactIndex];
    return {
      ...workspaceItem,
      kind: "artifact-workspace",
      title: artifact.title || workspaceItem.title,
      detail: artifact.detail || workspaceItem.detail,
      uri: artifact.uri || "",
      artifactId: artifact.artifactId || "",
      mimeType: artifact.mimeType || "",
      hasPreviousVersion: artifact.hasPreviousVersion === true,
    };
  });
  return [
    ...mergedWorkspace,
    ...artifacts.filter((_, index) => !consumedArtifacts.has(index)),
  ];
}

export function mergeWorkspaceChangeSetHistory(changeSets, fallbackChangeSet = null, workspaceFiles = null) {
  if (Array.isArray(workspaceFiles) && workspaceFiles.length) {
    return workspaceFiles
      .filter((file) => file?.relative_path)
      .map((file) => ({
        change: {
          relative_path: file.relative_path,
          kind: file.kind,
          before_size_bytes: file.before_size_bytes ?? null,
          after_size_bytes: file.after_size_bytes ?? null,
          added_lines: Number(file.added_lines || 0),
          deleted_lines: Number(file.deleted_lines || 0),
        },
        changeSet: {
          change_set_id: file.change_set_id || "",
          status: file.status || "applied",
          origin: file.origin || "runtime",
          source_root: file.source_root || "",
          created_at: file.created_at || "",
        },
      }));
  }
  const history = Array.isArray(changeSets) && changeSets.length
    ? changeSets
    : fallbackChangeSet
      ? [fallbackChangeSet]
      : [];
  const effectiveChanges = new Map();
  history
    .slice()
    .sort((left, right) => String(left?.created_at || "").localeCompare(String(right?.created_at || "")))
    .forEach((changeSet) => {
      if (!["applied", "pending"].includes(changeSet?.status)) return;
      (Array.isArray(changeSet?.changes) ? changeSet.changes : []).forEach((change) => {
        if (!change?.relative_path) return;
        effectiveChanges.set(change.relative_path, { change, changeSet });
      });
    });
  return [...effectiveChanges.values()]
    .sort((left, right) => String(left.change.relative_path).localeCompare(String(right.change.relative_path)));
}
