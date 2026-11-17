import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_TURN_PROTOCOL_VERSION,
  RUNTIME_PROTOCOL_VERSION,
} from "@my-mate/shared-types/runtime-protocol";
import {
  HARNESS_CONTRACT_FIXTURE,
  HARNESS_CONTRACT_VERSION,
  conversationTurnMessageIdempotencyKey,
  validateHarnessContractFixture,
} from "@my-mate/shared-types/harness-contract";

test("Control Plane consumes the shared harness contract without protocol drift", () => {
  assert.deepEqual(validateHarnessContractFixture(), []);
  assert.equal(HARNESS_CONTRACT_FIXTURE.contract_version, HARNESS_CONTRACT_VERSION);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.runtime, RUNTIME_PROTOCOL_VERSION);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.conversation_turn, CONVERSATION_TURN_PROTOCOL_VERSION);
  assert.ok(HARNESS_CONTRACT_FIXTURE.protocol.supported_turn_messages.includes("turn.tool_call"));
});

test("Control Plane preserves idempotency and lifecycle error semantics", () => {
  const messages = HARNESS_CONTRACT_FIXTURE.turn_messages;
  assert.equal(new Set(messages.map(conversationTurnMessageIdempotencyKey)).size, messages.length);
  assert.equal(messages.map((message) => message.sequence).join(","), "1,2,3");

  const failed = HARNESS_CONTRACT_FIXTURE.lifecycle.find((entry) => entry.status === "failed");
  assert.ok(failed);
  assert.equal(failed.terminal, true);
  assert.equal(failed.error?.code, "provider_timeout");
  assert.equal(failed.error?.retryable, true);
});
