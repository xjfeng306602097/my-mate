import { agentDagTimingProjection } from "./agent-dag-timing.js";
import { isPlainObject } from "./utils.js";
import { reportedCostTotals, reportedMoney } from "./agent-cost-reconciliation.js";
import { estimateDagCost, historicalExecutionUsageSamples, type ExecutionCostEstimate } from "./agent-execution-cost.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord, ConversationActionRecord } from "./types.js";

const measured = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const elapsed = (start: string | null, end: string | null): number | null => {
  const duration = Date.parse(end || "") - Date.parse(start || "");
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
};

export function agentDagTraceProjection(input: {
  dag: AgentDagRecord;
  runs: AgentRunRecord[];
  gates: AgentDagGateRecord[];
  actions: ConversationActionRecord[];
  observedAt?: string;
  originalEstimate?: ExecutionCostEstimate;
}) {
  const runs = [...new Map(input.runs.filter(run => run.workspace_id === input.dag.workspace_id &&
    run.workflow_run_id === input.dag.dag_id).map(run => [run.agent_run_id, run])).values()];
  const sessionIds = new Set(runs.map(run => run.session_id).filter(Boolean));
  const receipts = runs.map(run => {
    const usage = isPlainObject(run.metadata.usage_summary) ? run.metadata.usage_summary : {};
    const supervision = run.metadata.provider_invocation === false || run.metadata.root_orchestrator === true && run.metadata.provider_invocation !== true;
    const phase = supervision ? "supervision" : run.metadata.orchestration_phase === "coordinate" ? "coordinate"
      : run.metadata.orchestration_phase === "reduce" || run.metadata.execution_purpose === "synthesis" ? "reduce"
        : run.node_run_id ? "work" : "planning";
    return {
      agent_run_id: run.agent_run_id, node_id: run.node_run_id, session_id: run.session_id,
      phase, attempt: run.attempt, execution_origin: run.execution_origin,
      started_at: run.started_at, finished_at: run.finished_at,
      status: run.status, route: { connection_id: run.binding_snapshot.provider_connection_id, model: run.binding_snapshot.model },
      duration_ms: elapsed(run.started_at, run.finished_at),
      usage: { source: usage.source || null, input_tokens: measured(usage.input_tokens), output_tokens: measured(usage.output_tokens),
        input_accounting: usage.input_token_accounting || "unknown", output_accounting: usage.output_token_accounting || "unknown",
        cache_read_tokens: measured(usage.cache_read_tokens), cache_write_tokens: measured(usage.cache_write_tokens),
        estimated_cost_usd: measured(usage.estimated_cost_usd), provider_reported_cost: reportedMoney(usage.provider_reported_cost),
        cost_status: usage.cost_status || "unavailable" },
    };
  });
  const seenCheckpoints = new Set<string>();
  const billable = [...receipts].sort((a, b) => Date.parse(b.finished_at || b.started_at || "") - Date.parse(a.finished_at || a.started_at || "") || b.agent_run_id.localeCompare(a.agent_run_id)).filter(receipt => {
    if (receipt.usage.source !== "session_checkpoint_aggregate" || !receipt.session_id) return true;
    if (seenCheckpoints.has(receipt.session_id)) return false;
    seenCheckpoints.add(receipt.session_id);
    return true;
  }).filter(receipt => receipt.phase !== "supervision");
  const total = (field: "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "estimated_cost_usd") =>
    billable.length && billable.every(receipt => receipt.usage[field] !== null)
      ? billable.reduce((sum, receipt) => sum + receipt.usage[field]!, 0) : null;
  const estimate = input.originalEstimate || estimateDagCost(input.dag);
  const inputTokens = total("input_tokens");
  const outputTokens = total("output_tokens");
  const actualTokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const actualCost = total("estimated_cost_usd");
  const reportedCosts = reportedCostTotals(billable.map(receipt => receipt.usage.provider_reported_cost));
  const scopedActions = [...new Map(input.actions.filter(action => action.workspace_id === input.dag.workspace_id && sessionIds.has(action.session_id))
    .map(action => [action.action_id, action])).values()];
  const tools = scopedActions.map(action => ({
      action_id: action.action_id, session_id: action.session_id, tool_name: action.tool_name, executor: action.executor,
      status: action.status, duration_ms: elapsed(action.started_at, action.completed_at),
      pending_human_approval: action.status === "pending_approval", error_code: action.error_code,
    }));
  const acceptedSources = new Set<string>();
  let observedAcceptance = false;
  for (const node of input.dag.nodes) {
    const acceptance = node.metadata.research_acceptance;
    if (!isPlainObject(acceptance) || !Array.isArray(acceptance.criteria)) continue;
    observedAcceptance = true;
    for (const criterion of acceptance.criteria) if (isPlainObject(criterion) && Array.isArray(criterion.evidence_keys)) {
      for (const url of criterion.evidence_keys) if (typeof url === "string") acceptedSources.add(url);
    }
  }
  const sourceReads = scopedActions.filter(action => ["web_fetch", "browser_snapshot"].includes(action.tool_name));
  const verifiedUrls = new Set(sourceReads.filter(action => action.status === "succeeded" && acceptedSources.has(String(action.result?.url)))
    .map(action => String(action.result?.url)));
  return {
    schema_version: 1, dag_id: input.dag.dag_id, workspace_id: input.dag.workspace_id,
    measurement: "durable_run_tool_and_gate_spans_not_provider_latency", timing: agentDagTimingProjection(input.dag, runs,
      input.gates.filter(gate => gate.workspace_id === input.dag.workspace_id && gate.dag_id === input.dag.dag_id), input.observedAt),
    estimate, estimate_source: input.originalEstimate ? "frozen_before_execution" : "current_topology_recomputed", receipts, tools,
    aggregate_receipt_run_ids: billable.map(receipt => receipt.agent_run_id),
    effectiveness: { source_read_calls: sourceReads.length, verified_source_count: observedAcceptance ? verifiedUrls.size : null,
      verified_source_read_ratio: observedAcceptance && sourceReads.length ? verifiedUrls.size / sourceReads.length : null,
      successful_tool_call_ratio: tools.length ? tools.filter(tool => tool.status === "succeeded").length / tools.length : null },
    totals: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: actualTokens,
      cache_read_tokens: total("cache_read_tokens"), cache_write_tokens: total("cache_write_tokens"),
      estimated_cost_usd: actualCost, provider_reported_cost: reportedCosts.complete_total,
      reported_costs_by_currency: reportedCosts.by_currency, unreported_cost_receipts: reportedCosts.missing_receipts,
      cost_status: reportedCosts.complete_total ? "reported" : actualCost !== null ? "estimated" : Object.keys(reportedCosts.by_currency).length ? "partial" : "unavailable", unknown_usage_receipts: billable.filter(receipt => receipt.usage.input_tokens === null || receipt.usage.output_tokens === null).length,
      retries: receipts.filter(receipt => receipt.phase !== "supervision" && receipt.execution_origin !== "revision" &&
        (receipt.attempt > 1 || ["retry", "replay"].includes(String(receipt.execution_origin)))).length,
      revisions: receipts.filter(receipt => receipt.phase !== "supervision" && receipt.execution_origin === "revision").length },
    estimate_error: { tokens: actualTokens === null ? null : actualTokens - estimate.total_tokens,
      cost_usd: actualCost === null || estimate.estimated_cost_usd === null ? null : actualCost - estimate.estimated_cost_usd },
    reported_calibration_samples: historicalExecutionUsageSamples(runs, input.dag).length,
  };
}
