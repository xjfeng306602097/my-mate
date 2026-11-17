import assert from "node:assert/strict";
import test from "node:test";
import { lifecycleTraceMetrics } from "../src/lifecycle-trace-metrics.js";
import type { LifecycleSpanRecord } from "../src/lifecycle-trace-store.js";

const span = (id: string, start: number, end: number, operation: string, first?: number): LifecycleSpanRecord => ({
  schema_version: 1, trace_id: "t", span_id: id, parent_span_id: null, name: id, kind: 0,
  started_at: new Date(start).toISOString(), finished_at: new Date(end).toISOString(), duration_ms: end - start,
  status: "ok", attributes: { "gen_ai.operation.name": operation, ...(first === undefined ? {} : { "my_mate.first_content_ms": first }) }, events: [],
});

test("parallel calls use interval unions and nested spans do not inflate elapsed time", () => {
  const model = span("a", 0, 100, "chat", 20);
  const metrics = lifecycleTraceMetrics([span("root", 0, 200, "invoke_agent"), model, model,
    span("b", 50, 150, "chat", 40), span("tool", 100, 180, "execute_tool")]);
  assert.equal(metrics.completed_spans, 4);
  assert.equal(metrics.observed_wall_ms, 200);
  assert.equal(metrics.provider_wall_ms, 150);
  assert.equal(metrics.provider_work_ms, 200);
  assert.equal(metrics.tool_wall_ms, 80);
  assert.equal(metrics.provider_tool_overlap_ms, 50);
  assert.equal(metrics.other_observed_ms, 20);
  assert.equal(metrics.first_content_ms_p50, 20);
  assert.equal(metrics.first_content_ms_p95, 40);
});

test("absent and unfinished measurements stay unknown", () => {
  assert.equal(lifecycleTraceMetrics([]).provider_wall_ms, null);
  const pending = { ...span("pending", 0, 100, "chat"), finished_at: null, status: "unfinished" as const };
  const metrics = lifecycleTraceMetrics([pending]);
  assert.equal(metrics.unfinished_spans, 1);
  assert.equal(metrics.observed_wall_ms, null);
  assert.equal(metrics.first_content_ms_p95, null);
});
