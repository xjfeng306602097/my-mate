import type { AgentBindingSnapshot, AgentVersionRecord, SessionRecord } from "./types.js";
import { getMemorySettings } from "./memory-settings-store.js";

/** `access` is optional until AgentVersionRecord["memory_policy"] declares it; absent means read_write. */
export type AgentMemoryPolicy = AgentVersionRecord["memory_policy"] & { access?: "read_write" | "read_only" };

const DEFAULT_AGENT_MEMORY_POLICY: AgentMemoryPolicy = {
  enabled: true,
  automatic_recall: true,
  write_mode: "review",
};

export function sessionAgentMemoryPolicy(session: SessionRecord): AgentMemoryPolicy {
  if (!getMemorySettings(session.workspace_id || "default").enabled) {
    return { enabled: false, automatic_recall: false, write_mode: "disabled", access: "read_only" };
  }
  const snapshot = session.metadata?.agent_binding_snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ...DEFAULT_AGENT_MEMORY_POLICY };
  }
  const policy = (snapshot as Partial<AgentBindingSnapshot>).memory_policy;
  if (!policy || typeof policy !== "object") return { ...DEFAULT_AGENT_MEMORY_POLICY };
  const access = (policy as { access?: unknown }).access === "read_only" ? "read_only" : "read_write";
  return {
    access,
    enabled: policy.enabled !== false,
    automatic_recall: policy.automatic_recall !== false,
    write_mode: policy.write_mode === "disabled" || policy.write_mode === "automatic"
      ? policy.write_mode
      : "review",
  };
}
