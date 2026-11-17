import { explicitMemoryMutation, explicitMemoryRequest } from "./memory-content-policy.js";
import { getConversationAction, listConversationActions } from "./conversation-action-store.js";
import { latestUserMemoryEvidence } from "./memory-policy.js";
import { listSessionMessages } from "./session-message-store.js";
import type { ConversationActionRecord, SessionRecord } from "./types.js";

/** Tools whose output is third-party / untrusted data that may carry an injection. */
const UNTRUSTED_TOOL_NAMES = new Set(["web_fetch", "web_search", "session_recall"]);

export function isUntrustedActionSource(action: Pick<ConversationActionRecord, "tool_name" | "executor">): boolean {
  return UNTRUSTED_TOOL_NAMES.has(action.tool_name)
    || action.tool_name.startsWith("browser_")
    || action.executor === "mcp";
}

/**
 * Detect untrusted content ingested in the same Conversation Turn, from persisted actions.
 * Turn scope: the current action's turn_request_id; legacy/out-of-turn actions fall back to
 * actions created since the latest user message.
 */
export function turnIngestedUntrustedContent(session: SessionRecord, actionId: string | null): {
  tainted: boolean;
  sources: string[];
} {
  const current = actionId ? getConversationAction(session.session_id, actionId) : null;
  const turnId = current?.turn_request_id || null;
  let since = "";
  if (!turnId) {
    const latestUser = listSessionMessages(session.session_id).filter(message => message.role === "user").at(-1);
    since = latestUser?.created_at || "";
  }
  const sources = new Set<string>();
  for (const action of listConversationActions(session.session_id)) {
    if (action.action_id === actionId) continue;
    if (action.status !== "succeeded" && action.status !== "running" && action.status !== "unknown") continue;
    // Without a turn id, fail closed: every action since the latest user message counts,
    // whether or not it carries a turn id of its own.
    if (turnId ? action.turn_request_id !== turnId : action.created_at < since) continue;
    if (isUntrustedActionSource(action)) sources.add(action.tool_name);
  }
  return { tainted: sources.size > 0, sources: [...sources] };
}

export interface MemoryWriteGuardDecision {
  tainted: boolean;
  /** True when the write must not execute directly. */
  blocked: boolean;
  sources: string[];
}

export function evaluateMemoryWriteGuard(
  session: SessionRecord,
  actionId: string | null,
  operation: "create" | "mutate",
): MemoryWriteGuardDecision {
  const taint = turnIngestedUntrustedContent(session, actionId);
  if (!taint.tainted) return { tainted: false, blocked: false, sources: [] };
  const text = latestUserMemoryEvidence(session.session_id).text;
  const explicit = operation === "create" ? explicitMemoryRequest(text) : explicitMemoryMutation(text);
  return { tainted: true, blocked: !explicit, sources: taint.sources };
}
