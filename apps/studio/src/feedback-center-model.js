export function createFeedbackCenter() {
  return { items: [] };
}

export function enqueueFeedback(center, input, now = Date.now()) {
  const message = typeof input?.message === "string" ? input.message.trim() : "";
  if (!message) return center || createFeedbackCenter();
  const item = {
    id: input.id || `feedback-${now}`,
    tone: ["danger", "warn", "success", "info"].includes(input.tone) ? input.tone : "info",
    title: input.title || "",
    message,
    scope: input.scope || "global",
    sessionId: typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : null,
    createdAt: new Date(now).toISOString(),
  };
  const existing = Array.isArray(center?.items) ? center.items : [];
  const deduped = existing.filter((candidate) =>
    candidate.scope !== item.scope ||
    candidate.sessionId !== item.sessionId ||
    candidate.tone !== item.tone ||
    candidate.message !== item.message,
  );
  return { items: [...deduped, item].slice(-5) };
}

export function visibleFeedback(center, selectedSessionId = "") {
  const selected = typeof selectedSessionId === "string" ? selectedSessionId.trim() : "";
  return (Array.isArray(center?.items) ? center.items : []).filter((item) =>
    !item.sessionId || item.sessionId === selected,
  );
}

export function feedbackSessionIdForChangeSet(changeSet, selectedSessionId = "", workspaceSessionId = "") {
  const candidates = [changeSet?.session_id, changeSet?.sessionId, selectedSessionId, workspaceSessionId];
  return candidates.find((candidate) => typeof candidate === "string" && candidate.trim())?.trim() || "";
}

export function dismissFeedback(center, feedbackId) {
  return {
    items: (Array.isArray(center?.items) ? center.items : []).filter((item) => item.id !== feedbackId),
  };
}

export function feedbackAriaRole(tone) {
  return tone === "danger" || tone === "warn" ? "alert" : "status";
}
