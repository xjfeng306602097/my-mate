import { ConversationWebSocketHub } from "../../src/conversation-websocket.js";
import { claimConversationInbox, conversationInboxHeads, listConversationInbox } from "../../src/conversation-inbox-store.js";
import { acquireConversationTurnLease } from "../../src/conversation-turn-lease-store.js";
import { getSession } from "../../src/session-store.js";
import { createSessionMessage } from "../../src/session-message-store.js";

const [mode, sessionId] = process.argv.slice(2);
if (mode === "claim-and-exit") {
  const entry = conversationInboxHeads()[0]!;
  const lease = acquireConversationTurnLease({ workspaceId: entry.workspace_id, sessionId: entry.session_id, requestId: entry.request_id });
  if (!lease || !claimConversationInbox(entry, lease.lease_id)) throw new Error("Failed to claim crash fixture");
  process.exit(0); // Deliberately no receipt and no lease release: simulate process loss.
}
const hub = new ConversationWebSocketHub({ security: {}, turnHandler: async (input) => {
  const assistantMessage = createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: `executed:${input.turnRequestId}` } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { session: getSession(input.sessionId)!, assistantMessage };
} });
try {
  const end = Date.now() + 12000;
  while (true) {
    hub.drainInbox();
    const pending = listConversationInbox("default", sessionId!);
    if (!pending.length || mode === "recover" && pending[0]?.status === "recovery_required") break;
    if (Date.now() > end) throw new Error("Worker did not settle queue");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
} finally { hub.close(); }
