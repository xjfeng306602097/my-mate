import { acquireConversationTurnLease, releaseConversationTurnLease } from "../../src/conversation-turn-lease-store.js";
import { claimConversationRequestReceipt, completeConversationRequestReceipt, readConversationRequestReceipt } from "../../src/conversation-request-receipt-store.js";

const [sessionId, requestId, requestDigest, startAtText, mode] = process.argv.slice(2);
if (!sessionId || !requestId || !requestDigest) throw new Error("Usage: conversation-request-receipt-race-worker.ts <session> <request> <digest> [start-at]");
if (mode === "read") {
  process.stdout.write(`${JSON.stringify(readConversationRequestReceipt({ workspaceId: "default", sessionId, requestId }))}\n`);
  process.exit(0);
}
const startAt = Number(startAtText || 0);
if (Number.isFinite(startAt) && startAt > Date.now()) await new Promise((resolve) => setTimeout(resolve, startAt - Date.now()));

const lease = acquireConversationTurnLease({
  workspaceId: "default",
  sessionId,
  requestId,
  requestDigest,
  ownerId: `receipt-race:${process.pid}`,
  ttlMs: 5_000,
});
if (!lease) {
  process.stdout.write(`${JSON.stringify({ acquired: false })}\n`);
  process.exit(0);
}
const claim = claimConversationRequestReceipt({ workspaceId: "default", sessionId, requestId, requestDigest, leaseId: lease.lease_id });
if (mode === "terminal" && claim.claimed) {
  completeConversationRequestReceipt({
    receipt: claim.receipt,
    leaseId: lease.lease_id,
    checkpointId: "restart-checkpoint",
    terminalType: "conversation.completed",
    terminalPayload: { type: "conversation.completed", request_id: requestId, session_id: sessionId, message: "terminal receipt persisted" },
  });
}
process.stdout.write(`${JSON.stringify({ acquired: true, claimed: claim.claimed, lease_id: lease.lease_id })}\n`);
await new Promise((resolve) => setTimeout(resolve, 1_000));
releaseConversationTurnLease(lease);
