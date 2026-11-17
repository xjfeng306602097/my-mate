import assert from "node:assert/strict";
import test from "node:test";
import { nextLiveEnduranceTargets, skippedLiveEnduranceResults } from "./live-endurance-ladder.mjs";

test("live endurance ladder does not schedule a more expensive target after a failed gate", () => {
  assert.deepEqual(nextLiveEnduranceTargets([1_000_000, 2_000_000], 1_000_000, 3), []);
  assert.deepEqual(skippedLiveEnduranceResults([1_000_000, 2_000_000], 1_000_000, 3), [{
    target: 2_000_000,
    status: null,
    skipped: true,
    reason: "Previous 1,000,000 target failed with exit 3.",
  }]);
});

test("live endurance ladder advances only after acceptance passes", () => {
  assert.deepEqual(nextLiveEnduranceTargets([1_000_000, 2_000_000], 1_000_000, 0), [2_000_000]);
});
