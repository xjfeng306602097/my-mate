import assert from "node:assert/strict";
import test from "node:test";
import { shouldRunStartupConversationRecovery } from "../src/startup-recovery-policy.js";

test("startup Conversation recovery is enabled for Desktop by default", () => {
  assert.equal(shouldRunStartupConversationRecovery({ MY_MATE_DESKTOP_RUNTIME: "1" }), true);
  assert.equal(shouldRunStartupConversationRecovery({ MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "1" }), true);
});

test("startup Conversation recovery can be explicitly deferred for operators", () => {
  assert.equal(shouldRunStartupConversationRecovery({ MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "0" }), false);
  assert.equal(shouldRunStartupConversationRecovery({}), true);
});
