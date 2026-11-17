import type { RunRecord, SessionRecord } from "./types.js";
import { samplePercentile } from "./lifecycle-trace-metrics.js";
import { effectivenessRouteFromExecutionShape, executionShapeFromSessionMetadata, type ExecutionEffectivenessRouteKind } from "./execution-classification.js";

export type ExecutionEffectivenessRoute = ExecutionEffectivenessRouteKind;

export interface ExecutionEffectivenessMetric {
  route: ExecutionEffectivenessRoute;
  samples: number;
  terminal_samples: number;
  success_rate: number | null;
  rework_rate: number | null;
  average_duration_ms: number | null;
  duration_ms_p50: number | null;
  duration_ms_p95: number | null;
  duration_observed_samples: number;
  average_tokens: number | null;
  human_intervention_rate: number | null;
  human_intervention_observed_samples: number;
  exit_reasons: Record<string, number>;
  data_quality: "observed" | "partial" | "unavailable";
}

export interface ExecutionEffectivenessRouteQuality {
  eligible: boolean;
  reasons: string[];
}

export interface ExecutionEffectivenessDataQualityGate {
  eligible: boolean;
  minimum_samples: number;
  routes: Record<ExecutionEffectivenessRoute, ExecutionEffectivenessRouteQuality>;
}

export interface DeterministicExecutionEffectivenessFixture {
  sessions: SessionRecord[];
  runs: RunRecord[];
}

function routeForSession(session: SessionRecord): ExecutionEffectivenessRoute {
  const metadata = session.metadata && typeof session.metadata === "object" ? session.metadata as Record<string, unknown> : {};
  return effectivenessRouteFromExecutionShape(executionShapeFromSessionMetadata(metadata));
}

function numberValue(...values: unknown[]): number | null {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

export function buildExecutionEffectivenessComparison(
  sessions: SessionRecord[] = [],
  runs: RunRecord[] = [],
): { generated_at: string; metrics: ExecutionEffectivenessMetric[]; data_quality_gate: ExecutionEffectivenessDataQualityGate; routing_policy: "observe_only" } {
  const runBySession = new Map<string, RunRecord[]>();
  const runById = new Map<string, RunRecord>();
  for (const run of runs) {
    runById.set(run.run_id, run);
    const sessionId = typeof (run as RunRecord & { session_id?: string }).session_id === "string"
      ? (run as RunRecord & { session_id?: string }).session_id! : "";
    if (!sessionId) continue;
    const items = runBySession.get(sessionId) || [];
    items.push(run);
    runBySession.set(sessionId, items);
  }
  const buckets = new Map<ExecutionEffectivenessRoute, { samples: number; terminal: number; success: number; rework: number; durations: number[]; tokens: number[]; interventions: number; interventionObserved: number; reasons: Record<string, number> }>();
  for (const session of sessions) {
    const route = routeForSession(session);
    const bucket = buckets.get(route) || { samples: 0, terminal: 0, success: 0, rework: 0, durations: [], tokens: [], interventions: 0, interventionObserved: 0, reasons: {} };
    bucket.samples += 1;
    const linkedRunIds = new Set<string>([
      ...(session.latest_run_id ? [session.latest_run_id] : []),
      ...session.active_run_ids,
    ]);
    const linkedRuns = [
      ...(runBySession.get(session.session_id) || []),
      ...[...linkedRunIds]
        .map((runId) => runById.get(runId))
        .filter((run): run is RunRecord => !!run),
    ].filter((run, index, all) => all.findIndex((candidate) => candidate.run_id === run.run_id) === index);
    const terminalRuns = linkedRuns.filter((run) => ["completed", "failed", "cancelled"].includes(run.status));
    const terminalRun = terminalRuns.find(run => run.run_id === session.latest_run_id)
      || terminalRuns.sort((a, b) => Date.parse(b.finished_at || b.updated_at) - Date.parse(a.finished_at || a.updated_at))[0];
    if (terminalRun) {
      bucket.terminal += 1;
      if (terminalRun.status === "completed") bucket.success += 1;
      const duration = numberValue(terminalRun.started_at && terminalRun.finished_at ? Date.parse(terminalRun.finished_at) - Date.parse(terminalRun.started_at) : null);
      if (duration !== null) bucket.durations.push(duration);
      const reason = terminalRun.status === "completed" ? "completed" : terminalRun.rerun_reason || terminalRun.status;
      bucket.reasons[reason] = (bucket.reasons[reason] || 0) + 1;
      if (terminalRun.source_run_id || terminalRun.rerun_reason) bucket.rework += 1;
    }
    const metadata = session.metadata && typeof session.metadata === "object" ? session.metadata as Record<string, unknown> : {};
    const tokenCount = numberValue(metadata.total_tokens, metadata.cumulative_total_tokens);
    if (tokenCount !== null) bucket.tokens.push(tokenCount);
    const interventionCount = numberValue(metadata.intervention_count, Array.isArray(metadata.interventions) ? metadata.interventions.length : null);
    if (interventionCount !== null) {
      bucket.interventionObserved += 1;
      if (interventionCount > 0) bucket.interventions += 1;
    }
    buckets.set(route, bucket);
  }
  const metrics = (["direct", "delegated", "workflow"] as const).map((route) => {
    const bucket = buckets.get(route) || { samples: 0, terminal: 0, success: 0, rework: 0, durations: [], tokens: [], interventions: 0, interventionObserved: 0, reasons: {} };
    const average = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    return {
      route, samples: bucket.samples, terminal_samples: bucket.terminal,
      success_rate: bucket.terminal ? bucket.success / bucket.terminal : null,
      rework_rate: bucket.terminal ? bucket.rework / bucket.terminal : null,
      average_duration_ms: average(bucket.durations), average_tokens: average(bucket.tokens),
      duration_ms_p50: samplePercentile(bucket.durations, 0.5), duration_ms_p95: samplePercentile(bucket.durations, 0.95),
      duration_observed_samples: bucket.durations.length,
      human_intervention_rate: bucket.samples ? bucket.interventions / bucket.samples : null,
      human_intervention_observed_samples: bucket.interventionObserved,
      exit_reasons: bucket.reasons,
      data_quality: bucket.samples === 0 ? "unavailable" : bucket.terminal === bucket.samples ? "observed" : "partial",
    } satisfies ExecutionEffectivenessMetric;
  });
  return {
    generated_at: new Date().toISOString(),
    metrics,
    data_quality_gate: evaluateExecutionEffectivenessDataQuality(metrics),
    routing_policy: "observe_only",
  };
}

/**
 * The gate is intentionally strict: routing experiments must be based on
 * complete, terminal samples for every route and every reported dimension.
 */
export function evaluateExecutionEffectivenessDataQuality(
  metrics: ExecutionEffectivenessMetric[],
  options: { minimumSamples?: number } = {},
): ExecutionEffectivenessDataQualityGate {
  const minimumSamples = Math.max(1, Math.floor(options.minimumSamples ?? 30));
  const routes = (['direct', 'delegated', 'workflow'] as const).reduce((result, route) => {
    const metric = metrics.find((item) => item.route === route);
    const reasons: string[] = [];
    if (!metric) reasons.push('missing_route');
    else {
      if (metric.samples < minimumSamples) reasons.push('insufficient_samples');
      if (metric.terminal_samples !== metric.samples) reasons.push('non_terminal_samples');
      if (metric.average_duration_ms === null) reasons.push('duration_unavailable');
      if (metric.duration_observed_samples !== metric.terminal_samples) reasons.push('duration_data_incomplete');
      if (metric.average_tokens === null) reasons.push('tokens_unavailable');
      if (metric.human_intervention_rate === null || metric.human_intervention_observed_samples !== metric.samples) reasons.push('intervention_data_unavailable');
      if (Object.values(metric.exit_reasons).reduce((total, count) => total + count, 0) !== metric.terminal_samples) {
        reasons.push('exit_reason_incomplete');
      }
    }
    result[route] = { eligible: reasons.length === 0, reasons };
    return result;
  }, {} as Record<ExecutionEffectivenessRoute, ExecutionEffectivenessRouteQuality>);
  return {
    eligible: Object.values(routes).every((route) => route.eligible),
    minimum_samples: minimumSamples,
    routes,
  };
}

function fixtureSession(
  id: string,
  route: ExecutionEffectivenessRoute,
  runId: string,
  totalTokens: number,
  interventionCount: number,
): SessionRecord {
  return {
    session_id: id,
    workspace_id: "fixture",
    title: id,
    status: "completed",
    created_by: "deterministic-fixture",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
    current_goal: id,
    current_plan_summary: null,
    latest_run_id: runId,
    active_run_ids: [],
    last_orchestrator_message_id: null,
    confirmed_plan_revision: null,
    confirmed_plan_option: null,
    confirmed_proposal_id: null,
    archived: false,
    archived_at: null,
    archived_by: null,
    hidden: false,
    hidden_at: null,
    hidden_by: null,
    metadata: {
      execution_shape_selected: route === "workflow" ? "durable_dag" : route,
      total_tokens: totalTokens,
      intervention_count: interventionCount,
    },
  };
}

function fixtureRun(
  id: string,
  sessionId: string,
  status: "completed" | "failed" | "cancelled",
  startedAt: string,
  finishedAt: string,
  extra: Partial<RunRecord> = {},
): RunRecord {
  return {
    run_id: id,
    template_id: "deterministic-fixture",
    template_version: 1,
    workspace_id: "fixture",
    requested_by: "deterministic-fixture",
    intent: id,
    status,
    current_summary: "",
    waiting_reason: null,
    blocked_reason: null,
    started_at: startedAt,
    finished_at: finishedAt,
    last_event_id: null,
    created_at: startedAt,
    updated_at: finishedAt,
    inputs: {},
    workspace_binding_id: null,
    proposal_id: null,
    ...extra,
    session_id: sessionId,
  } as RunRecord & { session_id: string };
}

/** Stable, provider-free samples for offline evaluator and release-gate tests. */
export function createDeterministicExecutionEffectivenessFixture(): DeterministicExecutionEffectivenessFixture {
  const sessions: SessionRecord[] = [];
  const runs: RunRecord[] = [];
  const add = (
    route: ExecutionEffectivenessRoute,
    index: number,
    status: "completed" | "failed" | "cancelled",
    durationSeconds: number,
    tokens: number,
    interventions: number,
    extra: Partial<RunRecord> = {},
  ) => {
    const id = `${route}-${index}`;
    const runId = `${id}-run`;
    const started = `2026-01-01T00:0${index}:00.000Z`;
    const finished = new Date(Date.parse(started) + durationSeconds * 1000).toISOString();
    sessions.push(fixtureSession(id, route, runId, tokens, interventions));
    runs.push(fixtureRun(runId, id, status, started, finished, extra));
  };
  add("direct", 1, "completed", 1, 100, 0);
  add("direct", 2, "failed", 2, 200, 1, { source_run_id: "direct-1-run", rerun_reason: "timeout" });
  add("delegated", 1, "completed", 3, 300, 1);
  add("delegated", 2, "completed", 1.5, 500, 0);
  add("workflow", 1, "completed", 4, 700, 2);
  add("workflow", 2, "cancelled", 2.5, 900, 0);
  return { sessions, runs };
}
