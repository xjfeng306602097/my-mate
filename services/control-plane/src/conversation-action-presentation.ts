import type { ConversationActionRecord } from "./types.js";

const CONVERSATION_ACTION_SECRET_KEY = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

export function publicConversationActionValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (typeof value === "string") {
    const safe = value
      .replace(/(https?:\/\/)[^\s/@]+@/giu, "$1[redacted]@")
      .replace(/\bBearer\s+[a-z0-9._~+\/-]+=*/giu, "Bearer [redacted]")
      .replace(/(\b(?:api[_-]?key|password|secret|(?:access[_-]?)?token|authorization|credential)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&;]+)/giu, "$1[redacted]")
      .replace(/(--(?:api[_-]?key|password|secret|(?:access[_-]?)?token|authorization|credential)\s+)("[^"]*"|'[^']*'|[^\s&;]+)/giu, "$1[redacted]");
    return safe.length > 12_000 ? `${safe.slice(0, 12_000)}\n[truncated]` : safe;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => publicConversationActionValue(item, depth + 1));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [
    key,
    CONVERSATION_ACTION_SECRET_KEY.test(key) ? "[redacted]" : publicConversationActionValue(child, depth + 1),
  ]));
}

export function publicConversationAction(action: ConversationActionRecord): ConversationActionRecord {
  const { human_continuation: _continuation, human_review_job: _job, ...presentation } = action;
  return {
    ...presentation,
    ...(action.human_input ? { human_input: publicConversationActionValue(action.human_input) as ConversationActionRecord["human_input"] } : {}),
    arguments: publicConversationActionValue(action.arguments) as Record<string, unknown>,
    approval_request: action.approval_request
      ? { ...action.approval_request, arguments: publicConversationActionValue(action.approval_request.arguments) as Record<string, unknown> }
      : null,
    result: action.result ? publicConversationActionValue(action.result) as Record<string, unknown> : null,
  };
}
