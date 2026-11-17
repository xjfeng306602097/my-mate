import type { AgentDagNode, AgentTaskRecord } from "./types.js";
import { isPlainObject } from "./utils.js";

export type AgentTaskExecutionPurpose = "work" | "synthesis" | "verification" | "integration";

const DEFAULT_TASK_TOOL_ROUNDS: Record<AgentTaskExecutionPurpose, number> = {
  work: 8,
  synthesis: 8,
  verification: 4,
  integration: 8,
};

export function requiresUpstreamEvidence(node: Pick<AgentDagNode, "metadata" | "kind" | "role">): boolean {
  const policy = isPlainObject(node.metadata.entry_policy) ? node.metadata.entry_policy : {};
  return node.kind === "reviewer" || node.role === "reviewer"
    || policy.requires_upstream_evidence === true || node.metadata.requires_upstream_evidence === true;
}

export function taskExecutionPurpose(node: Pick<AgentDagNode, "metadata" | "kind" | "role">): AgentTaskExecutionPurpose {
  if (node.kind === "reviewer" || node.role === "reviewer") return "verification";
  const configured = node.metadata.execution_purpose;
  if (configured === "work" || configured === "synthesis" || configured === "verification" || configured === "integration") return configured;
  return node.metadata.final_aggregate === true ? "synthesis" : "work";
}

export function taskOutputTokenBudget(node: Pick<AgentDagNode, "metadata" | "kind" | "role">): number | null {
  const configured = node.metadata.max_output_tokens;
  if (Number.isInteger(configured) && Number(configured) >= 1_024) return Math.min(16_384, Number(configured));
  return null;
}

export function taskToolRoundBudget(node: Pick<AgentDagNode, "metadata" | "kind" | "role">): number {
  if (node.kind === "reviewer" || node.role === "reviewer") return 3;
  return DEFAULT_TASK_TOOL_ROUNDS[taskExecutionPurpose(node)];
}

export function taskToolRoundAllocation(task: Pick<AgentTaskRecord, "budget">, consumedToolRounds = 0): number {
  const remaining = Math.max(0, task.budget.max_tool_rounds - consumedToolRounds);
  const slice = task.budget.tool_round_slice;
  return Number.isSafeInteger(slice) && Number(slice) > 0 ? Math.min(remaining, Number(slice)) : remaining;
}

export function isUpstreamSynthesis(node: AgentDagNode): boolean {
  return taskExecutionPurpose(node) === "synthesis" && requiresUpstreamEvidence(node)
    && node.kind === "agent_task" && node.join_policy === "all" && node.depends_on.length > 0;
}

export function isUpstreamResultConsumer(node: {
  kind?: string; join_policy?: string | null; depends_on: string[]; metadata?: Record<string, unknown>;
}): boolean {
  const policy = isPlainObject(node.metadata?.entry_policy) ? node.metadata.entry_policy : {};
  return (node.kind || "agent_task") === "agent_task" && node.join_policy === "all" && node.depends_on.length > 0
    && (node.metadata?.requires_upstream_evidence === true || policy.requires_upstream_evidence === true)
    && ["synthesis", "integration"].includes(String(node.metadata?.execution_purpose || (node.metadata?.final_aggregate === true ? "synthesis" : "work")));
}
