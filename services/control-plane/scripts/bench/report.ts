import fs from "node:fs";
import path from "node:path";
import type { BenchSummary, BenchTaskResult } from "./types.js";
import { summarizeCosts } from "./cost.js";

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const round = (value: number, digits = 4) => Number(value.toFixed(digits));

export function summarize(input: { runId: string; mode: "fixture" | "live"; scenario?: string | null;
  results: BenchTaskResult[]; startedAt: string; finishedAt?: string }): BenchSummary {
  const { results } = input;
  const routes = new Set(results.map(result => JSON.stringify([result.provider_connection_id ?? null, result.model ?? null])));
  if (routes.size > 1) throw new Error("Benchmark summary requires the same Provider and model. Split different routes before comparing latency or delivery cost.");
  const resolved = results.filter(r => r.resolved).length;
  const completeUsage = results.filter(r => r.usage_status === "reported" && r.input_tokens !== null && r.output_tokens !== null);
  const cachedUsage = completeUsage.filter(r => r.cache_read_tokens !== null);
  const deliveredUsage = completeUsage.filter(r => r.delivery_succeeded);
  const falseCompletions = results.filter(r => r.verification_completed && r.completion_status === "satisfied"
    && (!r.fail_to_pass_passed || !r.pass_to_pass_passed)).length;
  const inputTokens = cachedUsage.reduce((t, r) => t + r.input_tokens!, 0);
  const cacheRead = cachedUsage.reduce((t, r) => t + r.cache_read_tokens!, 0);
  const errors: Record<string, number> = {};
  for (const r of results) if (r.error_class !== "none") errors[r.error_class] = (errors[r.error_class] || 0) + 1;
  const times = results.map(r => r.wall_time_ms);
  const firstVisible = results.flatMap(r => r.first_visible_output_ms === undefined ? [] : [r.first_visible_output_ms]);
  const recovered = results.flatMap(r => r.recovery_duplicate_tool_calls === undefined ? [] : [r.recovery_duplicate_tool_calls]);
  return {
    ...summarizeCosts(results, results.filter(result => result.delivery_succeeded).length),
    run_id: input.runId, mode: input.mode, scenario: input.scenario ?? null, total_tasks: results.length,
    resolved_count: resolved, resolve_rate: results.length ? round(resolved / results.length) : 0,
    execution_completed_count: results.filter(r => r.execution_completed).length,
    execution_completion_rate: results.length ? round(results.filter(r => r.execution_completed).length / results.length) : 0,
    delivery_succeeded_count: results.filter(r => r.delivery_succeeded).length,
    delivery_success_rate: results.length ? round(results.filter(r => r.delivery_succeeded).length / results.length) : 0,
    usage_complete_tasks: completeUsage.length,
    usage_partial_tasks: results.filter(r => r.usage_status === "partial").length,
    usage_unavailable_tasks: results.filter(r => !r.usage_status || r.usage_status === "unavailable").length,
    mean_input_tokens: completeUsage.length ? round(mean(completeUsage.map(r => r.input_tokens!)), 1) : null,
    mean_output_tokens: completeUsage.length ? round(mean(completeUsage.map(r => r.output_tokens!)), 1) : null,
    mean_tool_rounds: round(mean(results.map(r => r.tool_rounds)), 2),
    cache_hit_ratio: inputTokens > 0 ? round(cacheRead / inputTokens) : null,
    wall_time_ms_p50: percentile(times, 0.5), wall_time_ms_p90: percentile(times, 0.9),
    wall_time_ms_p95: percentile(times, 0.95),
    agent_time_ms_p50: percentile(results.map(r => r.agent_time_ms), 0.5),
    agent_time_ms_p95: percentile(results.map(r => r.agent_time_ms), 0.95),
    false_completion_count: falseCompletions,
    false_completion_rate: results.length ? round(falseCompletions / results.length) : 0,
    timing_observed_tasks: results.filter(r => r.lifecycle_timing && r.lifecycle_timing.completed_spans > 0).length,
    first_visible_output_observed_tasks: firstVisible.length,
    first_visible_output_ms_p50: firstVisible.length ? percentile(firstVisible, 0.5) : null,
    first_visible_output_ms_p95: firstVisible.length ? percentile(firstVisible, 0.95) : null,
    recovery_observed_tasks: recovered.length,
    recovery_duplicate_tool_calls: recovered.length ? recovered.reduce((sum, count) => sum + count, 0) : null,
    mean_input_tokens_per_delivery: deliveredUsage.length ? round(mean(deliveredUsage.map(r => r.input_tokens!)), 1) : null,
    mean_output_tokens_per_delivery: deliveredUsage.length ? round(mean(deliveredUsage.map(r => r.output_tokens!)), 1) : null,
    error_classes: errors, provider_connection_id: results[0]?.provider_connection_id ?? null,
    model: results[0]?.model ?? null, started_at: input.startedAt, finished_at: input.finishedAt || new Date().toISOString(),
  };
}

export function writeRunOutput(outputDir: string, results: BenchTaskResult[], summary: BenchSummary): void {
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "results.jsonl"), results.map(r => JSON.stringify(r)).join("\n") + (results.length ? "\n" : ""), "utf8");
  fs.writeFileSync(path.join(outputDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}
