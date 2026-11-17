import type { AgentDagNode, AgentResultRecord } from "./types.js";

export type AgentPartialResultPolicy = "allow" | "forbid";

export function partialResultPolicy(node: AgentDagNode): AgentPartialResultPolicy {
  const configured = node.metadata?.partial_result_policy;
  if (configured === "allow" || configured === "forbid") return configured;
  return node.role === "reviewer" || node.kind === "reviewer"
    ? "forbid"
    : "allow";
}

export function isConsumableAgentResult(result: AgentResultRecord | null | undefined, consumer: AgentDagNode): boolean {
  if (!result) return false;
  if (result.status === "completed") return true;
  return result.status === "partial" && partialResultPolicy(consumer) === "allow";
}

export function isHardFailureAgentResult(result: AgentResultRecord | null | undefined): boolean {
  return result?.status === "blocked" || result?.status === "failed" || result?.status === "cancelled";
}

export function isTerminalAgentResult(result: AgentResultRecord | null | undefined): boolean {
  return result?.status === "completed" || result?.status === "partial" || isHardFailureAgentResult(result);
}
