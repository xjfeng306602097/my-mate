import assert from "node:assert/strict";

import { getConversationTurnLease } from "../../src/conversation-turn-lease-store.js";
import { listSessionMessages } from "../../src/session-message-store.js";
import { getSession } from "../../src/session-store.js";

const [sessionId, messageId, fencingToken] = process.argv.slice(2);
if (!sessionId || !messageId || !fencingToken) throw new Error("expected session, message, and fence arguments");
const session = getSession(sessionId);
if (!session) throw new Error("session is missing");
assert.equal(session.session_id, sessionId);
assert.equal(listSessionMessages(sessionId).at(-1)?.message_id, messageId);
assert.equal(getConversationTurnLease(session.workspace_id || "default", sessionId)?.fencing_token, Number(fencingToken));
