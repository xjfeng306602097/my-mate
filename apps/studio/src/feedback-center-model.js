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

const NOTICE_WARNING_PATTERN = /\b(?:could not|couldn't|cannot|can't|failed|failure|unable|unavailable|not available|did not|didn't|denied|rejected|blocked|missing|error|interrupted|needs? (?:user )?action|stopped|timed out|invalid)\b/iu;

/**
 * Legacy `state.notice` strings carried no tone and were always shown as a green
 * success banner, including failures. Infer the tone from the wording so a
 * warning never looks like a success; callers can pass `{ text, tone }` instead.
 */
export function noticeTone(text) {
  return NOTICE_WARNING_PATTERN.test(String(text || "")) ? "warn" : "success";
}

export function normalizeNotice(value) {
  if (!value) return null;
  if (typeof value === "string") {
    const text = value.trim();
    return text ? { text, tone: noticeTone(text) } : null;
  }
  if (typeof value === "object" && typeof value.text === "string" && value.text.trim()) {
    const tone = ["danger", "warn", "success", "info"].includes(value.tone) ? value.tone : noticeTone(value.text);
    return { text: value.text.trim(), tone, title: typeof value.title === "string" ? value.title : "" };
  }
  return null;
}

/** Success and info toasts disappear on their own; warnings and errors stay until dismissed. */
export function feedbackAutoDismissMs(tone) {
  return tone === "success" || tone === "info" ? 6_000 : 0;
}

/**
 * `state.notice` used to be one global string rendered as a green banner on
 * every page until something cleared it (docs/146 U-02). Assignments now feed
 * the feedback center: the tone follows the wording (or an explicit
 * `{ text, tone }`), a notice raised inside a Task belongs to that Task, and
 * reads still return the latest text.
 */
export function installNoticeRouting(target, push) {
  let current = null;
  Object.defineProperty(target, "notice", {
    configurable: true,
    enumerable: true,
    get() {
      return current?.text || null;
    },
    set(value) {
      current = normalizeNotice(value);
      if (!current) return;
      const sessionId = target.activeNav === "orchestrator"
        ? target.selectedSessionId || target.workspaceDetail?.session?.session_id || null
        : null;
      push(current.tone, current.text, { title: current.title, scope: "notice", sessionId });
    },
  });
}

/** Calls `expire` once a self-dismissing toast's time is up. */
export function scheduleFeedbackDismissal(item, expire, timer = globalThis.setTimeout) {
  const delay = feedbackAutoDismissMs(item?.tone);
  if (item && delay && typeof timer === "function") timer(() => expire(item.id), delay);
}

/** Toasts stay in the UI language; server text in another language is dropped. */
export function uiLanguageMessage(message) {
  return typeof message === "string" && !/[㐀-鿿]/u.test(message) ? message : "";
}
