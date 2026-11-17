import assert from "node:assert/strict";
import test from "node:test";
import { conversationContextDiagnostics, renderConversationDiagnostics } from "../src/conversation-diagnostics-view.js";

const context = (bytes, retained) => ({ measurement: "projected_history_not_wire_or_billing", history_utf8_bytes: bytes,
  retained_history_utf8_bytes: retained, categories: Object.fromEntries(["task_inputs", "control_messages", "assistant_history",
    "dependency_results", "other_tool_results"].map((name) => [name, { tokens_estimated: 10 }])) });
const detail = (rounds) => ({ messages: [{ role: "orchestrator", content: { response_source: "provider", round_timings: rounds } }] });
const timing = { elapsedMs: 200, modelAndNetworkMs: 150, toolsMs: 30, preparationMs: 20, firstVisibleMs: 100, technicalRetries: 0 };

test("context replay is projected bytes, not reported tokens or savings", () => {
  const data = detail([{ context_cost: context(100, 0), system_prompt_tokens_estimated: 20, tool_schema_tokens_estimated: 5 },
    { context_cost: context(200, 100), system_prompt_tokens_estimated: 20, tool_schema_tokens_estimated: 5 }]);
  const model = conversationContextDiagnostics(data);
  assert.equal(model.retainedBytes, 100);
  assert.equal(model.historyBytes, 300);
  assert.equal(model.retainedPercent, 33);
  assert.equal(model.coverage, "complete");
  assert.equal(model.categories[0].tokensEstimated, 20);
  const html = renderConversationDiagnostics(data, timing, String);
  assert.match(html, /100 \/ 300 bytes · 33%/);
  assert.match(html, /not wire size or a bill/);
  assert.match(html, /not a token-saving claim/);
  assert.match(html, /Latest turn timing/);
});

test("missing rounds, categories and invalid retained counts disclose partial measurement", () => {
  const data = detail([{ context_cost: context(100, 0) }, {}, { context_cost: context(100, 150) }]);
  const model = conversationContextDiagnostics(data);
  assert.equal(model.coverage, "partial");
  assert.equal(model.measuredRounds, 1);
  assert.equal(model.systemTokensEstimated, null);
  data.messages[0].content.round_timings[0].context_cost.categories = {};
  assert.equal(conversationContextDiagnostics(data).categories[0].tokensEstimated, null);
  assert.equal(conversationContextDiagnostics({}), null);
});

test("timing waits are escaped and old messages are not substituted for latest missing telemetry", () => {
  assert.doesNotMatch(renderConversationDiagnostics({}, { ...timing, waitingCategory: "<img>" }, String), /<img>/);
  const data = detail([{ context_cost: context(10, 0) }]);
  data.messages.push({ role: "orchestrator", content: { response_source: "provider" } });
  assert.equal(conversationContextDiagnostics(data), null);
});
