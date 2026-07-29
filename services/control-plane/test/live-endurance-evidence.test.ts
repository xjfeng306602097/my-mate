import assert from "node:assert/strict";
import test from "node:test";
import { classifyLiveEnduranceEvidence } from "../src/live-endurance-evidence.js";

test("reported provider usage is the only live acceptance evidence", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "live", targetInputTokens: 1_000_000, reportedInputTokens: 1_000_000, estimatedInputTokens: 0, accounting: "reported" });
  assert.equal(result.measurement_kind, "reported_model_input_tokens");
  assert.equal(result.reported_acceptance.status, "passed");
});

test("estimated provider usage is capacity evidence and blocks reported acceptance", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "live", targetInputTokens: 1_000_000, reportedInputTokens: 0, estimatedInputTokens: 1_100_000, accounting: "estimated" });
  assert.equal(result.measurement_kind, "estimated_capacity_tokens");
  assert.equal(result.capacity_status, "passed");
  assert.equal(result.reported_acceptance.status, "blocked");
});

test("synthetic usage never appears as real provider acceptance", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "synthetic", targetInputTokens: 1_000_000, reportedInputTokens: 1_000_000, estimatedInputTokens: 0, accounting: "reported" });
  assert.equal(result.measurement_kind, "synthetic_simulation_tokens");
  assert.equal(result.reported_acceptance.status, "not_applicable");
});
