import type { ConversationProviderEvidence } from "./conversation-provider.js";
import type { RuntimeWorkerJob, WorkerEvidence } from "./runtime-protocol.js";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";
import type { LongTaskRuntimeState, SessionRecord, TaskCheckpointRecord } from "./types.js";
import { activeLongTaskElapsedMs } from "./long-task-budget-clock.js";
import { getRuntimeJobRecord, saveRuntimeJobRecord } from "./runtime/runtime-job-store.js";
import { updateTaskCheckpointLongTaskRuntime } from "./task-checkpoint-store.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function known(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const usageFields = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "total_tokens"] as const;

export function projectWorkerUsage(evidence: WorkerEvidence[]): {
  usage: ConversationProviderEvidence["usage"];
  totalTokens: number | null;
  reportedOutputTokens: number;
  costs: Record<string, string>;
  costStatus: LongTaskRuntimeState["cost_status"];
} {
  const receipts = new Map<string, Partial<UsageSummary>>();
  let cumulative: Partial<UsageSummary> = {};
  for (const item of evidence) {
    if (item.source?.synthetic !== false || !item.usage) continue;
    const payload = record(item.inline_payload);
    const scope = payload.usage_scope;
    const receiptId = typeof payload.usage_receipt_id === "string" ? payload.usage_receipt_id : item.source.native_event_id || item.evidence_id;
    const prior = scope === "message" ? receipts.get(receiptId) || {} : cumulative;
    const next = { ...prior };
    for (const field of usageFields) {
      const cacheTokens = payload.input_tokens_include_cache === false ? (item.usage.cache_read_tokens || 0) + (item.usage.cache_write_tokens || 0) : 0;
      const raw = item.usage[field];
      const value = known(raw) && (field === "input_tokens" || field === "total_tokens") ? raw + cacheTokens : raw;
      if (known(value)) next[field] = scope === "message" ? value : Math.max(prior[field] ?? 0, value);
    }
    if (item.usage.provider_reported_cost) next.provider_reported_cost = item.usage.provider_reported_cost;
    if (scope === "message") receipts.set(receiptId, next);
    else cumulative = next;
  }
  const sum = (field: typeof usageFields[number]): number | null => {
    const values = [...receipts.values()].map((item) => item[field]);
    const messageTotal = values.length && values.every(known) ? values.reduce((total, value) => total + value, 0) : null;
    const cumulativeTotal = cumulative[field];
    return known(cumulativeTotal) ? Math.max(cumulativeTotal, messageTotal ?? 0) : messageTotal;
  };
  const costs: Record<string, string> = {};
  if (cumulative.provider_reported_cost) {
    costs[cumulative.provider_reported_cost.currency] = cumulative.provider_reported_cost.amount_decimal;
  } else {
    for (const receipt of receipts.values()) {
      const cost = receipt.provider_reported_cost;
      if (cost) costs[cost.currency] = addDecimal(costs[cost.currency] || "0", cost.amount_decimal);
    }
  }
  const input = sum("input_tokens");
  const reportedInput = input ?? [...receipts.values()].reduce((total, receipt) => total + (receipt.input_tokens || 0), 0);
  const output = sum("output_tokens");
  const reportedOutput = output ?? [...receipts.values()].reduce((total, receipt) => total + (receipt.output_tokens || 0), 0);
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      output_token_accounting: output === null ? "unavailable" : "reported",
      ...(input !== null || reportedInput > 0 ? { input_tokens_reported: reportedInput } : {}),
      input_token_accounting: input === null ? "unavailable" : "reported",
      cache_read_tokens: sum("cache_read_tokens"),
      cache_write_tokens: sum("cache_write_tokens"),
      reasoning_tokens: sum("reasoning_tokens"),
    },
    totalTokens: sum("total_tokens"),
    reportedOutputTokens: reportedOutput,
    costs,
    costStatus: !Object.keys(costs).length ? "unavailable"
      : cumulative.provider_reported_cost || [...receipts.values()].every((receipt) => receipt.provider_reported_cost) ? "complete" : "partial",
  };
}

function addDecimal(left: string, right: string): string {
  const digits = Math.max(left.split(".")[1]?.length || 0, right.split(".")[1]?.length || 0);
  const scaled = (value: string) => {
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(digits, "0"));
  };
  const total = (scaled(left) + scaled(right)).toString().padStart(digits + 1, "0");
  return digits ? `${total.slice(0, -digits)}.${total.slice(-digits)}` : total;
}

function configuredInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  return known(value) && Number.isInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

function exhaustedRuntime(runtime: LongTaskRuntimeState, settled: boolean): LongTaskRuntimeState {
  const reason = runtime.elapsed_ms >= runtime.max_wall_time_ms ? "wall_time"
    : runtime.cumulative_total_tokens >= runtime.max_total_tokens ? "total_tokens"
      : runtime.turn_attempts > runtime.max_turn_attempts || settled && runtime.turn_attempts >= runtime.max_turn_attempts ? "turn_attempts" : null;
  return { ...runtime, exhausted: reason !== null, exhausted_reason: reason };
}

export function initializeWorkerBudget(checkpoint: TaskCheckpointRecord, session: SessionRecord): TaskCheckpointRecord {
  const budget = record(session.metadata?.long_task_budget);
  const prior = checkpoint.long_task_runtime;
  return updateTaskCheckpointLongTaskRuntime(checkpoint, exhaustedRuntime({
    ...prior,
    elapsed_ms: activeLongTaskElapsedMs(checkpoint),
    turn_attempts: Math.max(prior.turn_attempts, checkpoint.resume_attempts + 1),
    max_wall_time_ms: configuredInteger(budget.max_wall_time_ms, prior.max_wall_time_ms, 60_000, 86_400_000),
    max_turn_attempts: configuredInteger(budget.max_turn_attempts, prior.max_turn_attempts, 1, 64),
    max_total_tokens: configuredInteger(budget.max_total_tokens, prior.max_total_tokens, 16_384, 32_000_000),
  }, checkpoint.status !== "in_progress"));
}

export function workerUsageEvidence(job: RuntimeWorkerJob, evidence: WorkerEvidence[]): ConversationProviderEvidence["usage"] {
  const projection = projectWorkerUsage(evidence);
  const projected = projection.usage;
  const estimate = (value: string) => Math.max(1, Math.ceil(Buffer.byteLength(value, "utf8") / 4));
  const payload = job.envelope.input_payload;
  const inputEstimate = Math.max(projected.input_tokens_reported || 0, estimate(String(payload.conversation_content || job.envelope.intent || "")));
  const outputEstimate = Math.max(projection.reportedOutputTokens, estimate(evidence.filter((item) => item.kind === "model_text" || item.kind === "thinking")
    .map((item) => String(record(item.inline_payload).text || item.summary)).join("")));
  return {
    ...projected,
    input_tokens: projected.input_tokens ?? inputEstimate,
    output_tokens: projected.output_tokens ?? outputEstimate,
    output_token_accounting: projected.output_tokens === null ? projection.reportedOutputTokens > 0 ? "mixed" : "estimated" : "reported",
    ...(projected.input_tokens === null ? { input_tokens_estimated: inputEstimate - (projected.input_tokens_reported || 0), input_token_accounting: projected.input_tokens_reported ? "mixed" as const : "estimated" as const } : {}),
  };
}

export function accountWorkerCheckpoint(
  checkpoint: TaskCheckpointRecord,
  job: RuntimeWorkerJob,
  evidence: WorkerEvidence[],
  toolRounds: number,
  settled = false,
): TaskCheckpointRecord {
  const prior = checkpoint.long_task_runtime;
  let baseline = record(job.envelope.input_payload.runtime_worker_accounting_baseline) as Partial<LongTaskRuntimeState>;
  if (!Object.keys(baseline).length) {
    const receipt = getRuntimeJobRecord(job.run_id, job.job_id);
    baseline = structuredClone(prior);
    job.envelope.input_payload.runtime_worker_accounting_baseline = baseline;
    job.envelope.input_payload.runtime_worker_clock_started_at = receipt?.accepted_at || new Date().toISOString();
    if (receipt) saveRuntimeJobRecord({ ...receipt, job });
  }
  const base = baseline;
  const usage = workerUsageEvidence(job, evidence);
  const projected = projectWorkerUsage(evidence);
  const inputTokens = usage.input_tokens!;
  const outputTokens = usage.output_tokens!;
  const outputTokenAccounting = usage.output_token_accounting || "unavailable";
  const previousOutputAccounting = base.output_token_accounting || "unavailable";
  const reported = (base.cumulative_reported_input_tokens || 0) + (usage.input_tokens_reported || 0);
  const estimated = (base.cumulative_estimated_input_tokens || 0) + (usage.input_tokens_estimated || 0);
  const receipt = getRuntimeJobRecord(job.run_id, job.job_id);
  const startedAt = job.envelope.input_payload.runtime_worker_clock_started_at;
  const activeDuration = typeof startedAt === "string"
    ? Math.max(0, Date.parse(receipt?.finished_at || new Date().toISOString()) - Date.parse(startedAt)) : 0;
  const costs = { ...(base.cumulative_costs || {}) };
  const previousCostComplete = base.cost_status === "complete" || !base.last_accounted_provider_message_id && !(base.cumulative_total_tokens || 0);
  const addUsage = (previous: number | null | undefined, current: number | null | undefined) =>
    known(current) && (known(previous) || !base.last_accounted_provider_message_id) ? (previous ?? 0) + current : null;
  for (const [currency, amount] of Object.entries(projected.costs)) costs[currency] = addDecimal(costs[currency] || "0", amount);
  const runtime = exhaustedRuntime({
    ...prior,
    updated_at: new Date().toISOString(),
    elapsed_ms: Math.max(activeLongTaskElapsedMs(checkpoint), (base.elapsed_ms || 0) + activeDuration),
    cumulative_input_tokens: (base.cumulative_input_tokens || 0) + inputTokens,
    cumulative_reported_input_tokens: reported,
    cumulative_estimated_input_tokens: estimated,
    input_token_accounting: estimated > 0 ? reported > 0 ? "mixed" : "estimated" : usage.input_token_accounting === "mixed" ? "mixed" : "reported",
    cumulative_output_tokens: (base.cumulative_output_tokens || 0) + outputTokens,
    output_token_accounting: !base.cumulative_output_tokens && !base.last_accounted_provider_message_id ? outputTokenAccounting
      : previousOutputAccounting === outputTokenAccounting ? outputTokenAccounting : "mixed",
    cumulative_cache_read_tokens: addUsage(base.cumulative_cache_read_tokens, projected.usage.cache_read_tokens),
    cumulative_cache_write_tokens: addUsage(base.cumulative_cache_write_tokens, projected.usage.cache_write_tokens),
    cumulative_reasoning_tokens: addUsage(base.cumulative_reasoning_tokens, projected.usage.reasoning_tokens),
    cumulative_total_tokens: (base.cumulative_total_tokens || 0) + Math.max(inputTokens + outputTokens, projected.totalTokens || 0),
    cumulative_tool_rounds: (base.cumulative_tool_rounds || 0) + toolRounds,
    last_accounted_provider_message_id: `runtime-worker:${job.run_id}:${job.job_id}`,
    cumulative_costs: costs,
    cost_status: projected.costStatus === "complete" && previousCostComplete ? "complete" : Object.keys(costs).length ? "partial" : "unavailable",
  }, settled);
  return updateTaskCheckpointLongTaskRuntime(checkpoint, runtime);
}

export function assertWorkerBudget(checkpoint: TaskCheckpointRecord): void {
  if (checkpoint.long_task_runtime.exhausted) throw Object.assign(new Error("The Runtime Worker long-task execution budget is exhausted."), {
    code: "long_task_budget_exhausted",
    exhausted_reason: checkpoint.long_task_runtime.exhausted_reason,
  });
}
