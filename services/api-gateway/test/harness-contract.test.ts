import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_TURN_PROTOCOL_VERSION,
  RUNTIME_PROTOCOL_VERSION,
} from "@my-mate/shared-types/runtime-protocol";
import {
  HARNESS_CONTRACT_FIXTURE,
  conversationTurnMessageIdempotencyKey,
  validateHarnessContractFixture,
} from "@my-mate/shared-types/harness-contract";

test("API Gateway consumes the same negotiated protocol versions", () => {
  assert.deepEqual(validateHarnessContractFixture(), []);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.runtime, RUNTIME_PROTOCOL_VERSION);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.conversation_turn, CONVERSATION_TURN_PROTOCOL_VERSION);
});

test("API Gateway can safely deduplicate turn events by shared key", () => {
  const keys = HARNESS_CONTRACT_FIXTURE.turn_messages.map(conversationTurnMessageIdempotencyKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(keys, [
    "turn-contract-1:conversation:1",
    "turn-contract-1:conversation:2",
    "turn-contract-1:conversation:3",
  ]);
});
