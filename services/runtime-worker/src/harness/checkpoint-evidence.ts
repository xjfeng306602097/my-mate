import type { HarnessEvidenceEvent } from "../types.js";

/** Turn a completed tool effect into a durable, replay-aware checkpoint event. */
export function checkpointEvidence(event: HarnessEvidenceEvent): HarnessEvidenceEvent | null {
  if (event.kind !== "tool_result") return null;
  const payload = event.inline_payload && typeof event.inline_payload === "object" && !Array.isArray(event.inline_payload)
    ? event.inline_payload as Record<string, unknown>
    : null;
  if (!payload?.checkpoint || !payload.effect_receipt) return null;
  return {
    kind: "model_turn",
    summary: "Provider effect checkpoint saved.",
    source: event.source,
    trace: event.trace,
    inline_payload: {
      phase: "checkpoint",
      checkpoint: payload.checkpoint,
      effect_receipt: payload.effect_receipt,
    },
    created_at: event.created_at,
  };
}
