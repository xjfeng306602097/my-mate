import assert from "node:assert/strict";
import test from "node:test";
import { EXECUTION_AUTHORITIES, runtimeAuthoritySnapshot } from "../src/execution-authority.js";

test("AgentDag is the only business orchestration authority", () => {
  const snapshot = runtimeAuthoritySnapshot();
  assert.equal(snapshot.canonical, EXECUTION_AUTHORITIES.agentDag);
  assert.equal(snapshot.runtime_engine, EXECUTION_AUTHORITIES.runtime);
  assert.equal(snapshot.parallel_business_scheduler, false);
  assert.equal(snapshot.legacy_run_creation, "retired-unless-test-fixture");
});
