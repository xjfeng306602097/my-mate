import assert from "node:assert/strict";
import test from "node:test";
import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";

const renderer = indexAppFunctions(readAppSource()).get("renderProposalTracePanel");
assert.ok(renderer);
const render = new Function("getActiveProposalTrace", "statusTone", "escapeHtml", `${renderer.source}; return renderProposalTracePanel({});`);
const escapeHtml = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

function markup(estimate) {
  return render(() => ({ status: "proposed", title: "Cost estimate", proposalId: "test", assignmentCount: 1, costEstimate: estimate }), () => "neutral", escapeHtml);
}

test("proposal costs distinguish historical failure usage from estimates and new charges", () => {
  const html = markup({ total_tokens: 1_100, calibration: { sample_count: 1,
    unsuccessful_samples: { failed: 2, cancelled: 1, input_tokens: 50, output_tokens: 5 } },
    confidence_interval: { lower_tokens: 660, upper_tokens: 1_540 } });
  assert.match(html, /1 matching receipts/);
  assert.match(html, /2 failed, 1 cancelled/);
  assert.match(html, /50 input \/ 5 output tokens/);
  assert.match(html, /Historical usage only, not a new bill or an additional retry charge/);
  assert.match(html, /not a billed total or statistical guarantee/);
});

test("legacy estimates omit unavailable failure statistics instead of inventing zero usage", () => {
  const html = markup({ total_tokens: 1_100, calibration: { sample_count: 1 } });
  assert.doesNotMatch(html, /proposal-cost-unsuccessful/);
  assert.doesNotMatch(markup(null), /proposal-cost-calibration/);
});
