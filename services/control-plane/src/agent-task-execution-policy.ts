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
    && node.kind === "agent_task" && (node.join_policy === "all" || node.join_policy === "quorum") && node.depends_on.length > 0;
}

export function isUpstreamResultConsumer(node: {
  kind?: string; role?: string | null; name?: string; objective?: string; join_policy?: string | null;
  depends_on?: string[]; metadata?: Record<string, unknown>;
}): boolean {
  if (!node.depends_on?.length) return false;
  const multiBranchJoin = node.join_policy === "all" || node.join_policy === "quorum";
  if (node.kind === "reviewer" || node.role === "reviewer" || node.metadata?.execution_purpose === "verification") return true;
  if (/(?:仅|只)(?:能)?\s*(?:基于|依据|根据|使用|读取).{0,16}(?:上游|前序)(?:.{0,8}(?:证据|结果|产物|资料))|\b(?:use only|rely only on|based solely on)\s+(?:the\s+)?(?:upstream|prior step)\b/iu.test(node.objective || "")) return true;
  if (multiBranchJoin && /复核|审阅|评审|审查|审计|审校|核查/u.test(node.name || "") &&
    /(?:基于|依据|根据|检查|核对).{0,12}(?:上游|前序)/u.test(node.objective || "")) return true;
  // Older model plans route a named review to a Worker binding instead of a
  // Reviewer binding. Interpret that step as a consumer of its saved inputs.
  if (multiBranchJoin && /^(?:独立\s*)?(?:复核|审阅|评审|审查|审计)|\b(?:review(?:er)?|audit)\b/iu.test(node.name || "")) return true;
  const policy = isPlainObject(node.metadata?.entry_policy) ? node.metadata.entry_policy : {};
  return (node.kind || "agent_task") === "agent_task" && multiBranchJoin
    && (node.metadata?.requires_upstream_evidence === true || policy.requires_upstream_evidence === true);
}
