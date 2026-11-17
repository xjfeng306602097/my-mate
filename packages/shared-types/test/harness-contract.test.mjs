import assert from "node:assert/strict";
import test from "node:test";
import { isSensitiveWorkspacePath, normalizeWorkspacePathScope, workspacePathAllowed } from "../dist/workspace-path-scope.js";
import {
  CONVERSATION_TURN_PROTOCOL_VERSION,
  RUNTIME_PROTOCOL_VERSION,
} from "../dist/runtime-protocol.js";
import {
  HARNESS_CONTRACT_FIXTURE,
  HARNESS_CONTRACT_VERSION,
  workspaceCommandArguments,
  conversationTurnMessageIdempotencyKey,
  validateHarnessContractFixture,
} from "../dist/harness-contract.js";

test("workspace shell execution fails fast without rewriting scripts or direct executable arguments", () => {
  assert.deepEqual(workspaceCommandArguments("sh", ["-c", "false; echo done"]), ["-ec", "false; echo done"]);
  assert.deepEqual(workspaceCommandArguments("bash", ["-lc", "false | cat"]), ["-o", "pipefail", "-elc", "false | cat"]);
  assert.deepEqual(workspaceCommandArguments("sh", ["-ec", "echo done"]), ["-ec", "echo done"]);
  assert.deepEqual(workspaceCommandArguments("node", ["-c", "script.js"]), ["-c", "script.js"]);
});

test("harness contract fixture is valid and negotiates the shared protocols", () => {
  assert.deepEqual(validateHarnessContractFixture(), []);
  assert.equal(HARNESS_CONTRACT_FIXTURE.contract_version, HARNESS_CONTRACT_VERSION);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.runtime, RUNTIME_PROTOCOL_VERSION);
  assert.equal(HARNESS_CONTRACT_FIXTURE.protocol.conversation_turn, CONVERSATION_TURN_PROTOCOL_VERSION);
});

test("Workspace template defaults never override explicit Agent denies or real-secret protection", () => {
  const scope = normalizeWorkspacePathScope(null, { read: true, write: true });
  for (const name of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.production.example"]) {
    const relative = `frontend/${name}`;
    assert.equal(isSensitiveWorkspacePath(relative), false);
    assert.equal(workspacePathAllowed(relative, "read", [scope]), true);
    assert.equal(workspacePathAllowed(relative, "write", [scope]), true);
    assert.equal(workspacePathAllowed(relative, "write", [{ ...scope, deny_globs: ["**/.env.*"] }]), false);
  }
  for (const relative of [".env", "frontend/.env.local", "frontend/.env.production", "secrets/.env.example", ".ssh/id_rsa", "frontend/key.pem"]) {
    assert.equal(isSensitiveWorkspacePath(relative), true);
    assert.equal(workspacePathAllowed(relative, "read", [scope]), false);
    assert.equal(workspacePathAllowed(relative, "write", [scope]), false);
  }
});

test("turn message idempotency keys are stable and sequence is monotonic", () => {
  const [started, delta, completed] = HARNESS_CONTRACT_FIXTURE.turn_messages;
  assert.equal(conversationTurnMessageIdempotencyKey(started), "turn-contract-1:conversation:1");
  assert.equal(conversationTurnMessageIdempotencyKey(delta), "turn-contract-1:conversation:2");
  assert.equal(conversationTurnMessageIdempotencyKey(completed), "turn-contract-1:conversation:3");

  const duplicate = structuredClone(HARNESS_CONTRACT_FIXTURE);
  duplicate.turn_messages = [duplicate.turn_messages[0], duplicate.turn_messages[0]];
  const errors = validateHarnessContractFixture(duplicate);
  assert.ok(errors.some((error) => error.includes("duplicate turn message idempotency key")));
  assert.ok(errors.some((error) => error.includes("strictly increasing")));
});

test("lifecycle terminal and error DTO semantics are enforced", () => {
  const invalid = structuredClone(HARNESS_CONTRACT_FIXTURE);
  invalid.lifecycle = [
    { status: "running", operation_id: "op-1", terminal: true, error: null },
    { status: "failed", operation_id: "op-2", terminal: true, error: null },
    { status: "completed", operation_id: "op-3", terminal: true, error: { code: "unexpected", message: "x", retryable: false, request_id: null } },
  ];
  const errors = validateHarnessContractFixture(invalid);
  assert.ok(errors.some((error) => error.includes("terminal flag disagrees")));
  assert.ok(errors.some((error) => error.includes("failed status requires error")));
  assert.ok(errors.some((error) => error.includes("non-failed status cannot carry error")));
});

test("protocol version drift is rejected", () => {
  const invalid = structuredClone(HARNESS_CONTRACT_FIXTURE);
  invalid.protocol = { ...invalid.protocol, runtime: "runtime-protocol-drift" };
  invalid.contract_version = 999;
  const errors = validateHarnessContractFixture(invalid);
  assert.ok(errors.includes("unsupported contract version"));
  assert.ok(errors.includes("runtime protocol drift"));
});
