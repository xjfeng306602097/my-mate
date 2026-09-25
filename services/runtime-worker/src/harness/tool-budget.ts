import type { RuntimeWorkerJob } from "../types.js";

export interface ToolRoundBudget {
  limit: number | null;
  accumulated: number;
  consumed: number;
  remaining: number | null;
}

/**
 * The Control Plane counts tool rounds across retries. Native harnesses must
 * receive the remaining budget, rather than rejecting every finite budget.
 */
export function readToolRoundBudget(job: RuntimeWorkerJob): ToolRoundBudget {
  const input = (job.envelope as { input_payload?: unknown }).input_payload;
  const payload = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const rawLimit = typeof payload.max_tool_rounds === "number" && Number.isFinite(payload.max_tool_rounds)
    ? Math.floor(payload.max_tool_rounds)
    : null;
  const limit = rawLimit === null ? null : Math.max(0, rawLimit);
  const accumulated = typeof payload.accumulated_tool_rounds === "number" && Number.isFinite(payload.accumulated_tool_rounds)
    ? Math.max(0, Math.floor(payload.accumulated_tool_rounds))
    : 0;
  const remaining = limit === null ? null : Math.max(0, limit - accumulated);
  return { limit, accumulated, consumed: 0, remaining };
}

export function assertBudgetAvailable(budget: ToolRoundBudget): void {
  if (budget.remaining !== null && budget.remaining <= 0) {
    throw Object.assign(new Error("Runtime Worker tool-round budget is exhausted before native harness execution."), {
      code: "runtime_worker_tool_budget_exhausted",
    });
  }
}

/** Returns false only when recording this tool call would exceed the budget. */
export function consumeToolRound(budget: ToolRoundBudget): boolean {
  budget.consumed += 1;
  if (budget.remaining === null) return true;
  budget.remaining -= 1;
  return budget.remaining >= 0;
}
