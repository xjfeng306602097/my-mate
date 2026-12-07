/** Shared types for the coding benchmark runner. */
import type { LifecycleTraceMetrics } from "../../src/lifecycle-trace-metrics.js";
import type { EstimatedMoneyAmount, MoneyAmount } from "@my-mate/shared-types/runtime-protocol";
import type { PricingCatalog } from "../../src/evaluation/pricing/catalog.js";

export interface BenchTaskCost {
  source: "estimated";
  status: "complete" | "partial" | "unavailable";
  catalog: PricingCatalog;
  rounds: Array<{ provider: string; connection_id: string; model: string; estimated_cost: EstimatedMoneyAmount | null }>;
}

export type WorkspaceOperation = Record<string, unknown> & { kind: string; path: string };

export interface BenchTask {
  instance_id: string;
  /** Local directory to copy (mutually exclusive with `repo`). */
  repo_path?: string;
  /** Git URL (or local git path) to clone, checked out at `base_commit`. */
  repo?: string;
  base_commit?: string;
  problem_statement: string;
  /** argv; the literal element `{tests}` expands to the selected test ids, otherwise ids are appended. */
  test_command: string[];
  fail_to_pass: string[];
  pass_to_pass: string[];
  /** Exact stdout line emitted by the independent verifier after its assertions. */
  verification_success_marker?: string;
  setup_command?: string[];
  timeout_seconds?: number;
  /** Local-suite only: files written into a fresh git repo at run time. */
  fixture_files?: Record<string, string>;
  /** Local-suite only: the reference fix used by the fixture provider. */
  reference_operations?: WorkspaceOperation[];
}

export type BenchErrorClass =
  | "none" | "setup_failed" | "prepare_failed" | "provider_error" | "workspace_interrupted" | "agent_timeout"
  | "no_change" | "apply_failed" | "test_failed" | "test_timeout" | "completion_incomplete" | "internal_error";

export interface BenchTaskResult {
  instance_id: string;
  resolved: boolean;
  /** SWE-style patch/test success is independent of uninterrupted delivery. */
  execution_completed: boolean;
  completion_status: "satisfied" | "incomplete" | "blocked" | null;
  delivery_succeeded: boolean;
  fail_to_pass_passed: boolean;
  pass_to_pass_passed: boolean;
  verification_completed?: boolean;
  tool_rounds: number;
  tool_calls_by_name: Record<string, number>;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  usage_status: "reported" | "partial" | "unavailable";
  usage_rounds: number;
  memory_recall_status?: "not_requested" | "empty" | "available" | "unavailable";
  first_visible_output_ms?: number;
  recovery_duplicate_tool_calls?: number;
  cost?: BenchTaskCost;
  trace_id: string | null;
  lifecycle_timing?: LifecycleTraceMetrics | null;
  session_id: string | null;
  wall_time_ms: number;
  agent_time_ms: number;
  changed_files: string[];
  error_class: BenchErrorClass;
  error_message: string | null;
  provider_connection_id: string | null;
  model: string | null;
  mode: "fixture" | "live";
  started_at: string;
}

export interface BenchSummary {
  run_id: string;
  mode: "fixture" | "live";
  scenario: string | null;
  total_tasks: number;
  resolved_count: number;
  resolve_rate: number;
  execution_completed_count: number;
  execution_completion_rate: number;
  delivery_succeeded_count: number;
  delivery_success_rate: number;
  usage_complete_tasks: number;
  usage_partial_tasks: number;
  usage_unavailable_tasks: number;
  mean_input_tokens: number | null;
  mean_output_tokens: number | null;
  mean_tool_rounds: number;
  cache_hit_ratio: number | null;
  wall_time_ms_p50: number;
  wall_time_ms_p90: number;
  wall_time_ms_p95: number;
  agent_time_ms_p50: number;
  agent_time_ms_p95: number;
  false_completion_count: number;
  false_completion_rate: number;
  timing_observed_tasks: number;
  first_visible_output_observed_tasks: number;
  first_visible_output_ms_p50: number | null;
  first_visible_output_ms_p95: number | null;
  recovery_observed_tasks: number;
  recovery_duplicate_tool_calls: number | null;
  mean_input_tokens_per_delivery: number | null;
  mean_output_tokens_per_delivery: number | null;
  observed_input_tokens: number | null;
  observed_output_tokens: number | null;
  observed_input_tokens_per_verified_delivery: number | null;
  observed_output_tokens_per_verified_delivery: number | null;
  cost_source: "estimated";
  cost_completeness: "complete" | "partial" | "unavailable";
  cost_complete_tasks: number;
  cost_partial_tasks: number;
  cost_unavailable_tasks: number;
  observed_total_costs_by_currency: MoneyAmount[] | null;
  observed_cost_per_verified_delivery_by_currency: MoneyAmount[] | null;
  error_classes: Record<string, number>;
  provider_connection_id: string | null;
  model: string | null;
  started_at: string;
  finished_at: string;
}
