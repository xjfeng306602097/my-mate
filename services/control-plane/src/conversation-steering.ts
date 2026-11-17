import { createHash } from "node:crypto";
import { conversationRequestDigest, listConversationInbox, revalidateInboxContext, settleConversationInbox } from "./conversation-inbox-store.js";
import { assertConversationTurnLeaseFence, getConversationTurnLease, type ConversationTurnLease } from "./conversation-turn-lease-store.js";
import { listSessionMessages, saveSessionMessage } from "./session-message-store.js";
import type { SessionMessageRecord } from "./types.js";

export function activeSteeringText(messages: SessionMessageRecord[]): string {
  let lastRequest = messages.length - 1;
  while (lastRequest >= 0 && (messages[lastRequest]!.role !== "user" || messages[lastRequest]!.content.steering_request_id)) lastRequest--;
  return messages.slice(lastRequest + 1).filter(message => message.content.steering_request_id).map(message => String(message.content.text || "")).join("\n");
}

/** Settle at a model/tool boundary. Durable messages reconcile a crash before inbox acknowledgement. */
export function consumeConversationSteering(input: {
  lease: ConversationTurnLease; providerConnectionId: string; model: string; signal?: AbortSignal;
}): SessionMessageRecord[] {
  input.signal?.throwIfAborted();
  if (!assertConversationTurnLeaseFence(input.lease) || getConversationTurnLease(input.lease.workspace_id, input.lease.session_id)?.cancel_requested_at) return [];
  const pending = listConversationInbox(input.lease.workspace_id, input.lease.session_id)
    .filter(entry => entry.command.mode === "steer" && entry.status === "queued" && entry.lease_id === input.lease.lease_id);
  if (!pending.length) return [];
  const messages = listSessionMessages(input.lease.session_id);
  const consumed: SessionMessageRecord[] = [];
  for (const entry of pending) {
    try {
      revalidateInboxContext(entry.context, entry.session_id);
      if (entry.request_digest !== conversationRequestDigest(entry.command) || entry.command.target_request_id !== input.lease.request_id
        || entry.command.provider_connection_id !== input.providerConnectionId || entry.command.model !== input.model) {
        throw new Error("Steering payload, active turn or model route changed; review the saved instruction.");
      }
      input.signal?.throwIfAborted();
      if (!assertConversationTurnLeaseFence(input.lease)) break;
      const existing = messages.find(message => message.content.steering_request_id === entry.request_id);
      const message = existing || saveSessionMessage({
        message_id: `msg_steer_${createHash("sha256").update(`${entry.session_id}:${entry.request_id}`).digest("hex")}`,
        session_id: entry.session_id, role: "user", kind: "text", created_at: entry.queued_at,
        linked_run_id: null, linked_node_run_id: null,
        content: { text: entry.command.content, steering_request_id: entry.request_id, steering_target_request_id: input.lease.request_id },
      });
      consumed.push(message);
      settleConversationInbox(entry, "completed");
    } catch (error) {
      if (input.signal?.aborted) throw error;
      settleConversationInbox(entry, "recovery_required", error instanceof Error ? error.message : String(error));
    }
  }
  return consumed;
}
