import type { MoneyAmount } from "@my-mate/shared-types/runtime-protocol";
import { formatDecimal, parseUnsignedDecimal, sumDecimalStrings } from "../../src/evaluation/pricing/decimal.js";
import type { BenchTaskResult } from "./types.js";

// Money remains decimal strings; per-delivery division rounds half up to 12 places.
function divide(amount: string, count: number): string {
  const parsed = parseUnsignedDecimal(amount);
  const denominator = BigInt(count) * 10n ** BigInt(parsed.scale);
  return formatDecimal({ coefficient: (parsed.coefficient * 10n ** 12n + denominator / 2n) / denominator, scale: 12 });
}

export function summarizeCosts(results: BenchTaskResult[], deliveries: number) {
  const groups = new Map<string, string[]>();
  for (const result of results) for (const round of result.cost?.rounds || []) {
    if (!round.estimated_cost) continue;
    const { currency, amount_decimal } = round.estimated_cost;
    const amounts = groups.get(currency) || [];
    amounts.push(amount_decimal);
    groups.set(currency, amounts);
  }
  const total = groups.size ? [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amounts]): MoneyAmount => ({ currency, amount_decimal: sumDecimalStrings(amounts) })) : null;
  const complete = results.filter(result => result.cost?.status === "complete").length;
  const partial = results.filter(result => result.cost?.status === "partial").length;
  const observedTokens = (key: "input_tokens" | "output_tokens") => {
    const known = results.map(result => result[key]).filter((value): value is number => value !== null);
    return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  };
  const input = observedTokens("input_tokens"), output = observedTokens("output_tokens");
  return {
    observed_input_tokens: input, observed_output_tokens: output,
    observed_input_tokens_per_verified_delivery: deliveries && input !== null ? input / deliveries : null,
    observed_output_tokens_per_verified_delivery: deliveries && output !== null ? output / deliveries : null,
    cost_source: "estimated" as const,
    cost_completeness: results.length && complete === results.length ? "complete" as const : total ? "partial" as const : "unavailable" as const,
    cost_complete_tasks: complete, cost_partial_tasks: partial, cost_unavailable_tasks: results.length - complete - partial,
    observed_total_costs_by_currency: total,
    observed_cost_per_verified_delivery_by_currency: deliveries && total
      ? total.map(amount => ({ currency: amount.currency, amount_decimal: divide(amount.amount_decimal, deliveries) })) : null,
  };
}
