/**
 * The only legal terminal classifications for a Conversation turn.
 *
 * Keep this type deliberately closed.  Callers must classify an unknown or
 * missing Provider result as incomplete/failed instead of silently treating
 * it as a successful turn.
 */
export type TurnOutcome =
  | { kind: "completed"; contract: "satisfied" }
  | { kind: "incomplete"; reason: string; resumable: true }
  | { kind: "blocked"; reason: string }
  | { kind: "interrupted"; by: "user" | "lease_fenced" | "shutdown" | "provider" }
  | { kind: "limit"; which: "tool_rounds" | "continuation" | "budget" }
  | { kind: "failed"; code: string; partial_evidence?: unknown };

export type TurnCheckpointStatus = "in_progress" | "resumable" | "waiting_human" | "completed" | "failed" | "superseded";

export interface TurnOutcomeInput {
  completionContract?: { status?: unknown; reason?: unknown } | null;
  providerFinishReason?: string | null;
  providerEvidencePresent?: boolean;
  interruptedBy?: "user" | "lease_fenced" | "shutdown" | "provider";
  limit?: "tool_rounds" | "continuation" | "budget";
  blockedReason?: string | null;
  failureCode?: string | null;
  partialEvidence?: unknown;
}

function reason(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** Classify a provider/loop result without a success fallback. */
export function classifyTurnOutcome(input: TurnOutcomeInput): TurnOutcome {
  if (input.failureCode?.trim()) {
    return {
      kind: "failed",
      code: input.failureCode.trim(),
      ...(input.partialEvidence === undefined ? {} : { partial_evidence: input.partialEvidence }),
    };
  }
  if (input.interruptedBy) return { kind: "interrupted", by: input.interruptedBy };
  if (input.limit) return { kind: "limit", which: input.limit };
  if (input.blockedReason?.trim() || input.completionContract?.status === "blocked") {
    return {
      kind: "blocked",
      reason: reason(input.blockedReason || input.completionContract?.reason, "The turn requires user action before it can continue."),
    };
  }
  if (input.completionContract?.status === "satisfied") {
    return { kind: "completed", contract: "satisfied" };
  }
  if (input.completionContract?.status === "incomplete") {
    return {
      kind: "incomplete",
      reason: reason(input.completionContract.reason, "The completion contract remains incomplete."),
      resumable: true,
    };
  }
  // A terminal Provider response without a completion contract is not proof
  // that task work is complete. Preserve the turn for recovery/review.
  if (!input.providerEvidencePresent || input.providerFinishReason !== "stop") {
    return {
      kind: "incomplete",
      reason: "The turn ended without a verifiable completion contract.",
      resumable: true,
    };
  }
  return {
    kind: "incomplete",
    reason: "The Provider stopped without declaring a satisfied completion contract.",
    resumable: true,
  };
}

/** Map a closed outcome to the durable checkpoint lifecycle. */
export function checkpointStatusFor(outcome: TurnOutcome): TurnCheckpointStatus {
  switch (outcome.kind) {
    case "completed":
      return "completed";
    case "blocked":
      return "waiting_human";
    case "incomplete":
    case "interrupted":
      return "resumable";
    case "limit":
      return outcome.which === "budget" ? "waiting_human" : "resumable";
    case "failed":
      return "failed";
  }
}

/** Public response status retained for the existing HTTP/SSE wire contract. */
export function publicTerminalStatusFor(outcome: TurnOutcome): "completed" | "interrupted" | "blocked" {
  switch (outcome.kind) {
    case "completed":
      return "completed";
    case "blocked":
      return "blocked";
    case "incomplete":
    case "interrupted":
    case "limit":
    case "failed":
      return "interrupted";
  }
}
