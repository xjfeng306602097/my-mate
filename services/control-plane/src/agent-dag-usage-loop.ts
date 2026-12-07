// Controlled loop state and usage reconciliation.
import type { ConversationStreamTurnResult } from "./app.js";
import { listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { getTaskCheckpointSessionAggregate } from "./task-checkpoint-store.js";
import type { AgentDagLoopConfig, AgentDagNode, AgentDagRecord, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { estimateUsageCost } from "./evaluation/pricing/estimator.js";
import { recordProviderTokenUsage } from "./control-plane-metrics.js";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";

export interface ControlledLoopRuntimeState {
  iteration: number;
  tokens: number;
  estimated_cost_usd: number;
  runtime_seconds: number;
  tool_rounds: number;
  no_progress_count: number;
  repeated_tool_call_count: number;
  last_output_digest: string | null;
  last_progress_key: string | null;
  action_signature_counts: Record<string, number>;
  limit_reason: string | null;
}

export function controlledLoopConfig(node: AgentDagNode): AgentDagLoopConfig | null {
  return node.kind === "repeat_until" || node.kind === "review_loop" ? node.loop : null;
}

export function controlledLoopState(node: AgentDagNode): ControlledLoopRuntimeState {
  const raw = node.metadata.controlled_loop;
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const counts = value.action_signature_counts && typeof value.action_signature_counts === "object" && !Array.isArray(value.action_signature_counts)
    ? value.action_signature_counts as Record<string, number>
    : {};
  return {
    iteration: Math.max(0, Number(value.iteration || 0)),
    tokens: Math.max(0, Number(value.tokens || 0)),
    estimated_cost_usd: Math.max(0, Number(value.estimated_cost_usd || 0)),
    runtime_seconds: Math.max(0, Number(value.runtime_seconds || 0)),
    tool_rounds: Math.max(0, Number(value.tool_rounds || 0)),
    no_progress_count: Math.max(0, Number(value.no_progress_count || 0)),
    repeated_tool_call_count: Math.max(0, Number(value.repeated_tool_call_count || 0)),
    last_output_digest: typeof value.last_output_digest === "string" ? value.last_output_digest : null,
    last_progress_key: typeof value.last_progress_key === "string" ? value.last_progress_key : null,
    action_signature_counts: { ...counts },
    limit_reason: typeof value.limit_reason === "string" ? value.limit_reason : null,
  };
}

export function loopUsage(result: ConversationStreamTurnResult, content: string, summary: string, task: AgentTaskRecord): { tokens: number; estimatedCostUsd: number | null } {
  const evidence = result.providerEvidence;
  const reportedInput = evidence?.usage.input_tokens;
  const reportedOutput = evidence?.usage.output_tokens;
  const inputTokens = typeof reportedInput === "number" ? reportedInput : Math.ceil(content.length / 4);
  const outputTokens = typeof reportedOutput === "number" ? reportedOutput : Math.ceil(summary.length / 4);
  const usage: UsageSummary = {
    availability: evidence ? "partial" : "unavailable",
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: evidence?.usage.cache_read_tokens ?? null,
    cache_write_tokens: evidence?.usage.cache_write_tokens ?? null,
    reasoning_tokens: evidence?.usage.reasoning_tokens ?? null,
    total_tokens: inputTokens + outputTokens,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const estimated = estimateUsageCost(usage, evidence?.provider || task.binding_snapshot.provider_id, evidence?.model || task.binding_snapshot.model);
  recordProviderTokenUsage({
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: evidence?.usage.cache_read_tokens ?? null,
  });
  return {
    tokens: inputTokens + outputTokens,
    estimatedCostUsd: estimated?.currency.toUpperCase() === "USD" ? Math.max(0, Number(estimated.amount_decimal)) : null,
  };
}

export interface AgentRunUsageProjection {
  source: "session_checkpoint_aggregate" | "provider_evidence_fallback" | "dag_aggregation";
  input_tokens: number;
  reported_input_tokens: number;
  estimated_input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cache_hit_ratio?: number | null;
  reasoning_tokens?: number | null;
  total_tokens: number;
  tool_rounds: number;
  input_token_accounting: "reported" | "estimated" | "mixed" | "unavailable";
  output_token_accounting?: "reported" | "estimated" | "mixed" | "unavailable";
  estimated_cost_usd: number | null;
  cost_status: "complete" | "partial" | "unavailable";
}

export function computeCacheHitRatio(inputTokens: number, cacheReadTokens: number | null | undefined): number | null {
  if (inputTokens <= 0 || typeof cacheReadTokens !== "number" || !Number.isFinite(cacheReadTokens)) return null;
  return Number((Math.min(inputTokens, Math.max(0, cacheReadTokens)) / inputTokens).toFixed(4));
}

export function usageCostStatus(totalTokens: number, estimatedCostUsd: number | null): "complete" | "partial" | "unavailable" {
  if (totalTokens <= 0) return "unavailable";
  return estimatedCostUsd === null ? "partial" : "complete";
}

export function projectedAgentRunUsage(run: AgentRunRecord, parentSessionId: string): AgentRunUsageProjection | null {
  const aggregate = run.session_id && run.session_id !== parentSessionId ? getTaskCheckpointSessionAggregate(run.session_id, run.workspace_id) : null;
  if (aggregate) {
    const usage: UsageSummary = {
      availability: aggregate.input_token_accounting === "unavailable" ? "unavailable" : "partial",
      input_tokens: aggregate.cumulative_input_tokens,
      output_tokens: aggregate.cumulative_output_tokens,
      cache_read_tokens: aggregate.cumulative_cache_read_tokens,
      cache_write_tokens: aggregate.cumulative_cache_write_tokens,
      reasoning_tokens: aggregate.cumulative_reasoning_tokens,
      total_tokens: aggregate.cumulative_total_tokens,
      duration_ms: null,
      turn_count: aggregate.turn_attempts,
      provider_reported_cost: null,
      estimated_cost: null,
    };
    const estimated = estimateUsageCost(usage, run.binding_snapshot.provider_id, run.binding_snapshot.model);
    const estimatedCostUsd = estimated?.currency.toUpperCase() === "USD"
      ? Math.max(0, Number(estimated.amount_decimal))
      : null;
    return {
      source: "session_checkpoint_aggregate",
      input_tokens: aggregate.cumulative_input_tokens,
      reported_input_tokens: aggregate.cumulative_reported_input_tokens,
      estimated_input_tokens: aggregate.cumulative_estimated_input_tokens,
      output_tokens: aggregate.cumulative_output_tokens,
      cache_read_tokens: aggregate.cumulative_cache_read_tokens,
      cache_write_tokens: aggregate.cumulative_cache_write_tokens,
      cache_hit_ratio: computeCacheHitRatio(aggregate.cumulative_input_tokens, aggregate.cumulative_cache_read_tokens),
      reasoning_tokens: aggregate.cumulative_reasoning_tokens,
      total_tokens: aggregate.cumulative_total_tokens,
      tool_rounds: aggregate.tool_rounds,
      input_token_accounting: aggregate.input_token_accounting,
      output_token_accounting: aggregate.output_token_accounting,
      estimated_cost_usd: estimatedCostUsd,
      cost_status: usageCostStatus(aggregate.cumulative_total_tokens, estimatedCostUsd),
    };
  }
  const fallback = run.metadata.usage_summary;
  if (!fallback || typeof fallback !== "object" || Array.isArray(fallback)) return null;
  const value = fallback as Record<string, unknown>;
  const fallbackInputTokens = Math.max(0, Number(value.input_tokens || 0));
  const fallbackCacheRead = typeof value.cache_read_tokens === "number" ? value.cache_read_tokens : null;
  return {
    source: value.source === "dag_aggregation" ? "dag_aggregation" : "provider_evidence_fallback",
    input_tokens: fallbackInputTokens,
    reported_input_tokens: Math.max(0, Number(value.reported_input_tokens || 0)),
    estimated_input_tokens: Math.max(0, Number(value.estimated_input_tokens || 0)),
    output_tokens: Math.max(0, Number(value.output_tokens || 0)),
    cache_read_tokens: fallbackCacheRead,
    cache_write_tokens: typeof value.cache_write_tokens === "number" ? value.cache_write_tokens : null,
    cache_hit_ratio: computeCacheHitRatio(fallbackInputTokens, fallbackCacheRead),
    reasoning_tokens: typeof value.reasoning_tokens === "number" ? value.reasoning_tokens : null,
    total_tokens: Math.max(0, Number(value.total_tokens || 0)),
    tool_rounds: typeof value.tool_rounds === "number" && Number.isFinite(value.tool_rounds)
      ? Math.max(0, value.tool_rounds)
      : run.session_id && run.session_id !== parentSessionId ? listConversationActions(run.session_id).length : 0,
    input_token_accounting: value.input_token_accounting === "reported" || value.input_token_accounting === "estimated" || value.input_token_accounting === "mixed"
      ? value.input_token_accounting
      : "unavailable",
    ...(value.output_token_accounting === "reported" || value.output_token_accounting === "estimated" ||
      value.output_token_accounting === "mixed" || value.output_token_accounting === "unavailable"
      ? { output_token_accounting: value.output_token_accounting } : {}),
    estimated_cost_usd: typeof value.estimated_cost_usd === "number" ? Math.max(0, value.estimated_cost_usd) : null,
    cost_status: value.cost_status === "complete"
      ? "complete"
      : value.cost_status === "partial"
        ? "partial"
        : usageCostStatus(Math.max(0, Number(value.total_tokens || 0)), typeof value.estimated_cost_usd === "number" ? Math.max(0, value.estimated_cost_usd) : null),
  };
}

export function reconcileAgentDagUsage(dag: AgentDagRecord): void {
  const nodeIds = new Set(dag.nodes.map((node) => node.node_id));
  const runs = listAgentRuns(dag.workspace_id).filter((run) =>
    run.workflow_run_id === dag.dag_id && (
      Boolean(run.node_run_id) && nodeIds.has(run.node_run_id!) ||
      run.metadata.orchestration_phase === "coordinate" ||
      run.metadata.orchestration_phase === "reduce"
    ),
  );
  // Workflow control nodes and fork snapshots persist AgentRun records so
  // their AgentResult has a durable producer identity. They never invoked a
  // Provider and must not consume the DAG's AgentRun/token budget. Keep the
  // filter explicit so a real AgentRun with missing legacy metadata remains
  // chargeable rather than silently escaping accounting.
  const budgetedRuns = runs.filter((run) => !(run.metadata.provider_invocation === false && run.metadata.budgeted === false &&
    (((run.metadata.control_execution === true || run.metadata.partial_handoff === true) && run.metadata.execution_boundary === "control-plane-in-process") ||
      (run.metadata.fork_snapshot === true && run.metadata.execution_boundary === "fork-snapshot") ||
      run.metadata.orchestration_phase === "reduce")));
  let tokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let hasCacheRead = false;
  let toolRounds = 0;
  let estimatedCostUsd = 0;
  let pricedRuns = 0;
  let usageRuns = 0;
  let nodeTokens = 0;
  let coordinationTokens = 0;
  let aggregationTokens = 0;
  const chargedCheckpointSessions = new Set<string>();
  for (const run of budgetedRuns) {
    const usage = projectedAgentRunUsage(run, dag.session_id);
    if (!usage) continue;
    // A recovery AgentRun can reuse the same child Session. Checkpoint usage
    // is cumulative for that Session, so charge it once while retaining every
    // historical run in the DAG's run-count budget.
    const duplicateCheckpointUsage = usage.source === "session_checkpoint_aggregate" && !!run.session_id &&
      chargedCheckpointSessions.has(run.session_id);
    if (!duplicateCheckpointUsage) {
      if (usage.source === "session_checkpoint_aggregate" && run.session_id) chargedCheckpointSessions.add(run.session_id);
      usageRuns += 1;
      tokens += usage.total_tokens;
      inputTokens += usage.input_tokens;
      outputTokens += usage.output_tokens;
      if (typeof usage.cache_read_tokens === "number" && Number.isFinite(usage.cache_read_tokens)) {
        cacheReadTokens += Math.max(0, usage.cache_read_tokens);
        hasCacheRead = true;
      }
      if (run.metadata.orchestration_phase === "coordinate") coordinationTokens += usage.total_tokens;
      else if (run.metadata.orchestration_phase === "reduce") aggregationTokens += usage.total_tokens;
      else nodeTokens += usage.total_tokens;
      toolRounds += usage.tool_rounds;
      if (usage.estimated_cost_usd !== null) {
        estimatedCostUsd += usage.estimated_cost_usd;
        pricedRuns += 1;
      }
    }
    const prior = run.metadata.usage_summary;
    if (JSON.stringify(prior) !== JSON.stringify(usage)) {
      run.metadata = { ...run.metadata, usage_summary: usage };
      saveAgentRun(run, { recovery: run.status !== "running" });
    }
  }
  const memory = process.memoryUsage();
  dag.budget_usage.agent_runs = Math.max(dag.budget_usage.agent_runs, budgetedRuns.length);
  dag.budget_usage.tokens = tokens;
  dag.budget_usage.input_tokens = inputTokens;
  dag.budget_usage.output_tokens = outputTokens;
  dag.budget_usage.cache_read_tokens = hasCacheRead ? cacheReadTokens : 0;
  dag.budget_usage.cache_hit_ratio = hasCacheRead ? computeCacheHitRatio(inputTokens, cacheReadTokens) : null;
  dag.budget_usage.node_tokens = nodeTokens;
  dag.budget_usage.coordination_tokens = coordinationTokens;
  dag.budget_usage.aggregation_tokens = aggregationTokens;
  dag.budget_usage.tool_rounds = toolRounds;
  dag.budget_usage.peak_heap_used_bytes = Math.max(Number(dag.budget_usage.peak_heap_used_bytes || 0), memory.heapUsed);
  dag.budget_usage.peak_rss_bytes = Math.max(Number(dag.budget_usage.peak_rss_bytes || 0), memory.rss);
  dag.budget_usage.estimated_cost_usd = Number(estimatedCostUsd.toFixed(8));
  dag.budget_usage.cost_status = usageRuns > 0 && pricedRuns === usageRuns
    ? "complete"
    : pricedRuns > 0
      ? "partial"
      : "unavailable";
}

export function controlledLoopLimit(config: AgentDagLoopConfig, state: ControlledLoopRuntimeState): string | null {
  if (state.iteration >= config.max_iterations) return "max_iterations";
  if (state.tokens >= config.max_tokens) return "max_tokens";
  if (state.estimated_cost_usd >= config.max_cost_usd) return "max_cost";
  if (state.runtime_seconds >= config.max_runtime_seconds) return "max_runtime";
  if (state.tool_rounds >= config.max_tool_rounds) return "max_tool_rounds";
  if (state.no_progress_count >= config.no_progress_limit) return "no_progress";
  if (state.repeated_tool_call_count >= config.repeated_tool_call_limit) return "repeated_tool_call";
  return null;
}

export function extendControlledLoopBudget(config: AgentDagLoopConfig, state: ControlledLoopRuntimeState, response: Record<string, unknown>): AgentDagLoopConfig {
  const next = structuredClone(config);
  const requestedIterations = Number(response.max_iterations || 0);
  next.max_iterations = Math.min(100, Math.max(next.max_iterations + 1, Number.isInteger(requestedIterations) ? requestedIterations : 0));
  next.max_tokens = Math.max(next.max_tokens + 1_000, state.tokens + 1_000);
  next.max_cost_usd = Math.max(next.max_cost_usd + 0.01, state.estimated_cost_usd + 0.01);
  next.max_runtime_seconds = Math.min(604_800, Math.max(next.max_runtime_seconds + 60, state.runtime_seconds + 60));
  next.max_tool_rounds = Math.min(100_000, Math.max(next.max_tool_rounds + 4, state.tool_rounds + 4));
  next.no_progress_limit = Math.min(20, Math.max(next.no_progress_limit + 1, state.no_progress_count + 1));
  next.repeated_tool_call_limit = Math.min(20, Math.max(next.repeated_tool_call_limit + 1, state.repeated_tool_call_count + 1));
  return next;
}

