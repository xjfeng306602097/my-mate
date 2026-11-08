import { equivalentMemoryContent, memoryDuplicateKey } from "./memory-equivalence.js";
import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import { createHash } from "node:crypto";
import { getActiveWorkspaceId, getRequestAuthContext } from "./request-security.js";
import { createMemory, deleteMemory, deleteMemoriesForCleanup, getMemory, listAllMemories, MemoryStoreError, restoreMemory, updateMemory } from "./memory-store.js";
import { applyMemoryConsolidationPlan, previewMemoryConsolidationSync } from "./memory-consolidation.js";
import { memoryRelevanceScorer } from "./memory-content-policy.js";
import type { MemoryListFilters } from "./memory-store.js";
import type { MemoryRecord, SessionRecord } from "./types.js";
import { resolveBoundSessionAgentId } from "./session-agent-id.js";

type ManagementContext = { session?: SessionRecord };

function actor(options: ManagementContext): string {
  const id = memoryPrincipalId(options.session);
  if (!id) throw new MemoryStoreError("memory_identity_required", "An authenticated Memory identity is required.", 401);
  return id;
}

function visible(memory: MemoryRecord, options: ManagementContext): boolean {
  const id = actor(options), workspace = getActiveWorkspaceId() || options.session?.workspace_id || "default";
  return memory.workspace_id === workspace && memory.sensitivity !== "restricted"
    && (memory.scope_kind !== "user" || ownsUserMemory(memory.scope_id, id))
    && (memory.sensitivity !== "private" || memory.scope_kind === "user" && ownsUserMemory(memory.scope_id, id))
    && (!options.session || memory.scope_kind !== "agent" || memory.scope_id === resolveBoundSessionAgentId(options.session));
}

function writable(options: ManagementContext): void {
  actor(options);
  const context = getRequestAuthContext();
  if (context && !context.permissions.includes("memory.write")) throw new MemoryStoreError("memory_write_forbidden", "Memory write permission is required.", 403);
}

export function managedMemory(memoryId: string, options: ManagementContext = {}): MemoryRecord {
  const memory = getMemory(memoryId);
  if (!memory || !visible(memory, options)) throw new MemoryStoreError("memory_not_found", "Memory was not found in this scope.", 404);
  return memory;
}

function filtered(args: Record<string, unknown>, options: ManagementContext): MemoryRecord[] {
  const scopeId = typeof args.scope_id === "string" ? args.scope_id : undefined;
  const ownUserScope = args.scope_kind === "user" && !!scopeId && ownsUserMemory(scopeId, actor(options));
  const records = listAllMemories({ status: (args.status || "active") as MemoryListFilters["status"],
    scopeKind: args.scope_kind as MemoryListFilters["scopeKind"], scopeId: ownUserScope ? undefined : scopeId,
    kind: args.kind as MemoryListFilters["kind"] }).filter(record => visible(record, options)
      && (!scopeId || record.scope_id === scopeId || ownUserScope && ownsUserMemory(record.scope_id, actor(options))));
  const query = String(args.query || "").trim();
  if (!query) return records;
  const score = memoryRelevanceScorer(query);
  return records.map(memory => ({ memory, score: score(`${memory.content} ${memory.tags.join(" ")}`)
    + (memory.content.toLowerCase().includes(query.toLowerCase()) ? 1 : 0)
    + (memory.source.session_id === query || memory.source.message_ids.includes(query) ? 1 : 0) }))
    .filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || b.memory.updated_at.localeCompare(a.memory.updated_at)).map(hit => hit.memory);
}

/** Scope-filtered, privacy-checked records for consolidation (same rules as memory_cleanup). */
export function listManagedMemories(args: Record<string, unknown>, options: ManagementContext = {}): MemoryRecord[] {
  return filtered(args, options);
}
export const managementActor = actor;
export const assertMemoryWritable = writable;
export function managementWorkspace(options: ManagementContext = {}): string {
  return getActiveWorkspaceId() || options.session?.workspace_id || "default";
}

function cleanupPlan(args: Record<string, unknown>, options: ManagementContext) {
  const mode = args.mode === "expired" ? "expired" : "duplicates";
  const records = filtered({ ...args, status: "all" }, options)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.memory_id.localeCompare(b.memory_id));
  const seen = new Map<string, MemoryRecord>(), targets: MemoryRecord[] = [], kept: MemoryRecord[] = [];
  const principal = actor(options);
  const duplicateKey = (record: MemoryRecord) => memoryDuplicateKey(record, record.scope_kind === "user" && ownsUserMemory(record.scope_id, principal) ? principal : record.scope_id);
  const now = new Date().toISOString();
  for (const record of records) {
    if (mode === "expired") {
      if (record.status === "expired" || record.status === "active" &&
        (record.expires_at && record.expires_at <= now || record.valid_until && record.valid_until <= now)) targets.push(record);
    } else if (record.status === "active") {
      const key = duplicateKey(record);
      const existing = seen.get(key);
      if (existing) { targets.push(record); if (!kept.includes(existing)) kept.push(existing); }
      else seen.set(key, record);
    }
  }
  const selected = targets.slice(0, Number(args.limit || 50));
  const selectedKeys = new Set(selected.map(duplicateKey));
  const retained = kept.filter(record => selectedKeys.has(duplicateKey(record)));
  const token = createHash("sha256").update(JSON.stringify({ workspace: getActiveWorkspaceId() || options.session?.workspace_id || "default", principal: actor(options),
    mode, query: args.query || "", scope_kind: args.scope_kind || null, scope_id: args.scope_id || null,
    targets: selected.map(record => [record.memory_id, record.version]), kept: retained.map(record => [record.memory_id, record.version]) })).digest("hex");
  return { mode, plan_token: token, count: selected.length, has_more: targets.length > selected.length, targets: selected, kept: retained };
}

/** Manual management uses the canonical store, so edits/deletions invalidate recall too. */
export function executeMemoryManagement(toolName: string, args: Record<string, unknown>, options: ManagementContext = {}): Record<string, unknown> {
  actor(options);
  if (toolName === "memory_search") {
    const records = filtered(args, options), limit = Number(args.limit || 20);
    return { ok: true, count: Math.min(records.length, limit), memories: records.slice(0, limit), has_more: records.length > limit };
  }
  if (toolName === "memory_get") return { ok: true, memory: managedMemory(String(args.memory_id), options) };
  if (toolName === "memory_cleanup") {
    const plan = cleanupPlan(args, options);
    if (args.apply !== true) return { ok: true, outcome: "preview", ...plan, message: "These are proposed soft deletions. Apply this exact plan only when the user requested cleanup." };
    writable(options);
    if (args.plan_token !== plan.plan_token) throw new MemoryStoreError("memory_cleanup_plan_changed", "The cleanup plan changed. Preview current Memory before applying it.", 409);
    let deleted: string[];
    try { deleted = deleteMemoriesForCleanup(plan.targets, plan.kept, actor(options)).map(record => record.memory_id); }
    catch (error) {
      // SQLite is atomic. Legacy file-json may have persisted a prefix before
      // failing; report observed state without claiming ownership of a race.
      return { ok: false, outcome: "conflict_or_partial", observed_deleted_memory_ids: plan.targets
        .filter(record => getMemory(record.memory_id)?.status === "deleted").map(record => record.memory_id),
        code: error instanceof MemoryStoreError ? error.code : "memory_cleanup_failed", recoverable: true,
        message: "Cleanup did not complete. Refresh Memory and preview the remaining plan; any soft-deleted records can be restored." };
    }
    return { ok: true, outcome: "cleaned", deleted_memory_ids: deleted, count: deleted.length, has_more: plan.has_more, recoverable: true };
  }
  if (toolName === "memory_consolidate") {
    // Synchronous path is deterministic; the async model-assisted preview is executeMemoryConsolidation().
    if (args.apply === true) return applyMemoryConsolidationPlan(args, options);
    return { ok: true, outcome: "preview", plan: previewMemoryConsolidationSync(args, options), message: "Proposed changes only; nothing was modified." };
  }
  writable(options);
  if (toolName === "memory_remember") {
    const scope = args.scope_kind || "workspace";
    const scopeId = scope === "user" ? actor(options) : scope === "workspace" ? getActiveWorkspaceId() || options.session?.workspace_id || "default" : args.scope_id;
    if (args.sensitivity === "restricted" || args.sensitivity === "private" && scope !== "user") {
      throw new MemoryStoreError("memory_scope_forbidden", "Private Memory requires your own user scope; restricted Memory requires the management page.", 403);
    }
    if (args.supersedes_memory_id) managedMemory(String(args.supersedes_memory_id), options);
    const duplicate = filtered({ scope_kind: scope, scope_id: scopeId, kind: args.kind || "fact" }, options)
      .find(record => equivalentMemoryContent(record.content, String(args.content), record.kind));
    if (duplicate) return { ok: true, outcome: "duplicate", memory: duplicate };
    const memory = createMemory({ ...args, scope_kind: scope, scope_id: scopeId,
      source: { origin: "explicit_user", session_id: options.session?.session_id || null, message_ids: [], action_id: null, provider_id: null, note: "Memory management request" } });
    return { ok: true, outcome: "stored", memory };
  }
  const memory = managedMemory(String(args.memory_id), options);
  if (toolName === "memory_update") return { ok: true, outcome: "updated", memory: updateMemory(memory.memory_id,
    { content: args.content, tags: args.tags, expected_version: args.expected_version }, actor(options)) };
  if (toolName === "memory_forget") return { ok: true, outcome: "deleted", memory: deleteMemory(memory.memory_id, actor(options), args.expected_version), recoverable: true };
  if (toolName === "memory_restore") return { ok: true, outcome: "restored", memory: restoreMemory(memory.memory_id, actor(options), args.expected_version) };
  throw new MemoryStoreError("memory_tool_unknown", "Unknown Memory management tool.", 404);
}
