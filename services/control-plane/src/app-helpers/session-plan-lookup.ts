import { listSessionMessages } from "../session-message-store.js";
import type { SessionMessageRecord } from "../types.js";

export function listPersistedPlanningMessages(sessionId: string): SessionMessageRecord[] {
  return listSessionMessages(sessionId).filter(
    (message) => message.kind === "plan_options_card" || message.kind === "plan_card",
  );
}

export function getPlanningMessageByRevision(sessionId: string, revision: number): SessionMessageRecord | null {
  const messages = listPersistedPlanningMessages(sessionId);
  return (
    messages.find(
      (message) =>
        message.kind === "plan_options_card" &&
        typeof message.content.revision === "number" &&
        message.content.revision === revision,
    ) ||
    messages.find(
      (message) =>
        message.kind === "plan_card" &&
        typeof message.content.revision === "number" &&
        message.content.revision === revision,
    ) ||
    null
  );
}
