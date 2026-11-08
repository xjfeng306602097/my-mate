import assert from "node:assert/strict";
import test from "node:test";
import { reconcileAgentInvoice, reportedCostTotals } from "../src/agent-cost-reconciliation.js";

test("billing reconciles exact decimal receipts and rejects incomplete or mixed currencies", () => {
  const receiptIds = ["run-a", "run-b"];
  const invoice = { currency: "USD", amount_decimal: "0.3", agent_run_ids: receiptIds };
  const reportedCosts = ["0.1", "0.2"].map(amount_decimal => ({ currency: "USD", amount_decimal }));
  assert.equal(reconcileAgentInvoice({ receiptIds, invoice, reportedCosts }).status, "matched");
  const mismatch = reconcileAgentInvoice({ receiptIds, invoice: { ...invoice, amount_decimal: "0.4" }, reportedCosts });
  assert.equal(mismatch.status, "mismatch"); assert.equal(mismatch.difference?.amount_decimal, "-0.1");
  for (const costs of [[reportedCosts[0], null], [reportedCosts[0], { currency: "CNY", amount_decimal: "0.2" }]]) {
    assert.equal(reconcileAgentInvoice({ receiptIds, invoice, reportedCosts: costs }).status, "unverifiable");
  }
  assert.deepEqual(reportedCostTotals([null, { currency: "USD", amount_decimal: "NaN" }]).by_currency, {});
  assert.throws(() => reconcileAgentInvoice({ receiptIds, invoice: { ...invoice, agent_run_ids: ["run-a", "run-a"] }, reportedCosts }), /exactly/u);
});
