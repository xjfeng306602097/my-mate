// Node-level token, KV Prompt Cache hit rate, cost, research coverage, memory
// watermark, and web circuit observability projection for an Agent DAG.
import v8 from "node:v8";
import { listAgentResults } from "./agent-orchestration-store.js";
import { computeCacheHitRatio, projectedAgentRunUsage } from "./agent-dag-usage-loop.js";
import { getSharedWebCircuitSnapshot, type SharedWebCircuitSnapshot } from "./agent-dag-web-host-circuit.js";
import { researchRequirements } from "./research-findings.js";
import type { RuntimeMemoryStatus } from "./runtime-memory-monitor.js";
import type { AgentDagRecord, AgentRunRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { getWebNetworkDiagnostics, type WebNetworkDiagnostics } from "./web-network.js";
import { getRelayHostLimiterStats, type RelayLimiterDiagnostics } from "./web-relay-limiter.js";

export interface AgentDagNodeObservability {
  node_id: string;
  name: string;
  status: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number | null;
  cache_hit_ratio: number | null;
  total_tokens: number;
  tool_rounds: number;
  estimated_cost_usd: number | null;
  cost_status: "complete" | "partial" | "unavailable";
  research_coverage: { verified: number; total: number; ratio: number } | null;
}

export interface AgentDagObservabilityProjection {
  totals: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_hit_ratio: number | null;
    total_tokens: number;
    tool_rounds: number;
    estimated_cost_usd: number;
    cost_status: "complete" | "partial" | "unavailable";
  };
  nodes: AgentDagNodeObservability[];
  memory: {
    peak_heap_used_bytes: number;
    peak_rss_bytes: number;
    current_heap_used_bytes: number;
    current_rss_bytes: number;
    current_heap_limit_bytes: number;
    current_heap_used_ratio: number;
    pressure: "normal" | "warning" | "critical";
  };
  web: {
    network: WebNetworkDiagnostics;
    relay: RelayLimiterDiagnostics;
    circuit: SharedWebCircuitSnapshot;
  };
}

function isSyntheticControlRun(run: AgentRunRecord): boolean {
  return run.metadata.provider_invocation === false && run.metadata.budgeted === false && (
    ((run.metadata.control_execution === true || run.metadata.partial_handoff === true) && run.metadata.execution_boundary === "control-plane-in-process") ||
    (run.metadata.fork_snapshot === true && run.metadata.execution_boundary === "fork-snapshot") ||
    run.metadata.orchestration_phase === "reduce"
  );
}

function aggregateNodeUsage(
  dag: AgentDagRecord,
  nodeId: string,
  runs: AgentRunRecord[],
): {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number | null;
  total_tokens: number;
  tool_rounds: number;
  estimated_cost_usd: number | null;
  cost_status: "complete" | "partial" | "unavailable";
} {
  const nodeRuns = runs
    .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === nodeId && !isSyntheticControlRun(run))
    .sort((left, right) => left.attempt - right.attempt || left.created_at.localeCompare(right.created_at));
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let hasCacheRead = false;
  let totalTokens = 0;
  let toolRounds = 0;
  let estimatedCostUsd = 0;
  let pricedRuns = 0;
  let usageRuns = 0;
  const seenCheckpointSessions = new Set<string>();
  for (const run of nodeRuns) {
    const usage = projectedAgentRunUsage(run, dag.session_id);
    if (!usage || usage.total_tokens <= 0) continue;
    if (usage.source === "session_checkpoint_aggregate" && run.session_id) {
      if (seenCheckpointSessions.has(run.session_id)) continue;
      seenCheckpointSessions.add(run.session_id);
    }
    usageRuns += 1;
    inputTokens += usage.input_tokens;
    outputTokens += usage.output_tokens;
    totalTokens += usage.total_tokens;
    toolRounds += usage.tool_rounds;
    if (typeof usage.cache_read_tokens === "number" && Number.isFinite(usage.cache_read_tokens)) {
      cacheReadTokens += Math.max(0, usage.cache_read_tokens);
      hasCacheRead = true;
    }
    if (usage.estimated_cost_usd !== null) {
      estimatedCostUsd += usage.estimated_cost_usd;
      pricedRuns += 1;
    }
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: hasCacheRead ? cacheReadTokens : null,
    total_tokens: totalTokens,
    tool_rounds: toolRounds,
    estimated_cost_usd: pricedRuns > 0 ? Number(estimatedCostUsd.toFixed(8)) : null,
    cost_status: usageRuns > 0 ? (pricedRuns === usageRuns ? "complete" : pricedRuns > 0 ? "partial" : "unavailable") : "unavailable",
  };
}

function nodeResearchCoverage(dag: AgentDagRecord, node: AgentDagRecord["nodes"][number]): { verified: number; total: number; ratio: number } | null {
  const requirements = researchRequirements(node.output_contract);
  if (!requirements.length) return null;
  const latestResult = listAgentResults(node.task_id).at(-1);
  const contract = latestResult?.verification.evidence?.completion_contract;
  const rows = isPlainObject(contract) && isPlainObject(contract.research) && Array.isArray(contract.research.findings)
    ? contract.research.findings
    : Array.isArray(node.metadata.research_findings)
      ? node.metadata.research_findings
      : [];
  const verifiedIds = new Set(
    rows
      .filter((row) => isPlainObject(row) && row.status === "verified" && typeof row.id === "string")
      .map((row) => String(row.id)),
  );
  const verified = requirements.filter((req) => verifiedIds.has(req.id)).length;
  return {
    verified,
    total: requirements.length,
    ratio: Number((verified / requirements.length).toFixed(4)),
  };
}

export function agentDagObservabilityProjection(input: {
  dag: AgentDagRecord;
  runs: AgentRunRecord[];
  memoryStatus?: RuntimeMemoryStatus | null;
}): AgentDagObservabilityProjection {
  const { dag, runs } = input;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let hasCacheRead = false;
  let totalTokens = 0;
  let totalToolRounds = 0;
  let totalCostUsd = 0;
  let pricedNodes = 0;
  let usageNodes = 0;

  const nodes: AgentDagNodeObservability[] = dag.nodes.map((node) => {
    const usage = aggregateNodeUsage(dag, node.node_id, runs);
    const inputTokens = usage.input_tokens;
    const outputTokens = usage.output_tokens;
    const cacheReadTokens = usage.cache_read_tokens;
    const nodeTotalTokens = usage.total_tokens;
    const toolRounds = usage.tool_rounds;
    const estimatedCostUsd = usage.estimated_cost_usd;
    if (nodeTotalTokens > 0) {
      usageNodes += 1;
      totalInput += inputTokens;
      totalOutput += outputTokens;
      totalTokens += nodeTotalTokens;
      totalToolRounds += toolRounds;
      if (typeof cacheReadTokens === "number" && Number.isFinite(cacheReadTokens)) {
        totalCacheRead += Math.max(0, cacheReadTokens);
        hasCacheRead = true;
      }
      if (estimatedCostUsd !== null) {
        totalCostUsd += estimatedCostUsd;
        pricedNodes += 1;
      }
    }
    return {
      node_id: node.node_id,
      name: node.name,
      status: node.status,
      model: node.binding_snapshot.model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_hit_ratio: computeCacheHitRatio(inputTokens, cacheReadTokens),
      total_tokens: nodeTotalTokens,
      tool_rounds: toolRounds,
      estimated_cost_usd: estimatedCostUsd,
      cost_status: usage.cost_status,
      research_coverage: nodeResearchCoverage(dag, node),
    };
  });

  const mem = process.memoryUsage();
  const heapLimit = input.memoryStatus?.sample.heap_limit_bytes || v8.getHeapStatistics().heap_size_limit;
  const currentHeapUsed = input.memoryStatus?.sample.heap_used_bytes ?? mem.heapUsed;
  const currentRss = input.memoryStatus?.sample.rss_bytes ?? mem.rss;
  const currentRatio = heapLimit > 0 ? Number((currentHeapUsed / heapLimit).toFixed(4)) : 0;

  const effectiveInput = totalInput || Number(dag.budget_usage.input_tokens || 0);
  const effectiveOutput = totalOutput || Number(dag.budget_usage.output_tokens || 0);
  const effectiveCacheRead = hasCacheRead ? totalCacheRead : Number(dag.budget_usage.cache_read_tokens || 0);
  const effectiveCacheRatio = hasCacheRead
    ? computeCacheHitRatio(effectiveInput, effectiveCacheRead)
    : dag.budget_usage.cache_hit_ratio ?? null;

  return {
    totals: {
      input_tokens: effectiveInput,
      output_tokens: effectiveOutput,
      cache_read_tokens: effectiveCacheRead,
      cache_hit_ratio: effectiveCacheRatio,
      total_tokens: totalTokens || dag.budget_usage.tokens,
      tool_rounds: totalToolRounds || dag.budget_usage.tool_rounds,
      estimated_cost_usd: Number((usageNodes > 0 ? totalCostUsd : dag.budget_usage.estimated_cost_usd).toFixed(8)),
      cost_status: usageNodes > 0
        ? pricedNodes === usageNodes ? "complete" : pricedNodes > 0 ? "partial" : "unavailable"
        : dag.budget_usage.cost_status === "complete" || dag.budget_usage.cost_status === "partial"
          ? dag.budget_usage.cost_status
          : "unavailable",
    },
    nodes,
    memory: {
      peak_heap_used_bytes: Math.max(Number(dag.budget_usage.peak_heap_used_bytes || 0), currentHeapUsed),
      peak_rss_bytes: Math.max(Number(dag.budget_usage.peak_rss_bytes || 0), currentRss),
      current_heap_used_bytes: currentHeapUsed,
      current_rss_bytes: currentRss,
      current_heap_limit_bytes: heapLimit,
      current_heap_used_ratio: currentRatio,
      pressure: input.memoryStatus?.pressure || (currentRatio >= 0.85 ? "critical" : currentRatio >= 0.7 ? "warning" : "normal"),
    },
    web: {
      network: getWebNetworkDiagnostics(),
      relay: getRelayHostLimiterStats(),
      circuit: getSharedWebCircuitSnapshot(`${dag.workspace_id}:${dag.dag_id}`),
    },
  };
}
