import type { AgentBindingSnapshot } from "./types.js";

export const DESKTOP_CODEX_CONNECTION_ID = "_desktop-local-codex";
export const DESKTOP_CLAUDE_CONNECTION_ID = "_desktop-local-claude";

export function isDesktopAgentConnection(id: string | null | undefined): boolean {
  return id === DESKTOP_CODEX_CONNECTION_ID || id === DESKTOP_CLAUDE_CONNECTION_ID;
}

type Executor = NonNullable<AgentBindingSnapshot["runtime_policy"]["executor"]>;

/** Omitting the executor preserves the route and digest of existing Agent versions. */
export function executorPolicy(value: unknown): { executor?: Executor } {
  if (value === undefined || value === null || value === "default") return {};
  if (value === "deepseek-harness") return { executor: value };
  throw Object.assign(new Error("Unknown Agent execution harness."), { code: "agent_executor_unsupported" });
}

export function textHarness(binding: { provider_connection_id: string | null; runtime_policy: AgentBindingSnapshot["runtime_policy"] }) {
  if (binding.runtime_policy?.executor === "deepseek-harness") return "deepseek-harness";
  if (binding.provider_connection_id === DESKTOP_CLAUDE_CONNECTION_ID) return "desktop-claude";
  if (binding.provider_connection_id === DESKTOP_CODEX_CONNECTION_ID) return "desktop-codex";
  return null;
}
