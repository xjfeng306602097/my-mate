const OPEN_STATUSES = new Set(["pending", "blocked", "apply_failed"]);

export function canPreviewWorkspaceText(change) {
  return change?.kind === "added" && /\.(?:md|markdown|txt|csv|json|ya?ml|xml|log|html?|css|[cm]?js|tsx?|jsx|py|sh|sql)$/i.test(change.relative_path || "");
}

export function workspaceChangeTextSnapshot(change) {
  const diff = change?.diff;
  if (!canPreviewWorkspaceText(change) || diff?.status !== "available" || diff.truncated !== false || !Array.isArray(diff.lines)) return null;
  if (diff.lines.some((line, index) => line.kind !== "added" || line.new_line !== index + 1 || typeof line.text !== "string")) return null;
  return diff.lines.map((line) => line.text).join("\n");
}

export function openWorkspaceChangeSets(items) {
  return (Array.isArray(items) ? items : []).filter((item) => OPEN_STATUSES.has(item?.status));
}

export function countWorkspaceChangeKinds(changeSet) {
  const counts = { added: 0, modified: 0, deleted: 0 };
  for (const change of changeSet?.changes || []) {
    if (change?.kind in counts) counts[change.kind] += 1;
  }
  return counts;
}

export function selectWorkspaceChangeSet(items, selectedId = "") {
  const all = Array.isArray(items) ? items : [];
  const selected = all.find((item) => item.change_set_id === selectedId);
  if (selected) return selected;
  return openWorkspaceChangeSets(all)[0] || null;
}

export function selectWorkspaceFile(changeSet, selectedPath = "") {
  const changes = Array.isArray(changeSet?.changes) ? changeSet.changes : [];
  return changes.find((item) => item.relative_path === selectedPath) || changes[0] || null;
}

function mergeWorkspaceChange(previous, incoming) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  return {
    ...previous,
    ...incoming,
    diff: incoming.diff || previous.diff,
  };
}

export function mergeWorkspaceChangeSet(previous, incoming) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  const previousChanges = new Map(
    (Array.isArray(previous.changes) ? previous.changes : [])
      .map((change) => [change.relative_path, change]),
  );
  const incomingChanges = Array.isArray(incoming.changes) ? incoming.changes : null;
  return {
    ...previous,
    ...incoming,
    changes: incomingChanges
      ? incomingChanges.map((change) => mergeWorkspaceChange(previousChanges.get(change.relative_path), change))
      : previous.changes,
  };
}

export function mergeWorkspaceChangeSets(previousItems, incomingItems) {
  const previous = new Map(
    (Array.isArray(previousItems) ? previousItems : [])
      .map((item) => [item.change_set_id, item]),
  );
  return (Array.isArray(incomingItems) ? incomingItems : [])
    .map((item) => mergeWorkspaceChangeSet(previous.get(item.change_set_id), item));
}

export function reconcileWorkspaceChangeSelection(items, selection = {}) {
  const selected = selectWorkspaceChangeSet(items, selection.changeSetId || "");
  const changeSetChanged = selected?.change_set_id !== (selection.changeSetId || "");
  const selectedFile = selectWorkspaceFile(
    selected,
    changeSetChanged ? "" : selection.relativePath || "",
  );
  return {
    changeSetId: selected?.change_set_id || "",
    relativePath: selectedFile?.relative_path || "",
  };
}

export function workspaceChangeTone(status) {
  if (status === "blocked" || status === "apply_failed") return "danger";
  if (status === "pending") return "warn";
  if (status === "applied") return "success";
  return "neutral";
}

export function workspaceChangeKindSymbol(kind) {
  if (kind === "added") return "+";
  if (kind === "deleted") return "-";
  return "M";
}

export function formatWorkspaceBytes(value) {
  const bytes = Number(value || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
