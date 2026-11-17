import type { AgentRole } from "./types.js";

export function agentRolesCompatible(required: AgentRole | null, actual: AgentRole): boolean {
  if (!required || required === actual) return true;
  return (
    (required === "worker" && actual === "specialist") ||
    (required === "specialist" && actual === "worker")
  );
}
