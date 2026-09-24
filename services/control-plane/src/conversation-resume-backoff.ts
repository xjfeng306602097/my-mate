/**
 * Automatic retries after a transient model-service failure (HTTP 429/5xx,
 * network) used to fire back to back, spending the whole resume budget in a
 * couple of seconds against a service that had not recovered (docs/146 U-05).
 * They now wait base, 2x base, 4x base ... capped at 8s.
 * MY_MATE_CONVERSATION_RESUME_BACKOFF_MS sets the base (0 disables the wait).
 */
export function conversationResumeBackoffMs(attempt: number): number {
  const configured = Number(process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS ?? 500);
  const base = Number.isFinite(configured) && configured > 0 ? configured : 0;
  return base ? Math.min(8_000, Math.round(base * 2 ** Math.max(0, attempt - 1))) : 0;
}

// Ends early when the turn is stopped; the next attempt then sees the aborted
// signal and records the interruption through the normal failure path.
export function waitForConversationResume(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!delayMs || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    signal?.addEventListener("abort", done, { once: true });
  });
}
