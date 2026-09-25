import type { AgentBindingSnapshot, SessionRecord } from "./types.js";

/** An Agent-scoped memory must be tied to the immutable session binding. */
export function resolveBoundSessionAgentId(session: Pick<SessionRecord, "metadata">): string | null {
  const snapshot = session.metadata.agent_binding_snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const agentId = (snapshot as Partial<AgentBindingSnapshot>).agent_id;
  return typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
}

/** Normalize historical Session metadata at the storage boundary. */
export function resolveSessionAgentId(session: Pick<SessionRecord, "metadata">): string {
  const bound = resolveBoundSessionAgentId(session);
  if (bound) return bound;
  const canonical = session.metadata.agent_id;
  if (typeof canonical === "string" && canonical.trim()) return canonical.trim();
  const legacy = session.metadata.agent_profile_id;
  return typeof legacy === "string" && legacy.trim() ? legacy.trim() : "default-agent";
}
