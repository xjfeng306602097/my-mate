/**
 * Wall-clock runtime budget for one Agent task dispatch.
 *
 * Reserve max(300s, 25%) for delivery, capped at half the available lifetime.
 * Short tasks and tighter DAG deadlines must still have time to use tools. After the soft
 * deadline the Provider loop retains only authorized delivery/read tools and asks for a delivery from the
 * collected evidence; at the hard deadline the Control Plane pauses the node
 * behind a `runtime_budget` Human Gate instead of failing it.
 */
export interface AgentRuntimeBudget {
  startedAtMs: number;
  softDeadlineAtMs: number;
  hardDeadlineAtMs: number;
  budgetSeconds: number;
}

export const RUNTIME_BUDGET_MIN_FINALIZATION_SECONDS = 300;
export const RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS = 600;

// This is a filter over the caller's existing authority, never a tool grant.
const FINALIZATION_TOOLS = new Set(["pdf_create", "document_create", "spreadsheet_create", "presentation_create", "text_file_create",
  "tool_result_read", "agent_dependency_result_read", "agent_task_context_read"]);

export function runtimeFinalizationToolAllowed(name: string): boolean { return FINALIZATION_TOOLS.has(name); }

export function runtimeBudgetFinalizationReserveSeconds(budgetSeconds: number): number {
  return Math.min(budgetSeconds / 2, Math.max(RUNTIME_BUDGET_MIN_FINALIZATION_SECONDS, Math.ceil(budgetSeconds * 0.25)));
}

/**
 * `budgetSeconds` is the total task budget; `usedSeconds` was consumed by earlier
 * dispatches of the same task. `hardDeadlineAtMs` is clamped by the caller when
 * a tighter DAG deadline applies.
 */
export function createAgentRuntimeBudget(input: {
  nowMs?: number;
  budgetSeconds: number;
  usedSeconds?: number;
  hardDeadlineAtMs?: number;
}): AgentRuntimeBudget {
  const now = input.nowMs ?? Date.now();
  const used = Math.max(0, input.usedSeconds || 0);
  const budgetSeconds = Math.max(1, input.budgetSeconds);
  const startedAtMs = now - used * 1_000;
  const hardDeadlineAtMs = Math.min(
    input.hardDeadlineAtMs ?? Number.POSITIVE_INFINITY,
    startedAtMs + budgetSeconds * 1_000,
  );
  const reserveMs = runtimeBudgetFinalizationReserveSeconds(Math.max(0, (hardDeadlineAtMs - startedAtMs) / 1_000)) * 1_000;
  const softDeadlineAtMs = Math.max(startedAtMs, hardDeadlineAtMs - reserveMs);
  return { startedAtMs, softDeadlineAtMs, hardDeadlineAtMs, budgetSeconds };
}

export function formatRuntimeClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function runtimeBudgetCountdownPrompt(budget: AgentRuntimeBudget, nowMs = Date.now()): string {
  const total = Math.max(0, (budget.hardDeadlineAtMs - budget.startedAtMs) / 1_000);
  const used = Math.min(total, Math.max(0, (nowMs - budget.startedAtMs) / 1_000));
  const soft = Math.max(0, (budget.softDeadlineAtMs - budget.startedAtMs) / 1_000);
  return `Runtime budget: ${formatRuntimeClock(used)} used of ${formatRuntimeClock(total)}; ${formatRuntimeClock(total - used)} remaining. Soft deadline at ${formatRuntimeClock(soft)} - after that only authorized delivery and result-read tools remain; deliver from collected evidence.`;
}

export function runtimeBudgetFinalizationPrompt(): string {
  return "The runtime budget soft deadline was reached. Research and development tools are closed. Use only the remaining authorized delivery and result-read tools to create the requested files from evidence already collected. Do not research again or add new requirements. State verified findings and evidence gaps; do not claim completion without verified results and required artifacts. Existing authorization and total tool/time/token budgets still apply. A checkpoint preserves unfinished work; the user can extend the budget to continue.";
}

export function runtimeSoftDeadlineReached(budget: AgentRuntimeBudget | undefined, nowMs = Date.now()): boolean {
  return Boolean(budget) && nowMs >= budget!.softDeadlineAtMs;
}
