import { getConversationAction, listConversationActions, saveConversationAction } from "./conversation-action-store.js";
import { publicConversationActionValue } from "./conversation-action-presentation.js";
import type { ConversationProviderReply, ProviderConversationMessage } from "./conversation-provider.js";
import type { ConversationActionRecord, SessionRecord } from "./types.js";
import { scheduleHumanLoop } from "./human-loop-outbox.js";
import { runJsonStorageTransaction } from "./storage-backend.js";

export const HUMAN_DISCUSSION_TOOLS = new Set([
  "request_human_input", "human_review_decide", "system_clock_read", "agent_task_context_read",
  "agent_dependency_result_read", "tool_result_read", "workspace_list", "workspace_read_text",
  "workspace_search", "workspace_glob", "workspace_status", "workspace_diff", "workspace_git", "workspace_repo_map", "workspace_code_intel", "dag_status", "web_sources_list", "session_recall",
  "subagent_list",
]);

export function waitForHumanInput(action: ConversationActionRecord, issueId?: string): ConversationActionRecord {
  action.status = "waiting_input";
  action.human_input = { issue_id: issueId || action.action_id, revision: 1,
    question: String(action.arguments.question), state: "waiting" };
  action.updated_at = new Date().toISOString();
  return saveConversationAction(action);
}

export function captureHumanContinuation(session: SessionRecord, actionIds: string[], history: ProviderConversationMessage[], route: { connection_id: string; model: string }, messageIds: string[]): void {
  for (const actionId of actionIds) {
    const action = getConversationAction(session.session_id, actionId);
    if (!action?.human_input) throw new Error("Human question was not durably recorded.");
    action.human_continuation = { history: structuredClone(history), route, source_message_ids: messageIds };
    saveConversationAction(action);
  }
}

export function humanInputContinuation(session: SessionRecord): {
  history: ProviderConversationMessage[]; discussion: boolean; issueId: string; actionIds: string[];
  completedReply?: ConversationProviderReply;
  sourceMessageIds: string[];
} | null {
  const questions = listConversationActions(session.session_id).filter(action => action.human_input && action.human_continuation);
  const latest = questions.filter(action => action.human_input?.state === "queued" && action.human_continuation?.completed_reply).at(-1) || questions.at(-1);
  if (!latest?.human_continuation || latest.human_input?.state !== "queued") return null;
  const queued = questions.filter(action => action.human_input?.state === "queued");
  if (latest.human_continuation.route.connection_id !== session.metadata.conversation_provider_connection_id || latest.human_continuation.route.model !== session.metadata.conversation_model) {
    throw Object.assign(new Error("The human reply must resume its original Provider/model route."), { code: "human_input_route_changed" });
  }
  const history = structuredClone(latest.human_continuation.history) as ProviderConversationMessage[];
  const actionIds: string[] = [];
  for (const message of history) {
    if (message.role !== "tool_results") continue;
    for (const result of message.results) {
      if (result.tool_name !== "request_human_input" || result.content.waiting_for_human !== true) continue;
      const action = getConversationAction(session.session_id, result.action_id);
      if (!action?.human_input?.response || action.human_input.state !== "queued") return null;
      result.content = { ok: true, ...action.human_input.response, issue_id: action.human_input.issue_id };
      result.is_error = false;
      actionIds.push(action.action_id);
    }
  }
  return { history, discussion: queued.some(action => action.human_input?.response?.intent === "discuss"),
    issueId: latest.human_input!.issue_id, actionIds, completedReply: latest.human_continuation.completed_reply,
    sourceMessageIds: latest.human_continuation.source_message_ids };
}

export function saveHumanContinuationReply(sessionId: string, actionIds: string[], reply: ConversationProviderReply): void {
  runJsonStorageTransaction(() => {
    for (const actionId of actionIds) {
      const action = getConversationAction(sessionId, actionId);
      if (action?.human_input?.state !== "queued" || !action.human_continuation) continue;
      action.human_continuation.completed_reply = structuredClone(reply);
      saveConversationAction(action);
    }
  });
}

export function consumeHumanContinuation(sessionId: string, actionIds: string[]): void {
  for (const actionId of actionIds) {
    const action = getConversationAction(sessionId, actionId);
    if (action?.human_input?.state !== "queued") continue;
    action.human_input.state = "consumed";
    saveConversationAction(action);
  }
}

export function recordHumanReply(sessionId: string, actionId: string, input: {
  intent: "discuss" | "continue" | "defer"; text: string; expected_revision: number; idempotency_key: string;
}): ConversationActionRecord {
  const action = getConversationAction(sessionId, actionId);
  if (!action?.human_input || !action.human_continuation) throw Object.assign(new Error("Human question not found or not yet ready."), { code: "human_input_not_ready" });
  const current = action.human_input;
  if (current.response?.idempotency_key === input.idempotency_key) {
    if (current.response.intent !== input.intent || current.response.text !== input.text) throw Object.assign(new Error("The reply key was already used for a different answer."), { code: "human_input_conflict" });
    return action;
  }
  if (current.revision !== input.expected_revision || !["waiting", "deferred"].includes(current.state)) {
    throw Object.assign(new Error("This question changed or was already answered. Refresh before replying."), { code: "human_input_conflict" });
  }
  if (!input.idempotency_key.trim() || input.idempotency_key.length > 200 || input.text.length > 32_000 || (input.intent !== "defer" && !input.text.trim())) {
    throw Object.assign(new Error("Supply a bounded answer and a unique reply key."), { code: "human_input_invalid" });
  }
  current.response = { intent: input.intent, text: input.text, idempotency_key: input.idempotency_key, received_at: new Date().toISOString() };
  current.state = input.intent === "defer" ? "deferred" : "queued";
  current.revision += 1;
  action.status = input.intent === "defer" ? "waiting_input" : "succeeded";
  action.result = input.intent === "defer" ? null : { ok: true, ...current.response };
  action.completed_at = input.intent === "defer" ? null : new Date().toISOString();
  action.updated_at = new Date().toISOString();
  if (input.intent !== "defer") scheduleHumanLoop(action.workspace_id, sessionId);
  return saveConversationAction(action);
}

/**
 * A question can only be answered while the session's latest turn is the one
 * waiting on it. Once the user moves the conversation on (for example by
 * answering in the chat box instead of the panel), the older question is
 * stale: its reply would be rejected, so it must not be offered either.
 */
export function humanQuestionAnswerable(actionId: string,
  checkpoint: { reason?: string | null; provider_state?: { action_ids?: string[] } | null } | null | undefined): boolean {
  return !checkpoint || checkpoint.reason === "waiting_input" && checkpoint.provider_state?.action_ids?.includes(actionId) === true;
}

export function publicHumanQuestion(action: ConversationActionRecord): Record<string, unknown> {
  const messages = listConversationActions(action.session_id).filter(item => item.human_input?.issue_id === action.human_input?.issue_id)
    .flatMap(item => [...(item.action_id !== action.action_id ? [{ role: "assistant", text: item.human_input!.question }] : []),
      ...(item.human_input?.response ? [{ role: "user", text: item.human_input.response.text, intent: item.human_input.response.intent }] : [])]);
  return { request_id: action.action_id, session_id: action.session_id, ...publicConversationActionValue(action.human_input) as object,
    options: publicConversationActionValue(action.arguments.options || []), messages: publicConversationActionValue(messages), source: "agent_question" };
}
