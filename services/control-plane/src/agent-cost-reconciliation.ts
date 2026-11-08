import { formatDecimal, parseUnsignedDecimal, sumDecimalStrings } from "./evaluation/pricing/decimal.js";
import { isPlainObject } from "./utils.js";

export function reportedMoney(value: unknown): { currency: string; amount_decimal: string } | null {
  if (!isPlainObject(value) || typeof value.currency !== "string" || !/^[A-Z]{3}$/u.test(value.currency) ||
    typeof value.amount_decimal !== "string" || !/^\d{1,24}(?:\.\d{1,18})?$/u.test(value.amount_decimal)) return null;
  return { currency: value.currency, amount_decimal: value.amount_decimal };
}

export function reportedCostTotals(values: unknown[]) {
  const money = values.map(reportedMoney);
  const currencies = [...new Set(money.flatMap(value => value ? [value.currency] : []))].sort();
  const totals = Object.fromEntries(currencies.map(currency => [currency,
    sumDecimalStrings(money.flatMap(value => value?.currency === currency ? [value.amount_decimal] : []))]));
  return { by_currency: totals, missing_receipts: money.filter(value => !value).length,
    complete_total: money.length > 0 && money.every(Boolean) && currencies.length === 1
      ? { currency: currencies[0]!, amount_decimal: totals[currencies[0]!]! } : null };
}

export function reconcileAgentInvoice(input: {
  receiptIds: string[]; reportedCosts: unknown[];
  invoice: { currency: string; amount_decimal: string; agent_run_ids: string[] };
}) {
  const invoice = reportedMoney(input.invoice);
  if (!invoice || !Array.isArray(input.invoice.agent_run_ids) || input.invoice.agent_run_ids.some(id => typeof id !== "string")) throw new Error("Invalid invoice money or receipt IDs");
  const ids = input.invoice.agent_run_ids;
  if (new Set(ids).size !== ids.length || new Set(input.receiptIds).size !== input.receiptIds.length || input.reportedCosts.length !== input.receiptIds.length ||
    ids.length !== input.receiptIds.length || ids.some(id => !input.receiptIds.includes(id))) throw new Error("Invoice must identify exactly the billed AgentRun receipts, without duplicates");
  const costs = reportedCostTotals(input.reportedCosts);
  const reported = costs.complete_total;
  if (!reported || reported.currency !== invoice.currency) return { status: "unverifiable", invoice, reported_costs: costs, difference: null };
  const actual = parseUnsignedDecimal(reported.amount_decimal), billed = parseUnsignedDecimal(invoice.amount_decimal);
  const scale = Math.max(actual.scale, billed.scale);
  const delta = actual.coefficient * 10n ** BigInt(scale - actual.scale) - billed.coefficient * 10n ** BigInt(scale - billed.scale);
  return { status: delta === 0n ? "matched" : "mismatch", invoice, reported_costs: costs,
    difference: { currency: invoice.currency, amount_decimal: formatDecimal({ coefficient: delta, scale }) } };
}
