export function toggleTaskMultiSelection(selectedIds, sessionId) {
  const normalizedId = typeof sessionId === "string" ? sessionId.trim() : "";
  const next = new Set(Array.isArray(selectedIds) ? selectedIds.filter(Boolean) : []);
  if (!normalizedId) return [...next];
  if (next.has(normalizedId)) next.delete(normalizedId);
  else next.add(normalizedId);
  return [...next];
}

export function selectedActiveTaskIds(selectedIds, missions) {
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  return (Array.isArray(missions) ? missions : [])
    .filter((mission) => mission && !mission.archived && !mission.hidden && selected.has(mission.session_id))
    .map((mission) => mission.session_id);
}

export function nextTaskAfterBulkArchive(activeMissions, archivedIds, selectedSessionId) {
  const missions = Array.isArray(activeMissions)
    ? activeMissions.filter((mission) => mission && !mission.archived && !mission.hidden)
    : [];
  const archived = new Set(Array.isArray(archivedIds) ? archivedIds : []);
  if (!archived.has(selectedSessionId)) return selectedSessionId || null;

  const selectedIndex = missions.findIndex((mission) => mission.session_id === selectedSessionId);
  const following = missions.find((mission, index) => index > selectedIndex && !archived.has(mission.session_id));
  if (following) return following.session_id;
  for (let index = selectedIndex - 1; index >= 0; index -= 1) {
    if (!archived.has(missions[index].session_id)) return missions[index].session_id;
  }
  return missions.find((mission) => !archived.has(mission.session_id))?.session_id || null;
}

export function taskBulkArchiveSelectionKey(sessionIds) {
  return [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim()))]
    .sort()
    .join("\n");
}

export function resolveTaskBulkArchiveOperation(existing, sessionIds, createIdempotencyKey) {
  const selectionKey = taskBulkArchiveSelectionKey(sessionIds);
  if (!selectionKey) return null;
  if (existing?.selectionKey === selectionKey && existing.idempotencyKey) return existing;
  return {
    selectionKey,
    idempotencyKey: createIdempotencyKey(),
  };
}

export function taskBulkArchiveAvailability({ selectedCount, archiving, connectionStatus, checking }) {
  const disconnected = connectionStatus === "disconnected";
  return {
    disabled: selectedCount < 1 || archiving || disconnected || checking,
    disconnected,
    reconnecting: disconnected && checking,
  };
}
