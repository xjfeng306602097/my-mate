/**
 * User-facing reasoning progress is intentionally a short, redacted status
 * update. It must never become a second transport for provider chain of
 * thought, credentials, or tool arguments.
 */
const MAX_REASONING_PROGRESS_CHARACTERS = 280;

function normalizeCandidate(value: string): string {
  return value
    .replace(/```[\s\S]*?```/gu, "[details omitted]")
    .replace(/(?:api[_ -]?key|authorization|password|secret|token)\s*[:=]\s*(?:bearer\s+)?[^\s,;)}\]]+/giu, "[sensitive value removed]")
    .replace(/\bbearer\s+[^\s,;)}\]]+/giu, "[sensitive value removed]")
    .replace(/\b(?:sk|rk|AIza)[-_A-Za-z0-9]{16,}\b/gu, "[sensitive value removed]")
    .replace(/https?:\/\/[^\s)\]]+/gu, "[link omitted]")
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim();
}

/** Return a bounded, readable progress note without retaining raw reasoning. */
export function summarizeReasoningProgress(reasoningDelta: unknown): string | null {
  if (typeof reasoningDelta !== "string") return null;
  const candidate = normalizeCandidate(reasoningDelta);
  if (!candidate) return null;
  const sentence = candidate.split(/(?<=[.!?。！？])\s+/u, 1)[0] || candidate;
  const bounded = sentence.slice(0, MAX_REASONING_PROGRESS_CHARACTERS).trim();
  if (!bounded) return null;
  return bounded.length < sentence.length ? `${bounded}...` : bounded;
}
