import assert from "node:assert/strict";
import test from "node:test";
import { agentDagTraceProjection } from "../src/agent-dag-trace.js";
import { estimateDagCost } from "../src/agent-execution-cost.js";
import type { AgentDagRecord, AgentRunRecord, ConversationActionRecord } from "../src/types.js";

const time = (second: number) => new Date(Date.UTC(2026, 9, 26, 0, 0, second)).toISOString();
const dag = { workspace_id: "one", dag_id: "dag", status: "completed", created_at: time(0), updated_at: time(100),
  nodes: [], orchestrator_binding: null, objective: "Trace", policy: {} } as unknown as AgentDagRecord;
const run = (id: string, second: number, metadata: Record<string, unknown> = {}) => ({
  agent_run_id: id, workspace_id: "one", workflow_run_id: "dag", node_run_id: id, session_id: id,
  status: "completed", started_at: time(0), finished_at: time(second), attempt: 1, execution_origin: "initial",
  binding_snapshot: { provider_connection_id: "route", model: "model" }, metadata,
}) as AgentRunRecord;
const usage = (count: number) => ({ source: "session_checkpoint_aggregate", input_tokens: count, output_tokens: 10,
  input_token_accounting: "reported", output_token_accounting: "reported", cache_read_tokens: 0, cache_write_tokens: 0 });

test("source effectiveness counts distinct acceptance evidence instead of every successful page read", () => {
  const url = "https://jobs.example/detail/1?original=1";
  const sourceDag = { ...dag, nodes: [{ node_id: "city", status: "completed", depends_on: [], metadata: { research_acceptance: { criteria: [{ evidence_keys: [url] }] } } }] } as unknown as AgentDagRecord;
  const action = (id: string, source: string) => ({ workspace_id: "one", session_id: "city", action_id: id, tool_name: "web_fetch",
    status: "succeeded", result: { url: source } }) as unknown as ConversationActionRecord;
  const report = agentDagTraceProjection({ dag: sourceDag, runs: [run("city", 20)], gates: [], originalEstimate: estimateDagCost(dag), actions: [action("one", url), action("duplicate", url), action("lead", "https://jobs.example/search")] });
  assert.equal(report.effectiveness.source_read_calls, 3);
  assert.equal(report.effectiveness.verified_source_count, 1);
  assert.equal(report.effectiveness.verified_source_read_ratio, 1 / 3);
  assert.equal(report.effectiveness.successful_tool_call_ratio, 1);
});

test("trace filters workspace boundaries, deduplicates checkpoints by time, and excludes virtual supervision", () => {
  const newest = { ...run("new", 50, { usage_summary: usage(150), orchestration_phase: "reduce" }), session_id: "child", attempt: 2, execution_origin: "replay" } as AgentRunRecord;
  const old = { ...run("old", 20, { usage_summary: usage(100) }), session_id: "child" };
  const root = { ...run("root", 100, { root_orchestrator: true }), node_run_id: null };
  const foreign = { ...run("foreign", 100), workspace_id: "two" };
  const action = { workspace_id: "one", session_id: "child", action_id: "action", tool_name: "browser_snapshot", executor: "desktop",
    status: "succeeded", started_at: time(10), completed_at: time(12), error_code: null } as ConversationActionRecord;
  const report = agentDagTraceProjection({ dag, runs: [newest, root, foreign, old, newest], gates: [], actions: [action, action, { ...action, workspace_id: "two", action_id: "foreign-action" }] });
  assert.equal(report.receipts.length, 3);
  assert.deepEqual(report.aggregate_receipt_run_ids, ["new"]);
  assert.equal(report.totals.input_tokens, 150);
  assert.equal(report.totals.total_tokens, 160);
  assert.equal(report.totals.cache_read_tokens, 0);
  assert.equal(report.totals.estimated_cost_usd, null);
  assert.equal(report.totals.retries, 1);
  assert.equal(report.tools.length, 1);
  assert.equal(report.tools[0]!.duration_ms, 2000);
  assert.equal(report.receipts.find(receipt => receipt.agent_run_id === "new")?.phase, "reduce");
  assert.equal(report.timing.execution_span_ms, 50_000);
});

test("missing receipts stay unknown and a frozen estimate is used without rewriting history", () => {
  const estimate = { ...estimateDagCost(dag), total_tokens: 1234 };
  const report = agentDagTraceProjection({ dag, runs: [run("unknown", 10)], gates: [], actions: [], originalEstimate: estimate });
  assert.equal(report.totals.total_tokens, null);
  assert.equal(report.totals.cache_read_tokens, null);
  assert.equal(report.totals.unknown_usage_receipts, 1);
  assert.equal(report.estimate_error.tokens, null);
  assert.equal(report.estimate_source, "frozen_before_execution");
  assert.equal(report.estimate.total_tokens, 1234);
});

test("trace sums provider bills after checkpoint deduplication without treating partial bills as complete", () => {
  const billed = (amount_decimal: string) => ({ ...usage(100), provider_reported_cost: { currency: "USD", amount_decimal } });
  const first = run("first", 10, { usage_summary: billed("0.1") });
  const second = run("second", 20, { usage_summary: billed("0.2") });
  const report = agentDagTraceProjection({ dag, runs: [first, second], gates: [], actions: [] });
  assert.deepEqual(report.totals.provider_reported_cost, { currency: "USD", amount_decimal: "0.3" });
  assert.equal(report.totals.cost_status, "reported");
  const partial = agentDagTraceProjection({ dag, runs: [first, run("unknown", 20)], gates: [], actions: [] });
  assert.equal(partial.totals.provider_reported_cost, null);
  assert.deepEqual(partial.totals.reported_costs_by_currency, { USD: "0.1" });
  assert.equal(partial.totals.unreported_cost_receipts, 1);
  assert.equal(partial.totals.cost_status, "partial");
});

test("intentional revisions and virtual supervision do not inflate failure retry counts", () => {
  const revision = { ...run("revision", 20), attempt: 2, execution_origin: "revision" } as AgentRunRecord;
  const supervision = run("supervisor", 30, { provider_invocation: false });
  supervision.attempt = 3;
  const report = agentDagTraceProjection({ dag, runs: [revision, supervision], gates: [], actions: [] });
  assert.equal(report.totals.retries, 0);
  assert.equal(report.totals.revisions, 1);
});
