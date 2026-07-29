export type LiveEnduranceAccounting = "reported" | "estimated" | "mixed" | "unavailable";
export type LiveEnduranceMode = "live" | "synthetic";

export interface LiveEnduranceEvidenceInput {
  mode: LiveEnduranceMode;
  targetInputTokens: number;
  reportedInputTokens: number;
  estimatedInputTokens: number;
  accounting: LiveEnduranceAccounting;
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
  if (input.reportedInputTokens >= target) {
    return {
      measurement_kind: "reported_model_input_tokens",
      capacity_status: "passed",
      reported_acceptance: { status: "passed", reason: null },
    };
  }
  if (input.estimatedInputTokens >= target) {
    return {
      measurement_kind: "estimated_capacity_tokens",
      capacity_status: "passed",
      reported_acceptance: {
        status: "blocked",
        reason: `Provider reported ${input.reportedInputTokens} input tokens; ${input.accounting} accounting cannot satisfy a ${target}-token reported acceptance target.`,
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
