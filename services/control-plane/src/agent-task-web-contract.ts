import type { AgentBindingSnapshot } from "./types.js";

export const WEB_EVIDENCE_TOOLS = new Set(["web_search", "web_fetch", "browser_navigate", "browser_snapshot"]);

/** Keep dispatch preflight and completion verification on the same evidence contract. */
export function requiresTaskWebEvidence(input: {
  objective: string; evidenceMode?: unknown; requiresLiveVerification?: boolean;
  requestedTools?: string[]; isJoinAggregator?: boolean;
}): boolean {
  if (input.evidenceMode === "simulated" || /(?:simulate|simulated|simulation|模拟|假设)/iu.test(input.objective)) return false;
  const forced = input.evidenceMode === "live_verified" || input.requiresLiveVerification === true
    || (input.requestedTools || []).some((tool) => WEB_EVIDENCE_TOOLS.has(tool));
  if (forced) return true;
  if (input.isJoinAggregator) return false;
  // A task that explicitly works from supplied notes is an offline transform,
  // even when its prose says "sources". Keep the Web contract for live/public
  // research while allowing retries that were deliberately corrected to avoid
  // browsing.
  if (/(?:supplied|provided|attached|given)\s+(?:notes?|inputs?|material|sources?)|do\s+not\s+(?:browse|search|fetch|use\s+the\s+web)|without\s+brows(?:ing|e)|(?:已有|提供的|给定的)(?:输入|资料|笔记|来源)|不要(?:浏览|搜索|抓取|联网)|无需(?:浏览|搜索|联网)|离线/iu.test(input.objective)) return false;
  const researchWithSourceExpectation = /\b(?:research|investigate|survey)\b|(?:调研|研究|调查)/iu.test(input.objective)
    && /\b(?:public|official|citable|verifiable|source|sources|citation|citations)\b|(?:公开|官方|可核查|可验证|来源|引用)/iu.test(input.objective);
  return researchWithSourceExpectation
    || /\b(?:latest|current|today|weather|live|online|search|browse)\b/iu.test(input.objective)
    || /\bweb\s+(?:search|fetch|page|pages|source|sources|evidence)\b/iu.test(input.objective)
    || /(?:权威|实时|今天|今日|搜索|检索|联网|网页|最新|天气)/u.test(input.objective);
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
