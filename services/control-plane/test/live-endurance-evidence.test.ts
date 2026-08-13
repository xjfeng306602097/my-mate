import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyLiveEnduranceEvidence,
  classifyLiveEnduranceFunctionalStatus,
  classifyLiveEnduranceMemory,
  classifyLiveEnduranceOverallStatus,
  classifyPersistedProviderModelIdentity,
  resolveLiveProviderModel,
} from "../src/live-endurance-evidence.js";

test("reported provider usage is the only live acceptance evidence", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "live", targetInputTokens: 1_000_000, reportedInputTokens: 1_000_000, estimatedInputTokens: 0, accounting: "reported" });
  assert.equal(result.measurement_kind, "reported_model_input_tokens");
  assert.equal(result.reported_acceptance.status, "passed");
});

test("live overall acceptance requires function, model identity, and reported usage", () => {
  assert.deepEqual(
    classifyLiveEnduranceOverallStatus({
      mode: "live",
      functionalStatus: "passed",
      modelIdentityStatus: "verified",
      reportedAcceptanceStatus: "passed",
    }),
    { status: "passed", reasons: [] },
  );
  assert.equal(classifyLiveEnduranceOverallStatus({
    mode: "live",
    functionalStatus: "passed",
    modelIdentityStatus: "verified",
    reportedAcceptanceStatus: "blocked",
  }).status, "blocked");
  assert.equal(classifyLiveEnduranceOverallStatus({
    mode: "live",
    functionalStatus: "passed",
    modelIdentityStatus: "mismatch",
    reportedAcceptanceStatus: "passed",
  }).status, "failed");
  assert.equal(classifyLiveEnduranceOverallStatus({
    mode: "synthetic",
    functionalStatus: "passed",
    modelIdentityStatus: "unverified",
    reportedAcceptanceStatus: "not_applicable",
  }).status, "not_applicable");
});

test("estimated provider usage is capacity evidence and blocks reported acceptance", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "live", targetInputTokens: 1_000_000, reportedInputTokens: null, estimatedInputTokens: 1_100_000, accounting: "estimated" });
  assert.equal(result.measurement_kind, "estimated_capacity_tokens");
  assert.equal(result.capacity_status, "passed");
  assert.equal(result.reported_acceptance.status, "blocked");
  assert.match(result.reported_acceptance.reason || "", /usage was unavailable/u);
});

test("live endurance memory acceptance rejects sustained heap growth", () => {
  assert.equal(classifyLiveEnduranceMemory({
    heapLowWaterSlopeBytesPerMinute: 512 * 1024,
    peakHeapFractionOfLimit: 0.4,
    sampleCount: 60,
  }).status, "passed");
  const failed = classifyLiveEnduranceMemory({
    heapLowWaterSlopeBytesPerMinute: 9 * 1024 * 1024,
    peakHeapFractionOfLimit: 0.3,
    sampleCount: 60,
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.reasons.join(" "), /stability limit/u);
});

test("synthetic usage never appears as real provider acceptance", () => {
  const result = classifyLiveEnduranceEvidence({ mode: "synthetic", targetInputTokens: 1_000_000, reportedInputTokens: 1_000_000, estimatedInputTokens: 0, accounting: "reported" });
  assert.equal(result.measurement_kind, "synthetic_simulation_tokens");
  assert.equal(result.reported_acceptance.status, "not_applicable");
});

test("live endurance model override must be declared by the Connection", () => {
  assert.deepEqual(
    resolveLiveProviderModel({
      defaultModel: "gpt-5.6-sol",
      declaredModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
      modelOverride: "gpt-5.6-luna",
    }),
    {
      requested_model: "gpt-5.6-luna",
      declared_models: ["gpt-5.6-sol", "gpt-5.6-luna"],
      override_used: true,
    },
  );
  assert.throws(
    () => resolveLiveProviderModel({ defaultModel: "gpt-5.6-sol", declaredModels: ["gpt-5.6-sol"], modelOverride: "undeclared" }),
    /not declared/u,
  );
});

test("persisted provider identity distinguishes a missing or mismatched response model", () => {
  const verified = classifyPersistedProviderModelIdentity({
    requestedModel: "gpt-5.6-luna",
    evidence: [{ requested_model: "gpt-5.6-luna", response_model: "gpt-5.6-luna", usage: { input_tokens: 4, output_tokens: 2 } }],
  });
  assert.equal(verified.status, "verified");
  const missing = classifyPersistedProviderModelIdentity({
    requestedModel: "gpt-5.6-luna",
    evidence: [{ requested_model: "gpt-5.6-luna", response_model: null, usage: null }],
  });
  assert.equal(missing.status, "unverified");
  const mismatch = classifyPersistedProviderModelIdentity({
    requestedModel: "gpt-5.6-luna",
    evidence: [{ requested_model: "gpt-5.6-luna", response_model: "gpt-5.6-sol", usage: null }],
  });
  assert.equal(mismatch.status, "mismatch");
});

test("functional endurance acceptance requires the requested aggregate tool rounds", () => {
  const failed = classifyLiveEnduranceFunctionalStatus({
    completionContract: "satisfied",
    providerToolRounds: 6,
    requiredToolRounds: 14,
    authorizationRequests: 1,
    expectedChangedFiles: 4,
    changedFiles: 4,
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.reasons.join(" "), /14 required/u);
  const passed = classifyLiveEnduranceFunctionalStatus({
    completionContract: "satisfied",
    providerToolRounds: 14,
    requiredToolRounds: 14,
    authorizationRequests: 1,
    expectedChangedFiles: 4,
    changedFiles: 4,
  });
  assert.equal(passed.status, "passed");
});
