export function getWorkspaceSnapshotSessionId(snapshot) {
  return snapshot?.session?.session_id || snapshot?.session?.id || "";
}

export function getWorkspaceSnapshotRunId(snapshot) {
  return snapshot?.selected_run_id || snapshot?.latest_run?.run_id || "";
}

export function isSameWorkspaceSession(current, incoming) {
  const currentSessionId = getWorkspaceSnapshotSessionId(current);
  const incomingSessionId = getWorkspaceSnapshotSessionId(incoming);
  return Boolean(currentSessionId && incomingSessionId && currentSessionId === incomingSessionId);
}

export function isSameWorkspaceRun(current, incoming) {
  return isSameWorkspaceSession(current, incoming) &&
    getWorkspaceSnapshotRunId(current) === getWorkspaceSnapshotRunId(incoming);
}

export function shouldAcceptWorkspaceSnapshot(current, incoming) {
  if (!incoming || typeof incoming !== "object") return false;
  if (!current) return true;
  const currentSessionId = getWorkspaceSnapshotSessionId(current);
  const incomingSessionId = getWorkspaceSnapshotSessionId(incoming);
  if (currentSessionId && incomingSessionId && currentSessionId !== incomingSessionId) return false;
  if (!currentSessionId || !incomingSessionId) return true;

  const currentUpdatedAt = Date.parse(current?.session?.updated_at || "");
  const incomingUpdatedAt = Date.parse(incoming?.session?.updated_at || "");
  if (
    Number.isFinite(currentUpdatedAt) &&
    Number.isFinite(incomingUpdatedAt) &&
    incomingUpdatedAt < currentUpdatedAt
  ) {
    return false;
  }
  return true;
}

export function mergeWorkspaceSessionForActiveTurn(currentSession, incomingSession, {
  activeSessionId = "",
  hasActiveTurn = false,
} = {}) {
  if (!incomingSession || typeof incomingSession !== "object") return incomingSession || null;
  const incomingSessionId = getWorkspaceSnapshotSessionId({ session: incomingSession });
  if (!hasActiveTurn || !activeSessionId || incomingSessionId !== activeSessionId) return incomingSession;
  const status = String(incomingSession.status || "").toLowerCase();
  if (["completed", "failed", "cancelled", "running"].includes(status)) return incomingSession;
  return {
    ...incomingSession,
    status: "running",
    metadata: {
      ...(incomingSession.metadata && typeof incomingSession.metadata === "object"
        ? incomingSession.metadata
        : {}),
      transient_turn_active: true,
      pending_decision: null,
    },
  };
}

export function mergeWorkspaceMessages(currentMessages = [], incomingMessages = [], limit = Infinity) {
  const current = Array.isArray(currentMessages) ? currentMessages : [];
  const incoming = Array.isArray(incomingMessages) ? incomingMessages : [];
  const byId = new Map();
  for (const message of [...current, ...incoming]) {
    const id = typeof message?.message_id === "string" ? message.message_id : "";
    if (id) byId.set(id, message);
  }
  return [...byId.values()]
    .sort((left, right) => {
      const createdOrder = String(left?.created_at || "").localeCompare(String(right?.created_at || ""));
      return createdOrder || String(left?.message_id || "").localeCompare(String(right?.message_id || ""));
    })
    .slice(-Math.max(1, Number(limit) || 500));
}

export function cloneWorkspaceSnapshot(snapshot) {
  if (!snapshot) return snapshot;
  return typeof structuredClone === "function"
    ? structuredClone(snapshot)
    : JSON.parse(JSON.stringify(snapshot));
}
