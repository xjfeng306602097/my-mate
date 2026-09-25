import { createHash } from "node:crypto";

function digest(value: unknown): string {
  let encoded = "";
  try { encoded = JSON.stringify(value) || "null"; } catch { encoded = String(value); }
  return `sha256:${createHash("sha256").update(encoded, "utf8").digest("hex")}`;
}

/** Stable replay metadata attached to every provider tool result. */
export function effectReceipt(callId: string, output: unknown, status: string | null = null): {
  checkpoint: { checkpoint_id: string; version: 1; replay: "review_required" };
  effect_receipt: { receipt_id: string; tool_call_id: string; status: string; output_digest: string };
} {
  const receiptId = `receipt:${callId}`;
  return {
    checkpoint: {
      checkpoint_id: `provider:${callId}`,
      version: 1,
      replay: "review_required",
    },
    effect_receipt: {
      receipt_id: receiptId,
      tool_call_id: callId,
      status: status || "completed",
      output_digest: digest(output),
    },
  };
}
