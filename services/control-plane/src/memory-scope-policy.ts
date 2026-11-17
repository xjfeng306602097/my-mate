import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import { getMemorySettings } from "./memory-settings-store.js";
import { resolveBoundSessionAgentId } from "./session-agent-id.js";
import { getTaskWorkspace } from "./task-workspace-store.js";
import type { MemoryScopeKind, SessionRecord } from "./types.js";

export function sessionMemoryScopes(session: SessionRecord): Record<MemoryScopeKind, string | null> {
  const workspace = session.workspace_id || "default";
  const policy = getMemorySettings(workspace).scope_policy;
  return {
    workspace,
    user: memoryPrincipalId(session),
    project: policy.project_memory_enabled ? getTaskWorkspace(session.session_id)?.project_id || null : null,
    agent: policy.agent_memory_enabled ? resolveBoundSessionAgentId(session) : null,
  };
}

export function memoryScopeMatches(
  entry: { scope_kind: MemoryScopeKind; scope_id: string },
  scopes: ReturnType<typeof sessionMemoryScopes>,
): boolean {
  const id = scopes[entry.scope_kind];
  return !!id && (entry.scope_kind === "user" ? ownsUserMemory(entry.scope_id, id) : entry.scope_id === id);
}
