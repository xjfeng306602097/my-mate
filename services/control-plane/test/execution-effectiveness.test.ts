import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExecutionEffectivenessComparison,
  createDeterministicExecutionEffectivenessFixture,
  evaluateExecutionEffectivenessDataQuality,
} from "../src/execution-effectiveness.js";
import type { RunRecord, SessionRecord } from "../src/types.js";

const session = (id: string, metadata: Record<string, unknown> = {}) => ({
  session_id: id, workspace_id: "default", title: id, status: "completed", created_by: "test",
  created_at: "2026-08-27T00:00:00.000Z", updated_at: "2026-08-27T00:00:02.000Z", current_goal: id,
  current_plan_summary: null, latest_run_id: `${id}-run`, active_run_ids: [], last_orchestrator_message_id: null,
  confirmed_plan_revision: null, confirmed_plan_option: null, confirmed_proposal_id: null, archived: false,
  archived_at: null, archived_by: null, hidden: false, hidden_at: null, hidden_by: null, metadata,
} as SessionRecord);
const run = (id: string, sessionId: string, status: "completed" | "failed", extra: Record<string, unknown> = {}) => ({
  run_id: id, session_id: sessionId, template_id: "t", template_version: 1, workspace_id: "default", requested_by: "test", intent: id,
  status, current_summary: "", waiting_reason: null, blocked_reason: null, started_at: "2026-08-27T00:00:00.000Z", finished_at: "2026-08-27T00:00:02.000Z", last_event_id: null,
  created_at: "2026-08-27T00:00:00.000Z", updated_at: "2026-08-27T00:00:02.000Z", inputs: {}, workspace_binding_id: null, proposal_id: null, ...extra,
} as RunRecord);

const legacyRun = (id: string, status: "completed" | "failed") => ({
  ...run(id, "unused", status),
  session_id: undefined,
} as RunRecord & { session_id?: undefined });

test("latency percentiles use observed durations and latest terminal outcomes", () => {
  const sessions = Array.from({ length: 20 }, (_, index) => session(`p${index}`));
  const runs = sessions.map((value, index) => run(value.latest_run_id!, value.session_id, "completed", {
    finished_at: new Date(Date.parse("2026-08-27T00:00:00Z") + (index + 1) * 1000).toISOString() }));
  const obsoleteFailure = run("old-failure", sessions[0]!.session_id, "failed");
  const metric = buildExecutionEffectivenessComparison(sessions, [obsoleteFailure, ...runs]).metrics[0]!;
  assert.equal(metric.success_rate, 1);
  assert.equal(metric.duration_ms_p50, 10000);
  assert.equal(metric.duration_ms_p95, 19000);
  assert.equal(metric.duration_observed_samples, 20);
  runs[0]!.finished_at = "invalid";
  const partial = buildExecutionEffectivenessComparison(sessions, runs);
  assert.equal(partial.metrics[0]!.duration_observed_samples, 19);
  assert.ok(partial.data_quality_gate.routes.direct.reasons.includes("duration_data_incomplete"));
});

test("observed route ignores recommendations, empty delegation lists and stale historical DAGs", () => {
  const result = buildExecutionEffectivenessComparison([
    session("recommended", { orchestration_decision: { recommended_shape: "durable_dag" } }),
    session("empty", { agent_delegations: [] }),
    session("current-direct", { latest_agent_dag_id: "historical-dag", orchestration_decision: { turn_execution_shape: "direct" } }),
    session("current-delegated", { latest_agent_dag_id: "historical-dag", execution_shape_selected: "delegated" }),
    session("legacy-workflow", { execution_shape_selected: "workflow" }),
  ]);
  assert.equal(result.metrics.find((item) => item.route === "direct")?.samples, 3);
  assert.equal(result.metrics.find((item) => item.route === "delegated")?.samples, 1);
  assert.equal(result.metrics.find((item) => item.route === "workflow")?.samples, 1);
});

test("comparison reports direct/delegated/workflow outcomes without changing routing", () => {
  const result = buildExecutionEffectivenessComparison(
    [session("direct"), session("delegated", { execution_shape_selected: "delegated" }), session("workflow", { latest_agent_dag_id: "dag-1" })],
    [run("direct-run", "direct", "completed"), run("delegated-run", "delegated", "failed"), run("workflow-run", "workflow", "completed")],
  );
  assert.equal(result.routing_policy, "observe_only");
  assert.equal(result.metrics.find((item) => item.route === "direct")?.success_rate, 1);
  assert.equal(result.metrics.find((item) => item.route === "delegated")?.success_rate, 0);
  assert.equal(result.metrics.find((item) => item.route === "workflow")?.average_duration_ms, 2000);
});

test("comparison links legacy runs through Session latest_run_id when run has no session_id", () => {
  const result = buildExecutionEffectivenessComparison(
    [session("legacy")],
    [legacyRun("legacy-run", "completed")],
  );
  const direct = result.metrics.find((item) => item.route === "direct");
  assert.equal(direct?.terminal_samples, 1);
  assert.equal(direct?.success_rate, 1);
  assert.equal(direct?.data_quality, "observed");
});

test("deterministic fixture covers route metrics without a provider", () => {
  const fixture = createDeterministicExecutionEffectivenessFixture();
  const result = buildExecutionEffectivenessComparison(fixture.sessions, fixture.runs);
  const direct = result.metrics.find((item) => item.route === "direct")!;
  const delegated = result.metrics.find((item) => item.route === "delegated")!;
  const workflow = result.metrics.find((item) => item.route === "workflow")!;

  assert.equal(fixture.sessions.length, 6);
  assert.equal(direct.samples, 2);
  assert.equal(direct.success_rate, 0.5);
  assert.equal(direct.rework_rate, 0.5);
  assert.equal(direct.average_duration_ms, 1500);
  assert.equal(direct.average_tokens, 150);
  assert.equal(direct.human_intervention_rate, 0.5);
  assert.deepEqual(direct.exit_reasons, { completed: 1, timeout: 1 });
  assert.equal(delegated.success_rate, 1);
  assert.equal(delegated.average_duration_ms, 2250);
  assert.equal(workflow.success_rate, 0.5);
  assert.equal(workflow.human_intervention_rate, 0.5);
  assert.equal(result.routing_policy, "observe_only");
  assert.equal(result.data_quality_gate.eligible, false);
  assert.ok(result.data_quality_gate.routes.direct.reasons.includes("insufficient_samples"));
});

test("data quality gate rejects incomplete dimensions and accepts complete offline samples", () => {
  const fixture = createDeterministicExecutionEffectivenessFixture();
  const observed = buildExecutionEffectivenessComparison(fixture.sessions, fixture.runs).metrics;
  const accepted = evaluateExecutionEffectivenessDataQuality(observed, { minimumSamples: 2 });
  assert.equal(accepted.eligible, true);
  assert.deepEqual(accepted.routes.workflow.reasons, []);

  const incomplete = observed.map((metric) => metric.route === "delegated"
    ? { ...metric, average_tokens: null, exit_reasons: {} }
    : metric);
  const rejected = evaluateExecutionEffectivenessDataQuality(incomplete, { minimumSamples: 2 });
  assert.equal(rejected.eligible, false);
  assert.ok(rejected.routes.delegated.reasons.includes("tokens_unavailable"));
  assert.ok(rejected.routes.delegated.reasons.includes("exit_reason_incomplete"));
});
