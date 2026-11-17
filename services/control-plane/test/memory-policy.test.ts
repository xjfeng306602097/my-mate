import assert from "node:assert/strict";
import test from "node:test";
import { shouldAutoCommitMemory } from "../src/memory-policy.js";

const base = {
  operation: "create" as const,
  kind: "preference" as const,
  sensitivity: "normal" as const,
  risk: "low" as const,
  mode: "assisted" as const,
};

test("shouldAutoCommitMemory commits only low-risk personal fact/preference creates", () => {
  assert.equal(shouldAutoCommitMemory(base), true);
  assert.equal(shouldAutoCommitMemory({ ...base, kind: "fact" }), true);

  // Team rules and lessons are always reviewed, even at low risk.
  for (const kind of ["convention", "decision", "lesson"] as const) {
    assert.equal(shouldAutoCommitMemory({ ...base, kind }), false);
  }

  // Sensitivity and risk gates.
  assert.equal(shouldAutoCommitMemory({ ...base, sensitivity: "private" }), false);
  assert.equal(shouldAutoCommitMemory({ ...base, sensitivity: "restricted" }), false);
  assert.equal(shouldAutoCommitMemory({ ...base, risk: "medium" }), false);
  assert.equal(shouldAutoCommitMemory({ ...base, risk: "high" }), false);

  // Only genuine creates auto-commit; update/delete stay reviewed.
  for (const operation of ["update", "delete"] as const) {
    assert.equal(shouldAutoCommitMemory({ ...base, operation }), false);
  }

  // An explicit review_first posture overrides everything.
  assert.equal(shouldAutoCommitMemory({ ...base, mode: "review_first" }), false);
  assert.equal(shouldAutoCommitMemory({ ...base, mode: "autopilot" }), true);
});
