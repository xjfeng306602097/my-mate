import type { AgentDefinitionRecord } from "./types.js";

// These prefixes are emitted by the Studio/Desktop fixture producers. They are
// intentionally narrow; ordinary names containing "test" remain valid Agents.
const KNOWN_TEST_AGENT_ID_PREFIXES = ["desktop-resilience-agent-", "e2e-"] as const;

function hasFixtureMarker(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const value = metadata as Record<string, unknown>;
  return ["test_fixture", "fixture", "e2e", "disposable", "resilience_fixture"].some((key) => {
    const marker = value[key];
    return marker === true || (typeof marker === "string" && Boolean(marker.trim()) && marker !== "false");
  }) || value.deterministic_mock === true;
}

export function isTestFixtureAgent(agent: Pick<AgentDefinitionRecord, "agent_id" | "metadata"> | null | undefined): boolean {
  if (!agent) return false;
  const agentId = agent.agent_id.toLocaleLowerCase();
  return hasFixtureMarker(agent.metadata) || KNOWN_TEST_AGENT_ID_PREFIXES.some((prefix) => agentId.startsWith(prefix));
}

export function isAgentAvailableForRealTask(
  agent: Pick<AgentDefinitionRecord, "agent_id" | "metadata"> | null | undefined,
  options: { includeTestFixtures?: boolean } = {},
): boolean {
  return options.includeTestFixtures === true || !isTestFixtureAgent(agent);
}
