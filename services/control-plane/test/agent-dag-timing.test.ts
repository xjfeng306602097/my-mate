import assert from "node:assert/strict";
import test from "node:test";
import { agentDagTimingProjection } from "../src/agent-dag-timing.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord } from "../src/types.js";

const time = (seconds: number) => new Date(Date.UTC(2026, 9, 19, 0, 0, seconds)).toISOString();
const dag = (status = "completed") => ({ dag_id: "dag", status, created_at: time(0), updated_at: time(100) }) as AgentDagRecord;
const run = (id: string, start: number, finish: number | null, metadata = {}, node: string | null = id) => ({
  agent_run_id: id, workflow_run_id: "dag", node_run_id: node, metadata,
  status: finish === null ? "running" : "completed", started_at: time(start), finished_at: finish === null ? null : time(finish),
}) as AgentRunRecord;
const gate = (start: number, finish: number | null) => ({ dag_id: "dag", gate_id: "gate", status: finish === null ? "pending" : "approved",
  created_at: time(start), resolved_at: finish === null ? null : time(finish) }) as AgentDagGateRecord;

test("parallel runs are unioned; the virtual orchestrator does not consume human waiting time", () => {
  const timing = agentDagTimingProjection(dag(), [run("front", 0, 20), run("back", 10, 30),
    run("root", 0, 100, {}, null), run("reduce", 80, 110, { orchestration_phase: "reduce" }, null)], [gate(30, 80)], time(200));
  assert.equal(timing.elapsed_ms, 110_000);
  assert.equal(timing.execution_span_ms, 60_000);
  assert.equal(timing.gate_wait_ms, 50_000);
  assert.equal(timing.unattributed_ms, 0);
  assert.equal(timing.phases.node_ms, 30_000);
  assert.equal(timing.phases.aggregation_ms, 30_000);
  assert.equal(timing.coverage, "complete");
});

test("gates and execution can overlap and the overlap is not counted twice", () => {
  const timing = agentDagTimingProjection(dag(), [run("work", 0, 60)], [gate(40, 80), gate(50, 90)], time(200));
  assert.equal(timing.execution_span_ms, 60_000);
  assert.equal(timing.gate_wait_ms, 50_000);
  assert.equal(timing.execution_gate_overlap_ms, 20_000);
  assert.equal(timing.unattributed_ms, 10_000);
});

test("active intervals end at observation; old terminal records do not keep growing", () => {
  const active = agentDagTimingProjection(dag("waiting_human"), [run("work", 0, 20)], [gate(20, null)], time(50));
  assert.equal(active.elapsed_ms, 50_000);
  assert.equal(active.gate_wait_ms, 30_000);
  assert.equal(active.pending_gates, 1);
  const terminal = agentDagTimingProjection(dag(), [run("work", 0, 20)], [gate(20, null)], time(500));
  assert.equal(terminal.elapsed_ms, 100_000);
  assert.equal(terminal.gate_wait_ms, 0);
  assert.equal(terminal.incomplete_records, 1);
  assert.equal(terminal.coverage, "partial");
});

test("missing or corrupt timestamps are disclosed, not presented as zero-latency execution", () => {
  const timing = agentDagTimingProjection(dag(), [{ ...run("bad", 0, 20), finished_at: "invalid" }], [], time(200));
  assert.equal(timing.coverage, "unavailable");
  assert.equal(timing.execution_span_ms, null);
  assert.equal(timing.incomplete_records, 1);
  assert.equal(agentDagTimingProjection({ ...dag(), created_at: "invalid" }, [], [], time(200)).elapsed_ms, null);
});

test("rework attempts contribute real intervals once, without summing concurrent attempts", () => {
  const timing = agentDagTimingProjection(dag(), [run("first", 0, 10), run("rework", 40, 60),
    run("review", 60, 70, { orchestration_phase: "coordinate" }, null)], [gate(10, 40)], time(200));
  assert.equal(timing.phases.node_ms, 30_000);
  assert.equal(timing.phases.coordination_ms, 10_000);
  assert.equal(timing.execution_span_ms, 40_000);
  assert.equal(timing.unattributed_ms, 30_000);
});

test("other DAG runs and gates are excluded and input records remain unchanged", () => {
  const runs = [run("work", 0, 20), { ...run("other", 0, 100), workflow_run_id: "other" }];
  const gates = [{ ...gate(20, 100), dag_id: "other" }];
  const before = JSON.stringify({ runs, gates });
  const timing = agentDagTimingProjection(dag(), runs, gates, time(200));
  assert.equal(timing.execution_span_ms, 20_000);
  assert.equal(timing.gate_wait_ms, 0);
  assert.equal(JSON.stringify({ runs, gates }), before);
});

test("a settled waiting_human attempt is not an active worker after a successful continuation", () => {
  const timing = agentDagTimingProjection(dag(), [{ ...run("paused-attempt", 0, 20), status: "waiting_human" },
    run("continued", 50, 80)], [gate(20, 50)], time(200));
  assert.equal(timing.active_runs, 0);
  assert.equal(timing.incomplete_records, 0);
  assert.equal(timing.coverage, "complete");
  assert.equal(timing.execution_span_ms, 50_000);
});
