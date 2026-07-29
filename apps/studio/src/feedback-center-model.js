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
    createdAt: new Date(now).toISOString(),
  };
  const existing = Array.isArray(center?.items) ? center.items : [];
  const deduped = existing.filter((candidate) =>
    candidate.scope !== item.scope || candidate.tone !== item.tone || candidate.message !== item.message,
  );
  return { items: [...deduped, item].slice(-5) };
}

export function dismissFeedback(center, feedbackId) {
  return {
    items: (Array.isArray(center?.items) ? center.items : []).filter((item) => item.id !== feedbackId),
  };
}

export function feedbackAriaRole(tone) {
  return tone === "danger" || tone === "warn" ? "alert" : "status";
}
