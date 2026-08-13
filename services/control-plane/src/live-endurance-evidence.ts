export type LiveEnduranceAccounting = "reported" | "estimated" | "mixed" | "unavailable";
export type LiveEnduranceMode = "live" | "synthetic";

export interface LiveEnduranceEvidenceInput {
  mode: LiveEnduranceMode;
  targetInputTokens: number;
  reportedInputTokens: number | null;
  estimatedInputTokens: number;
  accounting: LiveEnduranceAccounting;
}

export interface LiveProviderModelSelectionInput {
  defaultModel: string | null | undefined;
  declaredModels: readonly string[] | null | undefined;
  modelOverride?: string | null | undefined;
}

export interface LiveProviderModelSelection {
  requested_model: string;
  declared_models: string[];
  override_used: boolean;
}

/**
 * A live endurance run must not silently drift to a Connection default.  The
 * selected model is deliberately constrained to the Connection declaration,
 * then copied as the isolated fixture's sole model/default model.
 */
export function resolveLiveProviderModel(input: LiveProviderModelSelectionInput): LiveProviderModelSelection {
  const declaredModels = [...new Set([
    ...(input.declaredModels || []),
    input.defaultModel || "",
  ].map((model) => model.trim()).filter(Boolean))];
  const override = input.modelOverride?.trim() || "";
  const requestedModel = override || input.defaultModel?.trim() || declaredModels[0] || "";
  if (!requestedModel) throw new Error("Provider Connection has no declared model.");
  if (!declaredModels.includes(requestedModel)) {
    throw new Error(`MY_MATE_LIVE_PROVIDER_MODEL=${requestedModel} is not declared by the selected Provider Connection.`);
  }
  return {
    requested_model: requestedModel,
    declared_models: declaredModels,
    override_used: Boolean(override),
  };
}

export interface PersistedProviderModelEvidence {
  requested_model: string | null;
  response_model: string | null;
  usage: {
    input_tokens: number | null;
    output_tokens: number | null;
    input_tokens_reported?: number;
    input_tokens_estimated?: number;
    input_token_accounting?: string;
  } | null;
}

export function classifyPersistedProviderModelIdentity(input: {
  requestedModel: string;
  evidence: readonly PersistedProviderModelEvidence[];
}): {
  status: "verified" | "mismatch" | "unverified";
  reason: string | null;
  requested_models: string[];
  response_models: string[];
  persisted_evidence_count: number;
  usage_evidence_count: number;
} {
  const requestedModels = [...new Set(input.evidence.map((item) => item.requested_model?.trim()).filter((value): value is string => Boolean(value)))];
  const responseModels = [...new Set(input.evidence.map((item) => item.response_model?.trim()).filter((value): value is string => Boolean(value)))];
  const usageEvidenceCount = input.evidence.filter((item) => item.usage !== null).length;
  if (!input.evidence.length) {
    return { status: "unverified", reason: "No provider evidence was persisted with the Conversation messages.", requested_models: requestedModels, response_models: responseModels, persisted_evidence_count: 0, usage_evidence_count: 0 };
  }
  if (requestedModels.some((model) => model !== input.requestedModel) || responseModels.some((model) => model !== input.requestedModel)) {
    return { status: "mismatch", reason: `Expected ${input.requestedModel}; persisted provider identity differs.`, requested_models: requestedModels, response_models: responseModels, persisted_evidence_count: input.evidence.length, usage_evidence_count: usageEvidenceCount };
  }
  if (!requestedModels.length || !responseModels.length) {
    return { status: "unverified", reason: "Provider did not persist a response model for every identity check.", requested_models: requestedModels, response_models: responseModels, persisted_evidence_count: input.evidence.length, usage_evidence_count: usageEvidenceCount };
  }
  return { status: "verified", reason: null, requested_models: requestedModels, response_models: responseModels, persisted_evidence_count: input.evidence.length, usage_evidence_count: usageEvidenceCount };
}

export function classifyLiveEnduranceFunctionalStatus(input: {
  completionContract: string | null | undefined;
  providerToolRounds: number;
  requiredToolRounds: number;
  authorizationRequests: number;
  expectedChangedFiles: number;
  changedFiles: number;
}): { status: "passed" | "failed"; reasons: string[] } {
  const reasons: string[] = [];
  if (input.completionContract !== "satisfied") reasons.push("The Provider completion contract was not satisfied.");
  if (input.providerToolRounds < input.requiredToolRounds) reasons.push(`Provider executed ${input.providerToolRounds} tool rounds; ${input.requiredToolRounds} required.`);
  if (input.authorizationRequests !== 1) reasons.push(`Workspace authorization was exercised ${input.authorizationRequests} times; exactly one is required.`);
  if (input.changedFiles < input.expectedChangedFiles) reasons.push(`Workspace Change Set contains ${input.changedFiles} files; ${input.expectedChangedFiles} required.`);
  return { status: reasons.length ? "failed" : "passed", reasons };
}

export function classifyLiveEnduranceOverallStatus(input: {
  mode: LiveEnduranceMode;
  functionalStatus: "passed" | "failed";
  modelIdentityStatus: "verified" | "mismatch" | "unverified";
  reportedAcceptanceStatus: "passed" | "blocked" | "not_applicable";
}): {
  status: "passed" | "failed" | "blocked" | "not_applicable";
  reasons: string[];
} {
  if (input.functionalStatus === "failed") {
    return { status: "failed", reasons: ["Functional acceptance failed."] };
  }
  if (input.mode === "synthetic") {
    return {
      status: "not_applicable",
      reasons: ["Synthetic execution validates control flow only and is not real-provider acceptance."],
    };
  }
  if (input.modelIdentityStatus === "mismatch") {
    return { status: "failed", reasons: ["The Provider response model does not match the requested model."] };
  }
  if (input.modelIdentityStatus !== "verified") {
    return { status: "blocked", reasons: ["The Provider model identity could not be verified."] };
  }
  if (input.reportedAcceptanceStatus !== "passed") {
    return { status: "blocked", reasons: ["Provider-reported input-token acceptance did not pass."] };
  }
  return { status: "passed", reasons: [] };
}

/**
 * An estimate can demonstrate capacity and exercise compaction, but it cannot
 * be presented as provider-metered token acceptance.  Keep that distinction in
 * the machine-readable manifest so release reports cannot accidentally blur it.
 */
export function classifyLiveEnduranceEvidence(input: LiveEnduranceEvidenceInput): {
  measurement_kind: "reported_model_input_tokens" | "estimated_capacity_tokens" | "synthetic_simulation_tokens" | "unavailable";
  capacity_status: "passed" | "below_target" | "not_applicable";
  reported_acceptance: { status: "passed" | "blocked" | "not_applicable"; reason: string | null };
} {
  const target = Math.max(1, Math.floor(input.targetInputTokens));
  if (input.mode === "synthetic") {
    return {
      measurement_kind: "synthetic_simulation_tokens",
      capacity_status: "not_applicable",
      reported_acceptance: { status: "not_applicable", reason: "Synthetic usage validates control flow only." },
    };
  }
  if (input.reportedInputTokens !== null && input.reportedInputTokens >= target) {
    return {
      measurement_kind: "reported_model_input_tokens",
      capacity_status: "passed",
      reported_acceptance: { status: "passed", reason: null },
    };
  }
  if (input.estimatedInputTokens >= target) {
    const reportedReason = input.reportedInputTokens === null
      ? "Provider usage was unavailable"
      : `Provider reported ${input.reportedInputTokens} input tokens`;
    return {
      measurement_kind: "estimated_capacity_tokens",
      capacity_status: "passed",
      reported_acceptance: {
        status: "blocked",
        reason: `${reportedReason}; ${input.accounting} accounting cannot satisfy a ${target}-token reported acceptance target.`,
      },
    };
  }
  return {
    measurement_kind: input.accounting === "unavailable" ? "unavailable" : "estimated_capacity_tokens",
    capacity_status: "below_target",
    reported_acceptance: {
      status: "blocked",
      reason: `Provider-reported input usage is below the ${target}-token acceptance target.`,
    },
  };
}

export function classifyLiveEnduranceMemory(input: {
  heapLowWaterSlopeBytesPerMinute: number;
  peakHeapFractionOfLimit: number;
  sampleCount: number;
}): { status: "passed" | "failed" | "insufficient"; reasons: string[] } {
  if (input.sampleCount < 12) {
    return { status: "insufficient", reasons: ["At least 12 memory samples are required."] };
  }
  const reasons: string[] = [];
  const maxSlope = 2 * 1024 * 1024;
  if (input.heapLowWaterSlopeBytesPerMinute > maxSlope) {
    reasons.push(`Heap low-water growth ${input.heapLowWaterSlopeBytesPerMinute} bytes/min exceeds the ${maxSlope} bytes/min stability limit.`);
  }
  if (input.peakHeapFractionOfLimit > 0.7) {
    reasons.push(`Peak heap fraction ${input.peakHeapFractionOfLimit} exceeds the 0.7 safety limit.`);
  }
  return { status: reasons.length ? "failed" : "passed", reasons };
}
