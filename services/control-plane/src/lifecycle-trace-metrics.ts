import type { LifecycleSpanRecord } from "./lifecycle-trace-store.js";

type Interval = [number, number];
const duration = (intervals: Interval[]): number => {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0, end = -Infinity;
  for (const [start, stop] of sorted) {
    total += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return total;
};
export const samplePercentile = (values: number[], p: number): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(sorted.length * p) - 1]! : null;
};

/** Union times are elapsed time; work times add concurrent calls. Never add parent and child durations. */
export function lifecycleTraceMetrics(spans: LifecycleSpanRecord[]) {
  const unique = [...new Map(spans.map(span => [`${span.trace_id}:${span.span_id}`, span])).values()];
  const complete = unique.filter(span => span.finished_at !== null && Number.isFinite(Date.parse(span.started_at))
    && Number.isFinite(Date.parse(span.finished_at)) && Date.parse(span.finished_at) >= Date.parse(span.started_at));
  const interval = (span: LifecycleSpanRecord): Interval => [Date.parse(span.started_at), Date.parse(span.finished_at!)];
  const models = complete.filter(span => span.attributes["gen_ai.operation.name"] === "chat");
  const tools = complete.filter(span => span.attributes["gen_ai.operation.name"] === "execute_tool");
  const workers = complete.filter(span => span.attributes["my_mate.phase"] === "worker_dispatch");
  const first = models.map(span => span.attributes["my_mate.first_content_ms"])
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const modelIntervals = models.map(interval), toolIntervals = tools.map(interval);
  const providerWall = duration(modelIntervals), toolWall = duration(toolIntervals);
  const accounted = duration([...modelIntervals, ...toolIntervals]);
  const observed = duration(complete.map(interval));
  return {
    completed_spans: complete.length, unfinished_spans: unique.length - complete.length,
    error_spans: complete.filter(span => span.status === "error").length,
    provider_calls: models.length, tool_calls: tools.length,
    observed_wall_ms: complete.length ? observed : null,
    provider_wall_ms: models.length ? providerWall : null,
    provider_work_ms: models.length ? models.reduce((sum, span) => sum + duration([interval(span)]), 0) : null,
    tool_wall_ms: tools.length ? toolWall : null,
    tool_work_ms: tools.length ? tools.reduce((sum, span) => sum + duration([interval(span)]), 0) : null,
    worker_dispatch_wall_ms: workers.length ? duration(workers.map(interval)) : null,
    provider_tool_overlap_ms: models.length && tools.length ? providerWall + toolWall - accounted : null,
    other_observed_ms: complete.length ? Math.max(0, observed - accounted) : null,
    first_content_ms_p50: samplePercentile(first, 0.5), first_content_ms_p95: samplePercentile(first, 0.95),
  };
}

export type LifecycleTraceMetrics = ReturnType<typeof lifecycleTraceMetrics>;
