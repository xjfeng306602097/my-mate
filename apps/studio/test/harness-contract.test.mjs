import assert from "node:assert/strict";
import test from "node:test";
import {
  HARNESS_CONTRACT_FIXTURE,
  HARNESS_CONTRACT_VERSION,
  conversationTurnMessageIdempotencyKey,
  validateHarnessContractFixture,
} from "../../../packages/shared-types/dist/harness-contract.js";

test("Studio consumes the shared harness contract fixture", () => {
  assert.deepEqual(validateHarnessContractFixture(), []);
  assert.equal(HARNESS_CONTRACT_FIXTURE.contract_version, HARNESS_CONTRACT_VERSION);
  assert.ok(HARNESS_CONTRACT_FIXTURE.protocol.runtime);
  assert.ok(HARNESS_CONTRACT_FIXTURE.protocol.conversation_turn);
});

test("Studio renders turn events in order and can deduplicate retries", () => {
  const messages = HARNESS_CONTRACT_FIXTURE.turn_messages;
  assert.deepEqual(messages.map((message) => message.sequence), [1, 2, 3]);
  const keys = messages.map(conversationTurnMessageIdempotencyKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(HARNESS_CONTRACT_FIXTURE.lifecycle.find((entry) => entry.status === "failed")?.error?.code, "provider_timeout");
});
