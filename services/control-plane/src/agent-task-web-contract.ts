import type { AgentBindingSnapshot } from "./types.js";

export const WEB_EVIDENCE_TOOLS = new Set(["web_search", "web_fetch", "browser_navigate", "browser_snapshot"]);

/** Keep dispatch preflight and completion verification on the same evidence contract. */
export function requiresTaskWebEvidence(input: {
  objective: string; evidenceMode?: unknown; requiresLiveVerification?: boolean;
  requestedTools?: string[]; isJoinAggregator?: boolean;
}): boolean {
  if (input.evidenceMode === "simulated" || /(?:simulate|simulated|simulation|模拟|假设)/iu.test(input.objective)) return false;
  return input.evidenceMode === "live_verified" || input.requiresLiveVerification === true
    || (input.requestedTools || []).some((tool) => WEB_EVIDENCE_TOOLS.has(tool))
    || (!input.isJoinAggregator && (/\b(?:research|investigate|compare|survey|latest|current|today|weather|live)\b/iu.test(input.objective)
      || /(?:权威|实时|今天|今日|调研|研究|搜索|检索|竞品|最新|天气)/u.test(input.objective)));
}

export function taskWebCapabilityGap(input: {
  name: string; objective: string; binding: AgentBindingSnapshot; effectiveTools: string[];
  availableTools: Iterable<string>; evidenceMode?: unknown; requiresLiveVerification?: boolean;
  requestedTools?: string[]; isJoinAggregator?: boolean;
}): string | null {
  if (!requiresTaskWebEvidence(input)) return null;
  const available = new Set(input.availableTools);
  // Search snippets alone cannot satisfy the runner's readable-source contract.
  if (input.effectiveTools.some((tool) => tool !== "web_search" && WEB_EVIDENCE_TOOLS.has(tool) && available.has(tool))) return null;
  return `Task ${input.name} requires Web evidence, but Agent ${input.binding.agent_id} has no effective Web tool after Agent, parent and task restrictions. Select an Agent with web_search and web_fetch, or fix its tool policy before dispatching. No task has been started.`;
}
