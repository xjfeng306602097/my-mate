import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord } from "./types.js";
import { agentDagCriticalPath } from "./agent-dag-critical-path.js";

type Interval = [number, number];

export interface AgentDagTiming {
  measurement: "agent_run_and_gate_spans_not_provider_latency";
  scope: "dag_including_final_delivery";
  coverage: "complete" | "partial" | "unavailable";
  observed_at: string;
  elapsed_ms: number | null;
  execution_span_ms: number | null;
  gate_wait_ms: number | null;
  execution_gate_overlap_ms: number | null;
  unattributed_ms: number | null;
  phases: { node_ms: number | null; coordination_ms: number | null; aggregation_ms: number | null };
  active_runs: number;
  pending_gates: number;
  incomplete_records: number;
  critical_path: ReturnType<typeof agentDagCriticalPath>;
}

function timestamp(value: string | null | undefined): number | null {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function duration(intervals: Interval[]): number {
  const sorted = [...intervals].sort((left, right) => left[0] - right[0]);
  let total = 0;
  let end = -Infinity;
  for (const [start, finish] of sorted) {
    total += Math.max(0, finish - Math.max(start, end));
    end = Math.max(end, finish);
  }
  return total;
}

export function agentDagTimingProjection(
  dag: AgentDagRecord,
  runs: AgentRunRecord[],
  gates: AgentDagGateRecord[],
  observedAt = new Date().toISOString(),
): AgentDagTiming {
  const executionRuns = runs.filter((run) => run.workflow_run_id === dag.dag_id && (
    run.node_run_id || run.metadata.orchestration_phase === "coordinate" || run.metadata.orchestration_phase === "reduce"
  ));
  const dagGates = gates.filter((gate) => gate.dag_id === dag.dag_id);
  const terminal = ["completed", "failed", "cancelled"].includes(dag.status);
  const start = timestamp(dag.created_at);
  const observed = timestamp(observedAt);
  const end = terminal ? Math.max(timestamp(dag.updated_at) ?? 0,
    ...executionRuns.map((run) => timestamp(run.finished_at) ?? 0),
    ...dagGates.map((gate) => timestamp(gate.resolved_at) ?? 0)) : observed;
  const validWindow = start !== null && end !== null && end >= start;
  const phaseIntervals = { node: [] as Interval[], coordinate: [] as Interval[], reduce: [] as Interval[] };
  const gateIntervals: Interval[] = [];
  let incomplete = 0;
  const recordInterval = (begin: number | null, finish: number | null, target: Interval[]): void => {
    if (!validWindow || begin === null || finish === null || finish < begin || begin < start! || finish > end!) {
      incomplete += 1;
      return;
    }
    target.push([begin, finish]);
  };
  let activeRuns = 0;
  for (const run of executionRuns) {
    if (!run.started_at && run.status === "queued") continue;
    const phase = run.node_run_id ? "node" : run.metadata.orchestration_phase === "coordinate" ? "coordinate" : "reduce";
    const active = !run.finished_at && (run.status === "running" || run.status === "waiting_human");
    if (active) activeRuns += 1;
    recordInterval(timestamp(run.started_at), timestamp(run.finished_at) ?? (active && !terminal ? end : null), phaseIntervals[phase]);
  }
  for (const gate of dagGates) {
    recordInterval(timestamp(gate.created_at), timestamp(gate.resolved_at) ?? (gate.status === "pending" && !terminal ? end : null), gateIntervals);
  }
  const executionIntervals = Object.values(phaseIntervals).flat();
  const executionMs = duration(executionIntervals);
  const gateMs = duration(gateIntervals);
  const coveredMs = duration([...executionIntervals, ...gateIntervals]);
  const measurable = validWindow && (executionIntervals.length > 0 || gateIntervals.length > 0);
  return {
    measurement: "agent_run_and_gate_spans_not_provider_latency",
    scope: "dag_including_final_delivery",
    coverage: !measurable ? "unavailable" : incomplete ? "partial" : "complete",
    observed_at: observedAt,
    elapsed_ms: validWindow ? end! - start! : null,
    execution_span_ms: measurable ? executionMs : null,
    gate_wait_ms: measurable ? gateMs : null,
    execution_gate_overlap_ms: measurable ? executionMs + gateMs - coveredMs : null,
    unattributed_ms: measurable ? end! - start! - coveredMs : null,
    phases: {
      node_ms: measurable ? duration(phaseIntervals.node) : null,
      coordination_ms: measurable ? duration(phaseIntervals.coordinate) : null,
      aggregation_ms: measurable ? duration(phaseIntervals.reduce) : null,
    },
    active_runs: activeRuns,
    pending_gates: dagGates.filter((gate) => gate.status === "pending").length,
    incomplete_records: incomplete,
    critical_path: agentDagCriticalPath(dag, executionRuns),
  };
}
