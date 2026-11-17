import { listRecentSessionMessages, listSessionMessages } from "../session-message-store.js";
import { listTaskCheckpoints } from "../task-checkpoint-store.js";
import type { SessionMessageRecord } from "../types.js";
import { isInternalConversationRecoveryMessage } from "../app-helpers/conversation-turn-support.js";
import { projectRunToSessionMessages, projectSessionInterventionsToMessages, projectSessionDagPatchesToMessages } from "./session-runtime-steering.js";

export function buildSessionThreadMessages(sessionId: string, options?: { persistedMessageLimit?: number }): SessionMessageRecord[] {
  const persistedMessages = options?.persistedMessageLimit
    ? listRecentSessionMessages(sessionId, options.persistedMessageLimit)
    : listSessionMessages(sessionId);
  const projectionMessages = projectRunToSessionMessages(sessionId);
  const interventionMessages = projectSessionInterventionsToMessages(sessionId);
  const dagPatchMessages = projectSessionDagPatchesToMessages(sessionId);
  const recoveredAttemptMessageIds = new Set(listTaskCheckpoints(sessionId)
    .filter((checkpoint) => checkpoint.status === "superseded" && checkpoint.reason === "automatic_resume")
    .map((checkpoint) => checkpoint.source_assistant_message_id).filter(Boolean));
  for (const message of persistedMessages) {
    if (isInternalConversationRecoveryMessage(message)) recoveredAttemptMessageIds.add(message.message_id);
  }
  let precedingAssistant: SessionMessageRecord | undefined;
  for (const message of persistedMessages) {
    if (message.role === "orchestrator" && message.kind === "text") precedingAssistant = message;
    if (message.kind !== "orchestrator_turn") continue;
    const sourceId = message.content.source_assistant_message_id;
    if (typeof sourceId === "string" && recoveredAttemptMessageIds.has(sourceId) ||
      !sourceId && precedingAssistant && recoveredAttemptMessageIds.has(precedingAssistant.message_id) &&
      message.content.narrative_reply === precedingAssistant.content.text) {
      recoveredAttemptMessageIds.add(message.message_id);
    }
  }
  const deduped = new Map<string, SessionMessageRecord>();

  for (const message of [
    ...persistedMessages,
    ...projectionMessages,
    ...interventionMessages,
    ...dagPatchMessages,
  ]) {
    deduped.set(message.message_id, message);
  }

  return [...deduped.values()]
    .filter((message) => !isInternalConversationRecoveryMessage(message))
    .filter((message) => !recoveredAttemptMessageIds.has(message.message_id))
    .sort((a, b) => {
    if (a.created_at === b.created_at) {
      return a.message_id.localeCompare(b.message_id);
    }
    return a.created_at.localeCompare(b.created_at);
    });
}
