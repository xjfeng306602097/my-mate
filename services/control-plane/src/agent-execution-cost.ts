import type { AgentBindingSnapshot, AgentDagNode, AgentDagRecord, AgentRunRecord, AgentTaskRecord, ExecutionShape } from "./types.js";
import { estimateUsageCost } from "./evaluation/pricing/estimator.js";
import type { PricingCatalog } from "./evaluation/pricing/catalog.js";
import { taskExecutionPurpose, taskOutputTokenBudget, taskToolRoundBudget } from "./agent-task-execution-policy.js";

export type ExecutionCostStatus = "complete" | "partial" | "unavailable";

export type ExecutionCostConfidence = "low" | "medium" | "high";

export interface ExecutionCostBucket {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number | null;
}

export interface ExecutionCostBreakdown {
  node_execution: ExecutionCostBucket;
  context_handoff: ExecutionCostBucket;
  coordination: ExecutionCostBucket;
  aggregation: ExecutionCostBucket;
  retry: ExecutionCostBucket;
  tool_calls: ExecutionCostBucket;
  /** Input that can be served from a provider cache; it is informational and is not added twice. */
  cacheable_input: number;
}

export interface ExecutionCostConfidenceInterval {
  method?: "heuristic_scenario_range";
  lower_tokens: number;
  upper_tokens: number;
  lower_cost_usd: number | null;
  upper_cost_usd: number | null;
}

export interface HistoricalExecutionUsageSample {
  outcome?: "completed" | "failed" | "cancelled";
  includes_retries?: boolean;
  provider_id?: string;
  provider_connection_id?: string;
  connection_revision?: string;
  model_deployment_id?: string;
  model?: string;
  phase?: "direct" | "work" | "coordinate" | "reduce";
  task_type?: string;
  task_input_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  context_handoff_tokens?: number;
  coordination_tokens?: number;
  aggregation_tokens?: number;
  retry_tokens?: number;
  tool_call_tokens?: number;
}

export interface ExecutionCostCalibrationProfile {
  task_type: string;
  input_tokens: number;
}

export interface ExecutionCostEstimate {
  shape: ExecutionShape;
  agent_runs: number;
  tool_rounds: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number | null;
  cost_status: ExecutionCostStatus;
  parallelism_benefit_score: number;
  rationale: string[];
  breakdown: ExecutionCostBreakdown;
  confidence: ExecutionCostConfidence;
  confidence_interval: ExecutionCostConfidenceInterval;
  estimation_sources: string[];
  calibration?: {
    sample_count: number;
    method: "route_phase_median" | "contract_heuristic";
    stratification: "task_type_input_size";
    fallback_reason: string | null;
    includes_cache_savings: false;
    unsuccessful_samples?: { failed: number; cancelled: number; input_tokens: number; output_tokens: number };
  };
}

export interface ExecutionCostComparison {
  direct: ExecutionCostEstimate;
  delegated: ExecutionCostEstimate;
  durable_dag: ExecutionCostEstimate;
  recommended_shape: ExecutionShape;
  downgrade_reason: string | null;
}

export interface AgentTaskCostEstimate {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  tool_rounds: number;
  estimated_cost_usd: number | null;
  cost_status: ExecutionCostStatus;
}

const DEFAULT_OUTPUT_TOKENS = 4_096;
const TOKEN_BYTES = 4;
const DEFAULT_DEPENDENCY_SUMMARY_TOKENS = 256;
const DEFAULT_ARTIFACT_REFERENCE_TOKENS = 64;
const DEFAULT_TOOL_CALL_PROTOCOL_TOKENS = 128;
const CALIBRATION_FALLBACK_REASON = "No reported receipts match the frozen route, phase, task type and task-input size bucket; using contract heuristics for unmatched work.";

function nonNegative(value: unknown): number {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.ceil(parsed)) : 0;
}

function median(values: number[], fallback: number): number {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((left, right) => left - right);
  if (!sorted.length) return fallback;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : Math.ceil((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function sampleMatchesRoute(sample: HistoricalExecutionUsageSample, binding: AgentBindingSnapshot | null): boolean {
  return !!binding && sample.provider_connection_id === binding.provider_connection_id && sample.model === binding.model &&
    (sample.provider_id === undefined || sample.provider_id === binding.provider_id) &&
    (sample.connection_revision === undefined || sample.connection_revision === binding.connection_revision) &&
    (sample.model_deployment_id === undefined || sample.model_deployment_id === binding.model_deployment_id);
}

function inputSizeBucket(tokens: number): "small" | "medium" | "large" {
  return tokens <= 4_096 ? "small" : tokens <= 16_384 ? "medium" : "large";
}

function matchingUsageSamples(samples: HistoricalExecutionUsageSample[], binding: AgentBindingSnapshot | null, phase: HistoricalExecutionUsageSample["phase"], taskType: string, taskInputTokens: number): HistoricalExecutionUsageSample[] {
  return samples.filter((sample) => sample.phase === phase && sampleMatchesRoute(sample, binding) &&
    sample.task_type === taskType && Number.isFinite(sample.task_input_tokens) && sample.task_input_tokens! >= 0 &&
    inputSizeBucket(sample.task_input_tokens!) === inputSizeBucket(taskInputTokens) &&
    Number.isFinite(sample.input_tokens) && Number.isFinite(sample.output_tokens) && sample.input_tokens! >= 0 && sample.output_tokens! >= 0);
}

function routePhaseSamples(samples: HistoricalExecutionUsageSample[], binding: AgentBindingSnapshot | null, phase: HistoricalExecutionUsageSample["phase"], taskType: string, taskInputTokens: number): HistoricalExecutionUsageSample[] {
  const matching = matchingUsageSamples(samples, binding, phase, taskType, taskInputTokens)
    .filter((sample) => !sample.outcome || sample.outcome === "completed");
  const cumulative = matching.filter((sample) => sample.includes_retries === true);
  return cumulative.length ? cumulative : matching;
}

function unsuccessfulSampleCalibration(samples: Iterable<HistoricalExecutionUsageSample>): Pick<NonNullable<ExecutionCostEstimate["calibration"]>, "unsuccessful_samples"> {
  const unsuccessful = [...new Set(samples)].filter((sample) => sample.outcome === "failed" || sample.outcome === "cancelled");
  return unsuccessful.length ? { unsuccessful_samples: {
    failed: unsuccessful.filter((sample) => sample.outcome === "failed").length,
    cancelled: unsuccessful.filter((sample) => sample.outcome === "cancelled").length,
    input_tokens: unsuccessful.reduce((sum, sample) => sum + sample.input_tokens!, 0),
    output_tokens: unsuccessful.reduce((sum, sample) => sum + sample.output_tokens!, 0),
  } } : {};
}

function nodeExecutionPhase(node: AgentDagNode): "reduce" | "work" {
  return taskExecutionPurpose(node) === "synthesis" ? "reduce" : "work";
}

function nodeTaskType(node: AgentDagNode): string {
  return typeof node.metadata.task_type === "string" && node.metadata.task_type.trim()
    ? node.metadata.task_type.trim() : taskExecutionPurpose(node);
}

function nodeInputTokens(node: AgentDagNode): number {
  return approximateTokenCount({ objective: node.objective || node.name, state_input: node.state_input, context: node.metadata });
}

function executableCostNodes(nodes: AgentDagNode[]): AgentDagNode[] {
  return nodes.filter((node) => ["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(node.kind));
}

export function executionCostCalibrationProfile(input:
  | { node: AgentDagNode }
  | { phase: "direct"; objective: string; task_type?: string }
  | { phase: "coordinate" }
  | { phase: "reduce"; dag: Pick<AgentDagRecord, "objective" | "nodes"> },
): ExecutionCostCalibrationProfile {
  if ("node" in input) return { task_type: nodeTaskType(input.node), input_tokens: nodeInputTokens(input.node) };
  if (input.phase === "coordinate") return { task_type: "coordinate", input_tokens: 512 };
  if (input.phase === "reduce") return { task_type: "synthesis",
    input_tokens: approximateTokenCount(input.dag.objective) + executableCostNodes(input.dag.nodes).length * DEFAULT_DEPENDENCY_SUMMARY_TOKENS };
  return { task_type: input.task_type?.trim() || "direct", input_tokens: approximateTokenCount(input.objective) };
}

export function historicalExecutionUsageSamples(runs: AgentRunRecord[], dag: Pick<AgentDagRecord, "nodes" | "orchestrator_binding">): HistoricalExecutionUsageSample[] {
  const checkpointSessions = new Set<string>();
  const routes = [dag.orchestrator_binding, ...dag.nodes.map((node) => node.binding_snapshot)]
    .filter((binding): binding is AgentBindingSnapshot => binding !== null);
  return runs.filter((run) => {
    const usage = run.metadata.usage_summary;
    const providerRoute = run.metadata.provider_route as Record<string, unknown> | undefined;
    return ["completed", "failed", "cancelled"].includes(run.status) && run.finished_at &&
      (!providerRoute?.actual_connection_id || providerRoute.actual_connection_id === run.binding_snapshot.provider_connection_id) &&
      (!providerRoute?.actual_model || providerRoute.actual_model === run.binding_snapshot.model) &&
      routes.some((binding) => sampleMatchesRoute(run.binding_snapshot, binding)) &&
      usage && typeof usage === "object" && !Array.isArray(usage) &&
      (usage as Record<string, unknown>).input_token_accounting === "reported" &&
      (usage as Record<string, unknown>).output_token_accounting === "reported" &&
      Number.isFinite((usage as Record<string, unknown>).input_tokens) &&
      Number.isFinite((usage as Record<string, unknown>).output_tokens) &&
      (usage as Record<string, number>).input_tokens >= 0 &&
      (usage as Record<string, number>).output_tokens >= 0 &&
      run.metadata.provider_invocation !== false;
  }).sort((left, right) => Date.parse(right.finished_at!) - Date.parse(left.finished_at!)).filter((run) => {
    const usage = run.metadata.usage_summary as Record<string, unknown>;
    if (usage.source !== "session_checkpoint_aggregate" || !run.session_id) return true;
    const key = `${run.workspace_id}\u0000${run.session_id}`;
    if (checkpointSessions.has(key)) return false;
    checkpointSessions.add(key);
    return true;
  }).slice(0, 64).map((run) => {
    const usage = run.metadata.usage_summary as Record<string, number>;
    const calibration = run.metadata.cost_calibration;
    const profile = calibration && typeof calibration === "object" && !Array.isArray(calibration) ? calibration as Record<string, unknown> : {};
    const sample: HistoricalExecutionUsageSample = {
      outcome: run.status === "completed" ? "completed" : run.status === "cancelled" ? "cancelled" : "failed",
      provider_id: run.binding_snapshot.provider_id,
      provider_connection_id: run.binding_snapshot.provider_connection_id,
      connection_revision: run.binding_snapshot.connection_revision,
      model_deployment_id: run.binding_snapshot.model_deployment_id,
      model: run.binding_snapshot.model,
      phase: run.metadata.orchestration_phase === "coordinate" ? "coordinate"
        : run.metadata.execution_purpose === "synthesis" || run.metadata.orchestration_phase === "reduce" ? "reduce"
          : run.kind === "conversation" && !run.workflow_run_id && !run.parent_agent_run_id && !run.metadata.agent_dag_id ? "direct" : "work",
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      includes_retries: (run.metadata.usage_summary as Record<string, unknown>).source === "session_checkpoint_aggregate",
      ...(typeof profile.task_type === "string" && profile.task_type.trim() ? { task_type: profile.task_type.trim() } : {}),
      ...(typeof profile.input_tokens === "number" && Number.isFinite(profile.input_tokens) && profile.input_tokens >= 0
        ? { task_input_tokens: profile.input_tokens } : {}),
    };
    if (Number.isFinite(usage.total_tokens)) {
      if (sample.phase === "coordinate") sample.coordination_tokens = usage.total_tokens;
      if (sample.phase === "reduce") sample.aggregation_tokens = usage.total_tokens;
    }
    return sample;
  });
}

export function approximateTokenCount(value: unknown): number {
  if (value == null) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Math.max(0, Math.ceil(text.length / TOKEN_BYTES));
}

function costFor(binding: AgentBindingSnapshot | null, inputTokens: number, outputTokens: number, catalog?: PricingCatalog): number | null {
  if (!binding) return null;
  const usage = {
    availability: "partial" as const,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    total_tokens: inputTokens + outputTokens,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const money = estimateUsageCost(usage, binding.provider_id, binding.model, catalog);
  return money?.currency.toUpperCase() === "USD" ? Math.max(0, Number(money.amount_decimal)) : null;
}

function costStatus(totalTokens: number, estimatedCostUsd: number | null): ExecutionCostStatus {
  if (totalTokens <= 0) return "unavailable";
  return estimatedCostUsd === null ? "partial" : "complete";
}

function bucket(binding: AgentBindingSnapshot | null, inputTokens: number, outputTokens: number, catalog?: PricingCatalog): ExecutionCostBucket {
  const input = nonNegative(inputTokens);
  const output = nonNegative(outputTokens);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    estimated_cost_usd: costFor(binding, input, output, catalog),
  };
}

function sumBuckets(buckets: ExecutionCostBucket[]): ExecutionCostBucket {
  const costValues = buckets.map((item) => item.estimated_cost_usd);
  const estimatedCost = buckets.some((item) => item.total_tokens > 0 && item.estimated_cost_usd === null)
    ? null
    : Number(costValues.reduce<number>((total, value) => total + (value ?? 0), 0).toFixed(8));
  return {
    input_tokens: buckets.reduce((total, item) => total + item.input_tokens, 0),
    output_tokens: buckets.reduce((total, item) => total + item.output_tokens, 0),
    total_tokens: buckets.reduce((total, item) => total + item.total_tokens, 0),
    estimated_cost_usd: estimatedCost,
  };
}

function finish(input: Omit<ExecutionCostEstimate, "total_tokens" | "estimated_cost_usd" | "cost_status"> & {
  binding: AgentBindingSnapshot | null;
  catalog?: PricingCatalog;
}): ExecutionCostEstimate {
  const total = sumBuckets([
    input.breakdown.node_execution, input.breakdown.context_handoff, input.breakdown.coordination,
    input.breakdown.aggregation, input.breakdown.retry, input.breakdown.tool_calls,
  ]);
  const totalTokens = total.total_tokens;
  const cost = total.estimated_cost_usd;
  const intervalFactor = input.confidence === "medium" ? 0.2 : 0.4;
  return {
    shape: input.shape,
    agent_runs: input.agent_runs,
    tool_rounds: input.tool_rounds,
    input_tokens: total.input_tokens,
    output_tokens: total.output_tokens,
    total_tokens: totalTokens,
    estimated_cost_usd: cost,
    cost_status: costStatus(totalTokens, cost),
    parallelism_benefit_score: input.parallelism_benefit_score,
    rationale: input.rationale,
    breakdown: input.breakdown,
    confidence: input.confidence,
    confidence_interval: {
      method: "heuristic_scenario_range",
      lower_tokens: Math.floor(totalTokens * (1 - intervalFactor)),
      upper_tokens: Math.ceil(totalTokens * (1 + intervalFactor)),
      lower_cost_usd: cost === null ? null : Number((cost * (1 - intervalFactor)).toFixed(8)),
      upper_cost_usd: cost === null ? null : Number((cost * (1 + intervalFactor)).toFixed(8)),
    },
    estimation_sources: input.estimation_sources,
    calibration: input.calibration || { sample_count: 0, method: "contract_heuristic", stratification: "task_type_input_size", fallback_reason: CALIBRATION_FALLBACK_REASON, includes_cache_savings: false },
  };
}

export function estimateAgentTaskTokenBudget(task: Pick<AgentTaskRecord, "title" | "objective" | "context" | "budget">): number {
  const inputTokens = approximateTokenCount({ title: task.title, objective: task.objective, context: task.context });
  const outputTokens = task.budget.max_output_tokens || DEFAULT_OUTPUT_TOKENS;
  return inputTokens + outputTokens;
}

export function estimateAgentTaskCost(
  task: Pick<AgentTaskRecord, "title" | "objective" | "context" | "budget" | "binding_snapshot">,
  catalog?: PricingCatalog,
): AgentTaskCostEstimate {
  const inputTokens = approximateTokenCount({ title: task.title, objective: task.objective, context: task.context });
  const outputTokens = task.budget.max_output_tokens || DEFAULT_OUTPUT_TOKENS;
  const cost = costFor(task.binding_snapshot, inputTokens, outputTokens, catalog);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    tool_rounds: task.budget.max_tool_rounds,
    estimated_cost_usd: cost,
    cost_status: costStatus(inputTokens + outputTokens, cost),
  };
}

export function estimateDagCost(
  dag: Pick<AgentDagRecord, "objective" | "nodes" | "orchestrator_binding">,
  catalog?: PricingCatalog,
  options: { historical_usage_samples?: HistoricalExecutionUsageSample[] } = {},
): ExecutionCostEstimate {
  const samples = options.historical_usage_samples || [];
  const sampleValue = (key: keyof HistoricalExecutionUsageSample, fallback: number, binding: AgentBindingSnapshot | null, phase: HistoricalExecutionUsageSample["phase"], taskType: string, taskInputTokens: number): number =>
    median(routePhaseSamples(samples, binding, phase, taskType, taskInputTokens)
      .map((sample) => sample[key]).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0), fallback);
  const nodeBuckets: ExecutionCostBucket[] = [];
  const aggregationBuckets: ExecutionCostBucket[] = [];
  const contextBuckets: ExecutionCostBucket[] = [];
  const retryBuckets: ExecutionCostBucket[] = [];
  const toolBuckets: ExecutionCostBucket[] = [];
  let toolRounds = 0;
  let agentRuns = 0;
  let cacheableInput = 0;
  const rationale: string[] = [];
  const estimationSources = ["task contracts and DAG topology", "node retry and tool budgets"];
  const executableNodes = executableCostNodes(dag.nodes);
  const aggregateNodes = executableNodes.filter((node) => node.metadata.final_aggregate === true);
  for (const node of executableNodes) {
    const profile = executionCostCalibrationProfile({ node });
    const nodeInput = profile.input_tokens;
    const outputBudget = taskOutputTokenBudget(node) || DEFAULT_OUTPUT_TOKENS;
    const phase = nodeExecutionPhase(node);
    const taskType = profile.task_type;
    const receipts = routePhaseSamples(samples, node.binding_snapshot, phase, taskType, nodeInput);
    const historical = receipts.length > 0;
    const nodeOutput = median(receipts.map((sample) => sample.output_tokens!), outputBudget);
    const execution = bucket(node.binding_snapshot, median(receipts.map((sample) => sample.input_tokens!), nodeInput), nodeOutput, catalog);
    if (phase === "reduce") aggregationBuckets.push(execution);
    else nodeBuckets.push(execution);
    const dependencyCount = node.depends_on.length;
    const dependencyInput = dependencyCount * sampleValue("context_handoff_tokens", DEFAULT_DEPENDENCY_SUMMARY_TOKENS, node.binding_snapshot, phase, taskType, nodeInput);
    const artifactInput = dependencyCount * DEFAULT_ARTIFACT_REFERENCE_TOKENS;
    contextBuckets.push(bucket(node.binding_snapshot, historical ? 0 : dependencyInput + artifactInput, 0, catalog));
    cacheableInput += Math.floor(nodeInput * 0.5);
    const retriesIncluded = historical && receipts.every((sample) => sample.includes_retries === true);
    const retryAttempts = retriesIncluded ? 0 : Math.max(0, Number(node.retry_policy.max_attempts || 1) - 1);
    if (retryAttempts) {
      retryBuckets.push(bucket(node.binding_snapshot, (execution.input_tokens + (historical ? 0 : dependencyInput)) * retryAttempts, nodeOutput * retryAttempts, catalog));
    }
    const estimatedToolTokens = taskToolRoundBudget(node) * DEFAULT_TOOL_CALL_PROTOCOL_TOKENS;
    if (estimatedToolTokens && !historical) toolBuckets.push(bucket(node.binding_snapshot, estimatedToolTokens, 0, catalog));
    toolRounds += taskToolRoundBudget(node);
    agentRuns += 1;
  }
  const finalAggregateCount = aggregateNodes.length;
  const implicitAggregation = finalAggregateCount === 0 && executableNodes.length > 0;
  const aggregationProfile = executionCostCalibrationProfile({ phase: "reduce", dag });
  const aggregationInput = aggregationProfile.input_tokens;
  if (implicitAggregation) {
    aggregationBuckets.push(bucket(dag.orchestrator_binding,
      sampleValue("input_tokens", aggregationInput, dag.orchestrator_binding, "reduce", aggregationProfile.task_type, aggregationInput),
      sampleValue("output_tokens", DEFAULT_OUTPUT_TOKENS, dag.orchestrator_binding, "reduce", aggregationProfile.task_type, aggregationInput), catalog));
    agentRuns += 1;
  }
  const aggregation = sumBuckets(aggregationBuckets);
  const coordinationCalls = dag.nodes.some((node) => node.metadata.coordination_required === true)
    ? Math.max(1, dag.nodes.filter((node) => node.metadata.coordination_required === true).length)
    : 0;
  const coordinationProfile = executionCostCalibrationProfile({ phase: "coordinate" });
  const coordination = bucket(dag.orchestrator_binding,
    coordinationCalls * sampleValue("input_tokens", coordinationProfile.input_tokens, dag.orchestrator_binding, "coordinate", coordinationProfile.task_type, coordinationProfile.input_tokens),
    coordinationCalls * sampleValue("output_tokens", 512, dag.orchestrator_binding, "coordinate", coordinationProfile.task_type, coordinationProfile.input_tokens), catalog);
  if (finalAggregateCount > 1) {
    rationale.push("Multiple final aggregate nodes increase coordination cost.");
  }
  const parallelBranches = dag.nodes.filter((node) => node.depends_on.length === 0 && node.kind === "agent_task").length;
  const parallelismBenefitScore = parallelBranches > 1 ? Math.min(100, parallelBranches * 25) : 0;
  if (parallelismBenefitScore === 0) rationale.push("No independent fan-out was detected; direct execution is usually cheaper.");
  if (coordinationCalls === 0) rationale.push("Ordinary dependency and status transitions are scheduler work; no Main Agent coordination call is budgeted.");
  if (implicitAggregation) rationale.push("No final aggregate node is declared; reserve one Main Agent delivery turn on its frozen route.");
  if (finalAggregateCount > 1) rationale.push("Prefer one final aggregation call; each additional reducer is charged explicitly.");
  const buckets = {
    node_execution: sumBuckets(nodeBuckets),
    context_handoff: sumBuckets(contextBuckets),
    coordination,
    aggregation,
    retry: sumBuckets(retryBuckets),
    tool_calls: sumBuckets(toolBuckets),
  };
  const breakdown = { ...buckets, cacheable_input: cacheableInput };
  const total = sumBuckets(Object.values(buckets));
  const hasPricingGap = Object.values(buckets).some((item) => item.estimated_cost_usd === null);
  const calibrationGroups = executableNodes.map((node) => {
    const profile = executionCostCalibrationProfile({ node });
    return routePhaseSamples(samples, node.binding_snapshot, nodeExecutionPhase(node), profile.task_type, profile.input_tokens);
  });
  if (implicitAggregation) calibrationGroups.push(routePhaseSamples(samples, dag.orchestrator_binding, "reduce", aggregationProfile.task_type, aggregationInput));
  if (coordinationCalls) calibrationGroups.push(routePhaseSamples(samples, dag.orchestrator_binding, "coordinate", coordinationProfile.task_type, coordinationProfile.input_tokens));
  const unsuccessful = new Set<HistoricalExecutionUsageSample>();
  const collectUnsuccessful = (binding: AgentBindingSnapshot | null, phase: HistoricalExecutionUsageSample["phase"], profile: ExecutionCostCalibrationProfile): void => {
    for (const sample of matchingUsageSamples(samples, binding, phase, profile.task_type, profile.input_tokens)) {
      if (sample.outcome === "failed" || sample.outcome === "cancelled") unsuccessful.add(sample);
    }
  };
  for (const node of executableNodes) collectUnsuccessful(node.binding_snapshot, nodeExecutionPhase(node), executionCostCalibrationProfile({ node }));
  if (implicitAggregation) collectUnsuccessful(dag.orchestrator_binding, "reduce", aggregationProfile);
  if (coordinationCalls) collectUnsuccessful(dag.orchestrator_binding, "coordinate", coordinationProfile);
  const matchedSamples = new Set(calibrationGroups.flat());
  const hasHistory = matchedSamples.size > 0;
  const enoughHistory = calibrationGroups.length > 0 && calibrationGroups.every((group) => group.length >= 3);
  const fallbackReason = !calibrationGroups.length || calibrationGroups.some((group) => !group.length) ? CALIBRATION_FALLBACK_REASON : null;
  const confidence: ExecutionCostConfidence = enoughHistory ? "medium" : "low";
  const intervalFactor = enoughHistory ? 0.2 : 0.4;
  const lowerTokens = Math.max(0, Math.floor(total.total_tokens * (1 - intervalFactor)));
  const upperTokens = Math.ceil(total.total_tokens * (1 + intervalFactor));
  const lowerCost = total.estimated_cost_usd === null ? null : Number(Math.max(0, total.estimated_cost_usd * (1 - intervalFactor)).toFixed(8));
  const upperCost = total.estimated_cost_usd === null ? null : Number((total.estimated_cost_usd * (1 + intervalFactor)).toFixed(8));
  if (hasHistory) estimationSources.push("historical usage samples");
  if (unsuccessful.size) estimationSources.push("Reported failed and cancelled attempts are disclosed separately, not fitted as successful task costs or added again to the retry reserve.");
  if (fallbackReason) estimationSources.push(fallbackReason);
  if (hasPricingGap) estimationSources.push("pricing catalog is incomplete for at least one frozen route");
  return {
    shape: "durable_dag",
    agent_runs: agentRuns,
    tool_rounds: toolRounds,
    input_tokens: total.input_tokens,
    output_tokens: total.output_tokens,
    total_tokens: total.total_tokens,
    estimated_cost_usd: total.estimated_cost_usd,
    cost_status: costStatus(total.total_tokens, total.estimated_cost_usd),
    parallelism_benefit_score: parallelismBenefitScore,
    rationale,
    breakdown,
    confidence,
    confidence_interval: { method: "heuristic_scenario_range", lower_tokens: lowerTokens, upper_tokens: upperTokens, lower_cost_usd: lowerCost, upper_cost_usd: upperCost },
    estimation_sources: estimationSources,
    calibration: { sample_count: matchedSamples.size, method: hasHistory ? "route_phase_median" : "contract_heuristic",
      stratification: "task_type_input_size", fallback_reason: fallbackReason, includes_cache_savings: false,
      ...unsuccessfulSampleCalibration(unsuccessful),
    },
  };
}

export function compareExecutionCosts(input: {
  objective: string;
  binding: AgentBindingSnapshot;
  dag?: Pick<AgentDagRecord, "objective" | "nodes" | "orchestrator_binding">;
  catalog?: PricingCatalog;
  historical_usage_samples?: HistoricalExecutionUsageSample[];
  task_type?: string;
}): ExecutionCostComparison {
  const directProfile = executionCostCalibrationProfile({ phase: "direct", objective: input.objective, task_type: input.task_type });
  const objectiveTokens = directProfile.input_tokens;
  const directSamples = routePhaseSamples(input.historical_usage_samples || [], input.binding, "direct", directProfile.task_type, objectiveTokens);
  const directUnsuccessful = unsuccessfulSampleCalibration(matchingUsageSamples(input.historical_usage_samples || [], input.binding, "direct", directProfile.task_type, objectiveTokens));
  const directHasHistory = directSamples.length > 0;
  const directBucket = bucket(input.binding,
    median(directSamples.flatMap((sample) => sample.input_tokens === undefined ? [] : [sample.input_tokens]), objectiveTokens),
    median(directSamples.flatMap((sample) => sample.output_tokens === undefined ? [] : [sample.output_tokens]), DEFAULT_OUTPUT_TOKENS), input.catalog);
  const directTool = bucket(input.binding, directHasHistory ? 0 : 8 * DEFAULT_TOOL_CALL_PROTOCOL_TOKENS, 0, input.catalog);
  const direct = finish({ shape: "direct", agent_runs: 1, tool_rounds: 8, input_tokens: directBucket.input_tokens, output_tokens: directBucket.output_tokens, parallelism_benefit_score: 0, rationale: [], binding: input.binding, catalog: input.catalog,
    breakdown: { node_execution: directBucket, context_handoff: bucket(null, 0, 0), coordination: bucket(null, 0, 0), aggregation: bucket(null, 0, 0), retry: bucket(null, 0, 0), tool_calls: directTool, cacheable_input: Math.floor(objectiveTokens * 0.5) }, confidence: directSamples.length >= 3 ? "medium" : "low", confidence_interval: { lower_tokens: 0, upper_tokens: 0, lower_cost_usd: null, upper_cost_usd: null }, estimation_sources: directHasHistory ? ["reported direct execution receipts"] : ["objective and direct tool budget"],
    calibration: { sample_count: directSamples.length, method: directHasHistory ? "route_phase_median" : "contract_heuristic",
      stratification: "task_type_input_size", fallback_reason: directHasHistory ? null : CALIBRATION_FALLBACK_REASON, includes_cache_savings: false, ...directUnsuccessful } });
  const delegatedNode = bucket(input.binding, objectiveTokens, DEFAULT_OUTPUT_TOKENS, input.catalog);
  const delegatedHandoff = bucket(input.binding, 512, 0, input.catalog);
  const delegatedCoordination = bucket(input.binding, 512, 512, input.catalog);
  const delegatedAggregation = bucket(input.binding, 512, DEFAULT_OUTPUT_TOKENS, input.catalog);
  const delegatedTool = bucket(input.binding, 10 * DEFAULT_TOOL_CALL_PROTOCOL_TOKENS, 0, input.catalog);
  const delegatedBuckets = [delegatedNode, delegatedHandoff, delegatedCoordination, delegatedAggregation, delegatedTool];
  const delegatedTotal = sumBuckets(delegatedBuckets);
  const delegated = finish({ shape: "delegated", agent_runs: 2, tool_rounds: 10, input_tokens: delegatedTotal.input_tokens, output_tokens: delegatedTotal.output_tokens, parallelism_benefit_score: 0, rationale: ["One focused child delegation adds a handoff and a final parent response."], binding: input.binding, catalog: input.catalog,
    breakdown: { node_execution: delegatedNode, context_handoff: delegatedHandoff, coordination: delegatedCoordination, aggregation: delegatedAggregation, retry: bucket(null, 0, 0), tool_calls: delegatedTool, cacheable_input: Math.floor(objectiveTokens * 0.5) }, confidence: "low", confidence_interval: { lower_tokens: Math.floor(delegatedTotal.total_tokens * 0.6), upper_tokens: Math.ceil(delegatedTotal.total_tokens * 1.4), lower_cost_usd: null, upper_cost_usd: null }, estimation_sources: ["objective, delegation handoff, coordination and aggregation budgets"] });
  const durableDag = input.dag ? estimateDagCost(input.dag, input.catalog, { historical_usage_samples: input.historical_usage_samples }) : finish({ shape: "durable_dag", agent_runs: 3, tool_rounds: 18, input_tokens: objectiveTokens + 1_024, output_tokens: DEFAULT_OUTPUT_TOKENS * 3, parallelism_benefit_score: 50, rationale: [], binding: input.binding, catalog: input.catalog,
    breakdown: { node_execution: bucket(input.binding, objectiveTokens, DEFAULT_OUTPUT_TOKENS, input.catalog), context_handoff: bucket(input.binding, 1_024, 0, input.catalog), coordination: bucket(input.binding, 512, 512, input.catalog), aggregation: bucket(input.binding, 512, DEFAULT_OUTPUT_TOKENS, input.catalog), retry: bucket(null, 0, 0), tool_calls: bucket(input.binding, 18 * DEFAULT_TOOL_CALL_PROTOCOL_TOKENS, 0, input.catalog), cacheable_input: Math.floor(objectiveTokens * 0.5) }, confidence: "low", confidence_interval: { lower_tokens: 0, upper_tokens: 0, lower_cost_usd: null, upper_cost_usd: null }, estimation_sources: ["objective and default DAG topology"] });
  const lowBenefit = durableDag.parallelism_benefit_score < 25 && durableDag.total_tokens > direct.total_tokens;
  return {
    direct,
    delegated,
    durable_dag: durableDag,
    recommended_shape: lowBenefit ? "direct" : durableDag.parallelism_benefit_score >= 50 ? "durable_dag" : "delegated",
    downgrade_reason: lowBenefit ? "The DAG adds estimated token cost without material independent parallelism." : null,
  };
}
