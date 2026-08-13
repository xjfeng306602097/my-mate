import assert from "node:assert/strict";
import test from "node:test";
import { agentRolesCompatible } from "../src/agent-role-policy.js";

test("worker and specialist roles are execution-compatible without weakening control roles", () => {
  assert.equal(agentRolesCompatible("worker", "specialist"), true);
  assert.equal(agentRolesCompatible("specialist", "worker"), true);
  assert.equal(agentRolesCompatible("reviewer", "worker"), false);
  assert.equal(agentRolesCompatible("orchestrator", "supervisor"), false);
});
