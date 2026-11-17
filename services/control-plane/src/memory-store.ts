import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import { randomUUID } from "node:crypto";
import { equivalentMemoryContent, memoryDuplicateKey } from "./memory-equivalence.js";
import { mergeMemorySources } from "./memory-provenance.js";
import path from "node:path";
import { MEMORIES_DIR, MEMORY_CANDIDATES_DIR } from "./config.js";
import { getActiveWorkspaceId, hasPermission } from "./request-security.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { appendMemoryRetrievalJournal } from "./memory-retrieval-index.js";
import { syncMemoryKnowledgeProvider } from "./memory-knowledge-provider.js";
import { recordMemoryCandidateDecision } from "./memory-observability.js";
import {
  appendDerivedMemoryLifecycleEvent,
  appendMemoryLifecycleEvent,
  createMemoryLifecycleEvent,
  memoryContentDigest,
  queueMemoryMirrorExport,
} from "./memory-lifecycle-events.js";
import {
  deserializeMemoryCandidate,
  deserializeMemoryRecord,
  serializeMemoryCandidate,
  serializeMemoryRecord,
} from "./memory-encryption.js";
import type {
  AutopilotMode,
  MemoryCandidateRecord,
  MemoryCandidateOperation,
  MemoryCandidateRisk,
  MemoryKind,
  MemoryProposal,
  MemoryRecord,
  MemoryScopeKind,
  MemorySensitivity,
  MemorySource,
  MemorySourceOrigin,
  MemoryStatus,
} from "./types.js";
import { nowIso } from "./utils.js";
import {
  listPrimaryMemoryCandidates,
  listPrimaryMemories,
  readPrimaryMemory,
  readPrimaryMemoryCandidate,
  writePrimaryMemory,
  writePrimaryMemoryCandidate,
  writePrimaryMemoryTransaction,
} from "./relational/memory/primary-store.js";

const MEMORY_KINDS = new Set<MemoryKind>(["preference", "fact", "convention", "decision", "lesson", "feedback", "reference"]);

/** Canonical kind check shared by HTTP filters, so new kinds are accepted everywhere at once. */
export function isMemoryKind(value: string): value is MemoryKind {
  return MEMORY_KINDS.has(value as MemoryKind);
}
const MEMORY_SCOPE_KINDS = new Set<MemoryScopeKind>(["user", "workspace", "project", "agent"]);
const MEMORY_SENSITIVITIES = new Set<MemorySensitivity>(["normal", "private", "restricted"]);
const MEMORY_SOURCE_ORIGINS = new Set<MemorySourceOrigin>([
  "explicit_user",
  "inferred",
  "background_review",
  "imported",
  "system",
]);
const MEMORY_CANDIDATE_RISKS = new Set<MemoryCandidateRisk>(["low", "medium", "high"]);
const MEMORY_CANDIDATE_OPERATIONS = new Set<MemoryCandidateOperation>(["create", "update", "delete"]);
const AUTOPILOT_MODES = new Set<AutopilotMode>(["review_first", "assisted", "autopilot"]);
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/iu,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret)\s*[:=]\s*[^\s]{8,}/iu,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
];

export class MemoryStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface MemoryProposalInput {
  expected_version?: unknown;
  scope_kind?: unknown;
  scope_id?: unknown;
  kind?: unknown;
  content?: unknown;
  confidence?: unknown;
  importance?: unknown;
  sensitivity?: unknown;
  tags?: unknown;
  source?: unknown;
  valid_from?: unknown;
  valid_until?: unknown;
  expires_at?: unknown;
  supersedes_memory_id?: unknown;
}

export interface MemoryListFilters {
  status?: MemoryStatus | "all";
  scopeKind?: MemoryScopeKind;
  scopeId?: string;
  kind?: MemoryKind;
  query?: string;
  limit?: number;
}

function workspaceId(): string {
  return getActiveWorkspaceId() || "default";
}

function actorId(fallback = "system"): string {
  return memoryPrincipalId() || fallback;
}

function workspaceDir(root: string, targetWorkspaceId = workspaceId()): string {
  return path.join(root, encodeURIComponent(targetWorkspaceId));
}

function memoryPath(memoryId: string, targetWorkspaceId = workspaceId()): string {
  return path.join(workspaceDir(MEMORIES_DIR, targetWorkspaceId), `${encodeURIComponent(memoryId)}.json`);
}

function candidatePath(candidateId: string, targetWorkspaceId = workspaceId()): string {
  return path.join(workspaceDir(MEMORY_CANDIDATES_DIR, targetWorkspaceId), `${encodeURIComponent(candidateId)}.json`);
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new MemoryStoreError("memory_invalid", `${field} is required.`);
  }
  const normalized = value.trim().replace(/\r\n/g, "\n");
  if (normalized.length > maxLength) {
    throw new MemoryStoreError("memory_invalid", `${field} must be at most ${maxLength} characters.`);
  }
  return normalized;
}

function optionalText(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requiredText(value, field, maxLength);
}

function boundedNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new MemoryStoreError("memory_invalid", `${field} must be between 0 and 1.`);
  }
  return parsed;
}

function optionalDate(value: unknown, field: string): string | null {
  const normalized = optionalText(value, field, 64);
  if (!normalized) return null;
  if (!Number.isFinite(Date.parse(normalized))) {
    throw new MemoryStoreError("memory_invalid", `${field} must be an ISO date-time.`);
  }
  return new Date(normalized).toISOString();
}

function tags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new MemoryStoreError("memory_invalid", "tags must be an array of strings.");
  }
  return [...new Set(value.map((item) => requiredText(item, "tag", 64).toLowerCase()))].slice(0, 20);
}

function ensureNoSecrets(content: string): void {
  if (SECRET_PATTERNS.some((pattern) => pattern.test(content))) {
    throw new MemoryStoreError(
      "memory_sensitive_content",
      "Credentials and secrets cannot be stored as long-term memory.",
      422,
    );
  }
}

function enumValue<T extends string>(
  value: unknown,
  field: string,
  allowed: Set<T>,
  fallback?: T,
): T {
  if ((value === undefined || value === null || value === "") && fallback) return fallback;
  if (typeof value !== "string" || !allowed.has(value as T)) {
    throw new MemoryStoreError("memory_invalid", `${field} has an unsupported value.`);
  }
  return value as T;
}

function normalizeSource(value: unknown, fallbackOrigin: MemorySourceOrigin): MemorySource {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const rawMessageIds = source.message_ids;
  if (source.references !== undefined && !Array.isArray(source.references)) throw new MemoryStoreError("memory_invalid", "Memory source references must be an array.");
  return {
    origin: enumValue(source.origin, "source.origin", MEMORY_SOURCE_ORIGINS, fallbackOrigin),
    session_id: optionalText(source.session_id, "source.session_id", 160),
    message_ids: Array.isArray(rawMessageIds)
      ? [...new Set(rawMessageIds.map((item) => requiredText(item, "source.message_id", 160)))].slice(0, 50)
      : [],
    action_id: optionalText(source.action_id, "source.action_id", 160),
    provider_id: optionalText(source.provider_id, "source.provider_id", 160),
    note: optionalText(source.note, "source.note", 500),
    ...(Array.isArray(source.references) ? { references: source.references.slice(0, 20).map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new MemoryStoreError("memory_invalid", "Memory source reference must be an object.");
      const reference = value as Record<string, unknown>;
      const title = optionalText(reference.title, "source.reference.title", 160);
      return { session_id: requiredText(reference.session_id, "source.reference.session_id", 160),
        message_ids: Array.isArray(reference.message_ids) ? [...new Set(reference.message_ids.map(id => requiredText(id, "source.reference.message_id", 160)))].slice(-5) : [],
        observed_at: optionalDate(reference.observed_at, "source.reference.observed_at") || nowIso(),
        title: title && SECRET_PATTERNS.some(pattern => pattern.test(title)) ? null : title };
    }) } : {}),
    ...(source.references_truncated === true ? { references_truncated: true } : {}),
  };
}

/** Add evidence without rewriting the user's chosen wording or ownership. */
export function observeEquivalentMemory(record: MemoryRecord, incoming: MemorySource, observedBy: string): MemoryRecord | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = getMemory(record.memory_id);
    if (!current || current.status !== "active" || current.scope_kind !== record.scope_kind || current.scope_id !== record.scope_id
      || !equivalentMemoryContent(current.content, record.content, current.kind)) return null;
    const source = mergeMemorySources(current.source, incoming, current.created_at);
    if (source === current.source) return current;
    try { return updateMemory(current.memory_id, { source, expected_version: current.version }, observedBy); }
    catch (error) {
      if (!(error instanceof MemoryStoreError) || !["memory_conflict", "memory_version_conflict"].includes(error.code) || attempt === 1) throw error;
    }
  }
  return null;
}

function normalizeProposal(
  input: MemoryProposalInput,
  targetWorkspaceId: string,
  fallbackOrigin: MemorySourceOrigin,
): MemoryProposal {
  const scopeKind = enumValue(input.scope_kind, "scope_kind", MEMORY_SCOPE_KINDS, "workspace");
  const requestedScopeId = optionalText(input.scope_id, "scope_id", 160);
  if (scopeKind === "workspace" && requestedScopeId && requestedScopeId !== targetWorkspaceId) {
    throw new MemoryStoreError("memory_scope_mismatch", "Workspace memory must use the active Workspace id.", 403);
  }
  if ((scopeKind === "project" || scopeKind === "agent") && !requestedScopeId) {
    throw new MemoryStoreError("memory_invalid", `scope_id is required for ${scopeKind} memory.`);
  }
  const principalId = memoryPrincipalId();
  if (
    scopeKind === "user" &&
    principalId &&
    requestedScopeId &&
    requestedScopeId !== principalId &&
    !hasPermission("memory.manage")
  ) {
    throw new MemoryStoreError("memory_scope_mismatch", "User memory cannot target another user.", 403);
  }
  const defaultScopeId = scopeKind === "workspace"
    ? targetWorkspaceId
    : scopeKind === "user"
      ? principalId || actorId("unknown")
      : requestedScopeId!;
  const content = requiredText(input.content, "content", 4_000);
  ensureNoSecrets(content);
  const validFrom = optionalDate(input.valid_from, "valid_from");
  const validUntil = optionalDate(input.valid_until, "valid_until");
  if (validFrom && validUntil && validUntil <= validFrom) {
    throw new MemoryStoreError("memory_invalid", "valid_until must be later than valid_from.");
  }
  return {
    scope_kind: scopeKind,
    scope_id: requestedScopeId || defaultScopeId,
    kind: enumValue(input.kind, "kind", MEMORY_KINDS, "fact"),
    content,
    confidence: boundedNumber(input.confidence, "confidence", fallbackOrigin === "explicit_user" ? 1 : 0.7),
    importance: boundedNumber(input.importance, "importance", 0.5),
    sensitivity: enumValue(input.sensitivity, "sensitivity", MEMORY_SENSITIVITIES, "normal"),
    tags: tags(input.tags),
    source: normalizeSource(input.source, fallbackOrigin),
    valid_from: validFrom,
    valid_until: validUntil,
    expires_at: optionalDate(input.expires_at, "expires_at"),
    supersedes_memory_id: optionalText(input.supersedes_memory_id, "supersedes_memory_id", 160),
  };
}

function hasOwn(input: MemoryProposalInput, key: keyof MemoryProposalInput): boolean {
  return Object.prototype.hasOwnProperty.call(input, key);
}

function saveMemoryRecord(record: MemoryRecord): MemoryRecord {
  // Once Memory is relational-primary, the normalized canonical row, version,
  // and source lineage are committed before the compatibility mirror. The
  // mirror remains available for rollback/older readers but is never the
  // authoritative read path.
  writePrimaryMemory(record);
  try {
    getJsonStorageBackend().writeJson(memoryPath(record.memory_id, record.workspace_id), serializeMemoryRecord(record));
  } catch (error) {
    queueMemoryMirrorExport(memoryPath(record.memory_id, record.workspace_id), serializeMemoryRecord(record), error);
  }
  try {
    appendMemoryRetrievalJournal(record);
  } catch {
    // The derived retrieval index is rebuilt from canonical memory on demand.
  }
  syncMemoryKnowledgeProvider(record);
  return record;
}

/** Commit canonical rows and their lifecycle evidence before compatibility exports. */
function saveMemoryMutation(
  records: readonly MemoryRecord[],
  eventInputs: readonly import("./memory-lifecycle-events.js").MemoryLifecycleEventInput[],
  expectedMemoryVersions: readonly { memory_id: string; workspace_id: string; version: number }[] = [],
): MemoryRecord[] {
  const events = eventInputs.map(createMemoryLifecycleEvent);
  let relational: boolean | undefined;
  try {
    relational = writePrimaryMemoryTransaction({ records, events, expectedMemoryVersions });
  } catch (error) {
    rethrowMemoryTransactionConflict(error);
  }
  if (relational === true) {
    for (const record of records) {
      const file = memoryPath(record.memory_id, record.workspace_id);
      const data = serializeMemoryRecord(record);
      try { getJsonStorageBackend().writeJson(file, data); } catch (error) { queueMemoryMirrorExport(file, data, error); }
      try { syncMemoryKnowledgeProvider(record); } catch { /* derived index can be rebuilt */ }
    }
    for (const event of events) appendDerivedMemoryLifecycleEvent(event);
    return [...records];
  }
  // File-json remains a supported legacy backend. Its historical fail-open
  // lifecycle semantics are preserved while SQLite uses the atomic path.
  for (const record of records) {
    getJsonStorageBackend().writeJson(memoryPath(record.memory_id, record.workspace_id), serializeMemoryRecord(record));
    try { appendMemoryRetrievalJournal(record); } catch { /* derived index is rebuildable */ }
    syncMemoryKnowledgeProvider(record);
  }
  for (const input of eventInputs) appendMemoryLifecycleEvent(input);
  return [...records];
}

function saveCandidateRecord(record: MemoryCandidateRecord): MemoryCandidateRecord {
  writePrimaryMemoryCandidate(record);
  getJsonStorageBackend().writeJson(
    candidatePath(record.candidate_id, record.workspace_id),
    serializeMemoryCandidate(record),
  );
  return record;
}

function rethrowMemoryTransactionConflict(error: unknown): never {
  if (error instanceof Error && error.message === "MEMORY_CANDIDATE_CONFLICT") {
    throw new MemoryStoreError("memory_candidate_resolved", "Memory candidate has already been resolved.", 409);
  }
  if (error instanceof Error && error.message === "MEMORY_VERSION_CONFLICT") {
    throw new MemoryStoreError("memory_conflict", "Memory changed before this mutation could be committed.", 409);
  }
  throw error;
}

function saveCandidateMutation(record: MemoryCandidateRecord, eventInput: import("./memory-lifecycle-events.js").MemoryLifecycleEventInput, requirePending = false): MemoryCandidateRecord {
  const event = createMemoryLifecycleEvent(eventInput);
  let relational: boolean | undefined;
  try {
    relational = writePrimaryMemoryTransaction({ candidates: [record], events: [event], pendingCandidate: requirePending
      ? { candidate_id: record.candidate_id, workspace_id: record.workspace_id, proposed_at: record.proposed_at }
      : undefined });
  } catch (error) { rethrowMemoryTransactionConflict(error); }
  const file = candidatePath(record.candidate_id, record.workspace_id);
  const data = serializeMemoryCandidate(record);
  if (relational === true) {
    try { getJsonStorageBackend().writeJson(file, data); } catch (error) { queueMemoryMirrorExport(file, data, error); }
    appendDerivedMemoryLifecycleEvent(event);
    return record;
  }
  getJsonStorageBackend().writeJson(file, data);
  appendMemoryLifecycleEvent(eventInput);
  return record;
}

function readMemoryFile(file: string): MemoryRecord {
  const storage = getJsonStorageBackend();
  const decoded = deserializeMemoryRecord(storage.readJson<unknown>(file));
  if (decoded.legacyPlaintext) storage.writeJson(file, serializeMemoryRecord(decoded.record));
  return decoded.record;
}

function readCandidateFile(file: string): MemoryCandidateRecord {
  const storage = getJsonStorageBackend();
  const decoded = deserializeMemoryCandidate(storage.readJson<unknown>(file));
  if (decoded.legacyPlaintext) storage.writeJson(file, serializeMemoryCandidate(decoded.record));
  return decoded.record;
}

function normalizeCandidateRecord(record: MemoryCandidateRecord): MemoryCandidateRecord {
  return {
    ...record,
    operation: record.operation || "create",
    target_memory_id: record.target_memory_id || null,
    source: record.source || record.proposed_memory?.source || normalizeSource(undefined, "inferred"),
  };
}

export function createMemory(
  input: MemoryProposalInput,
  options: { origin?: MemorySourceOrigin; createdBy?: string; workspaceId?: string } = {},
): MemoryRecord {
  const targetWorkspaceId = options.workspaceId || workspaceId();
  if (targetWorkspaceId !== workspaceId()) throw new MemoryStoreError("memory_workspace_mismatch", "Memory belongs to another Workspace.", 404);
  const proposal = normalizeProposal(input, targetWorkspaceId, options.origin || "explicit_user");
  const superseded = proposal.supersedes_memory_id ? getMemory(proposal.supersedes_memory_id) : null;
  if (proposal.supersedes_memory_id && !superseded) {
    throw new MemoryStoreError("memory_not_found", "Superseded memory was not found in this Workspace.", 404);
  }
  if (superseded && (
    superseded.status !== "active" ||
    superseded.scope_kind !== proposal.scope_kind ||
    superseded.scope_id !== proposal.scope_id
  )) {
    throw new MemoryStoreError("memory_invalid", "Superseding memory must replace an active memory in the same scope.", 409);
  }
  const timestamp = nowIso();
  const createdBy = options.createdBy || actorId("user");
  const createdRecord: MemoryRecord = {
    schema_version: 1,
    memory_id: `mem_${randomUUID()}`,
    workspace_id: targetWorkspaceId,
    ...proposal,
    status: "active",
    version: 1,
    created_by: createdBy,
    created_at: timestamp,
    updated_by: createdBy,
    updated_at: timestamp,
  };
  const supersededRecord = superseded ? {
    ...superseded,
    status: "superseded" as const,
    version: superseded.version + 1,
    updated_by: createdBy,
    updated_at: timestamp,
  } : null;
  const created = saveMemoryMutation(
    supersededRecord ? [createdRecord, supersededRecord] : [createdRecord],
    [
      ...(supersededRecord ? [{
        event_type: "memory_superseded" as const,
        workspace_id: superseded!.workspace_id,
        actor: createdBy,
        memory_id: superseded!.memory_id,
        version: supersededRecord.version,
        data: {
          content_sha256: memoryContentDigest(superseded!.content),
          superseded_by_memory_id: createdRecord.memory_id,
        },
      }] : []),
      {
        event_type: "memory_created" as const,
        workspace_id: createdRecord.workspace_id,
        actor: createdBy,
        memory_id: createdRecord.memory_id,
        version: createdRecord.version,
        data: {
          scope_kind: createdRecord.scope_kind,
          scope_id: createdRecord.scope_id,
          kind: createdRecord.kind,
          content_sha256: memoryContentDigest(createdRecord.content),
          origin: createdRecord.source.origin,
          supersedes_memory_id: createdRecord.supersedes_memory_id ?? null,
        },
      },
    ],
    superseded ? [{ memory_id: superseded.memory_id, workspace_id: superseded.workspace_id, version: superseded.version }] : [],
  )[0]!;
  return created;
}

export function listMemories(filters: MemoryListFilters = {}): MemoryRecord[] {
  return listAllMemories(filters).slice(0, Math.min(500, Math.max(1, filters.limit || 100)));
}

export function listMemoryPage(filters: MemoryListFilters = {}, offset = 0) {
  const records = listAllMemories(filters);
  const limit = Math.min(500, Math.max(1, filters.limit || 100));
  const items = records.slice(offset, offset + limit);
  const next = offset + items.length;
  return { items, total: records.length, offset, limit, has_more: next < records.length,
    next_offset: next < records.length ? next : null };
}

export function listAllMemories(filters: Omit<MemoryListFilters, "limit"> = {}): MemoryRecord[] {
  const relational = listPrimaryMemories(workspaceId(), filters);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const records = storage.listJsonFiles(workspaceDir(MEMORIES_DIR)).map(readMemoryFile);
  const query = filters.query?.trim().toLowerCase();
  return records
    .filter((record) => record.workspace_id === workspaceId())
    .filter((record) => filters.status === "all" || record.status === (filters.status || "active"))
    .filter((record) => !filters.scopeKind || record.scope_kind === filters.scopeKind)
    .filter((record) => !filters.scopeId || record.scope_id === filters.scopeId)
    .filter((record) => !filters.kind || record.kind === filters.kind)
    .filter((record) => !query || record.content.toLowerCase().includes(query) || record.tags.some((tag) => tag.includes(query)))
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || left.memory_id.localeCompare(right.memory_id));
}

export function getMemory(memoryId: string): MemoryRecord | null {
  const relational = readPrimaryMemory(memoryId, workspaceId());
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = memoryPath(memoryId);
  if (!storage.exists(file)) return null;
  const record = readMemoryFile(file);
  return record.workspace_id === workspaceId() ? record : null;
}

export function findExactMemory(input: {
  content: string;
  scopeKind?: MemoryScopeKind;
  scopeId?: string;
  kind?: MemoryKind;
}): MemoryRecord | null {
  const normalized = input.content.trim().replace(/\s+/gu, " ").toLowerCase();
  return listMemories({
    status: "active",
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    kind: input.kind,
    limit: 500,
  }).find((record) =>
    record.content.trim().replace(/\s+/gu, " ").toLowerCase() === normalized,
  ) || null;
}

export function updateMemory(
  memoryId: string,
  input: MemoryProposalInput,
  updatedBy = actorId("user"),
): MemoryRecord | null {
  const existing = getMemory(memoryId);
  if (!existing) return null;
  assertMemoryVersion(existing, input.expected_version);
  if (existing.status === "deleted") {
    throw new MemoryStoreError("memory_deleted", "Deleted memory cannot be updated.", 409);
  }
  const proposal = normalizeProposal({
    scope_kind: input.scope_kind ?? existing.scope_kind,
    scope_id: input.scope_id ?? existing.scope_id,
    kind: input.kind ?? existing.kind,
    content: input.content ?? existing.content,
    confidence: input.confidence ?? existing.confidence,
    importance: input.importance ?? existing.importance,
    sensitivity: input.sensitivity ?? existing.sensitivity,
    tags: input.tags ?? existing.tags,
    source: input.source ?? existing.source,
    valid_from: hasOwn(input, "valid_from") ? input.valid_from : existing.valid_from,
    valid_until: hasOwn(input, "valid_until") ? input.valid_until : existing.valid_until,
    expires_at: hasOwn(input, "expires_at") ? input.expires_at : existing.expires_at,
    supersedes_memory_id: hasOwn(input, "supersedes_memory_id")
      ? input.supersedes_memory_id
      : existing.supersedes_memory_id,
  }, existing.workspace_id, existing.source.origin);
  const updatedRecord: MemoryRecord = {
    ...existing,
    ...proposal,
    version: existing.version + 1,
    updated_by: updatedBy,
    updated_at: nowIso(),
  };
  const updated = saveMemoryMutation([updatedRecord], [{
    event_type: "memory_updated",
    workspace_id: updatedRecord.workspace_id,
    actor: updatedBy,
    memory_id: updatedRecord.memory_id,
    version: updatedRecord.version,
    data: {
      kind: updatedRecord.kind,
      content_sha256: memoryContentDigest(updatedRecord.content),
    },
  }], [{ memory_id: existing.memory_id, workspace_id: existing.workspace_id, version: existing.version }])[0]!;
  return updated;
}

function assertMemoryVersion(record: MemoryRecord, expected: unknown): void {
  if (expected === undefined) return;
  if (!Number.isInteger(expected) || Number(expected) < 1) throw new MemoryStoreError("memory_invalid", "expected_version must be a positive integer.");
  if (record.version !== expected) throw new MemoryStoreError("memory_version_conflict", "Memory changed since it was read. Refresh it before applying this change.", 409);
}

/** Keep duplicate survivors and deletion targets in the same SQLite CAS. */
export function deleteMemoriesForCleanup(targets: readonly MemoryRecord[], kept: readonly MemoryRecord[], deletedBy: string): MemoryRecord[] {
  const expected = [...targets, ...kept];
  for (const record of expected) {
    const current = getMemory(record.memory_id);
    if (!current) throw new MemoryStoreError("memory_not_found", "Memory changed since cleanup preview.", 409);
    assertMemoryVersion(current, record.version);
  }
  const timestamp = nowIso();
  const records = targets.map(record => ({ ...record, status: "deleted" as const, version: record.version + 1, updated_by: deletedBy, updated_at: timestamp }));
  if (!records.length) return [];
  const principal = memoryPrincipalId() || "";
  const key = (record: MemoryRecord) => memoryDuplicateKey(record, record.scope_kind === "user" && ownsUserMemory(record.scope_id, principal) ? principal : record.scope_id);
  const survivorUpdates = kept.flatMap(record => {
    const source = targets.filter(target => key(target) === key(record)).reduce((source, target) => mergeMemorySources(source, target.source, record.created_at, target.created_at), record.source);
    return source === record.source ? [] : [{ ...record, source, version: record.version + 1, updated_by: deletedBy, updated_at: timestamp }];
  });
  return saveMemoryMutation([...records, ...survivorUpdates], [...records.map(record => ({ event_type: "memory_deleted" as const, workspace_id: record.workspace_id,
    actor: deletedBy, memory_id: record.memory_id, version: record.version, data: { content_sha256: memoryContentDigest(record.content), reason: "memory_cleanup" } })),
    ...survivorUpdates.map(record => ({ event_type: "memory_updated" as const, workspace_id: record.workspace_id, actor: deletedBy, memory_id: record.memory_id,
      version: record.version, data: { content_sha256: memoryContentDigest(record.content), reason: "memory_cleanup_sources_merged" } }))],
  expected.map(record => ({ memory_id: record.memory_id, workspace_id: record.workspace_id, version: record.version }))).filter(record => record.status === "deleted");
}

export function deleteMemory(memoryId: string, deletedBy = actorId("user"), expectedVersion?: unknown): MemoryRecord | null {
  const existing = getMemory(memoryId);
  if (!existing) return null;
  assertMemoryVersion(existing, expectedVersion);
  if (existing.status === "deleted") return existing;
  const deletedRecord: MemoryRecord = {
    ...existing,
    status: "deleted",
    version: existing.version + 1,
    updated_by: deletedBy,
    updated_at: nowIso(),
  };
  const deleted = saveMemoryMutation([deletedRecord], [{
    event_type: "memory_deleted",
    workspace_id: deletedRecord.workspace_id,
    actor: deletedBy,
    memory_id: deletedRecord.memory_id,
    version: deletedRecord.version,
    data: {
      content_sha256: memoryContentDigest(deletedRecord.content),
    },
  }], [{ memory_id: existing.memory_id, workspace_id: existing.workspace_id, version: existing.version }])[0]!;
  return deleted;
}

export function restoreMemory(memoryId: string, restoredBy = actorId("user"), expectedVersion?: unknown): MemoryRecord | null {
  const existing = getMemory(memoryId);
  if (!existing) return null;
  assertMemoryVersion(existing, expectedVersion);
  if (existing.status === "active") return existing;
  const restoredRecord: MemoryRecord = {
    ...existing,
    status: "active",
    expires_at: null,
    valid_until: null,
    version: existing.version + 1,
    updated_by: restoredBy,
    updated_at: nowIso(),
  };
  const restored = saveMemoryMutation([restoredRecord], [{
    event_type: "memory_restored",
    workspace_id: restoredRecord.workspace_id,
    actor: restoredBy,
    memory_id: restoredRecord.memory_id,
    version: restoredRecord.version,
    data: {
      content_sha256: memoryContentDigest(restoredRecord.content),
    },
  }], [{ memory_id: existing.memory_id, workspace_id: existing.workspace_id, version: existing.version }])[0]!;
  return restored;
}

export function expireMemory(memoryId: string, expiredBy = "system:memory-maintenance"): MemoryRecord | null {
  const existing = getMemory(memoryId);
  if (!existing || existing.status !== "active") return existing;
  const expiredRecord: MemoryRecord = {
    ...existing,
    status: "expired",
    version: existing.version + 1,
    updated_by: expiredBy,
    updated_at: nowIso(),
  };
  const expired = saveMemoryMutation([expiredRecord], [{
    event_type: "memory_expired",
    workspace_id: expiredRecord.workspace_id,
    actor: expiredBy,
    memory_id: expiredRecord.memory_id,
    version: expiredRecord.version,
    data: {
      content_sha256: memoryContentDigest(expiredRecord.content),
    },
  }], [{ memory_id: existing.memory_id, workspace_id: existing.workspace_id, version: existing.version }])[0]!;
  return expired;
}

export function createMemoryCandidate(input: {
  operation?: unknown;
  target_memory_id?: unknown;
  proposed_memory?: MemoryProposalInput;
  source?: unknown;
  rationale?: unknown;
  risk?: unknown;
  autonomy_mode?: unknown;
  proposed_by?: string;
}): MemoryCandidateRecord {
  const targetWorkspaceId = workspaceId();
  const timestamp = nowIso();
  const operation = enumValue(input.operation, "operation", MEMORY_CANDIDATE_OPERATIONS, "create");
  const targetMemoryId = optionalText(input.target_memory_id, "target_memory_id", 160);
  if (operation !== "create" && !targetMemoryId) {
    throw new MemoryStoreError("memory_invalid", `target_memory_id is required for ${operation} candidates.`);
  }
  if (targetMemoryId && !getMemory(targetMemoryId)) {
    throw new MemoryStoreError("memory_not_found", "Target memory was not found in this Workspace.", 404);
  }
  if (operation !== "delete" && !input.proposed_memory) {
    throw new MemoryStoreError("memory_invalid", "proposed_memory is required for this candidate operation.");
  }
  const proposedMemory = operation === "delete"
    ? null
    : normalizeProposal(input.proposed_memory || {}, targetWorkspaceId, "inferred");
  const candidateRecord: MemoryCandidateRecord = {
    schema_version: 1,
    candidate_id: `memcand_${randomUUID()}`,
    workspace_id: targetWorkspaceId,
    operation,
    target_memory_id: targetMemoryId,
    proposed_memory: proposedMemory,
    source: normalizeSource(input.source || proposedMemory?.source, "inferred"),
    rationale: optionalText(input.rationale, "rationale", 1_000) || "Proposed as durable memory.",
    risk: enumValue(input.risk, "risk", MEMORY_CANDIDATE_RISKS, "medium"),
    autonomy_mode: enumValue(input.autonomy_mode, "autonomy_mode", AUTOPILOT_MODES, "assisted"),
    status: "pending",
    proposed_by: input.proposed_by || actorId("agent"),
    proposed_at: timestamp,
    resolved_by: null,
    resolved_at: null,
    resolution_note: null,
    committed_memory_id: null,
  };
  return saveCandidateMutation(candidateRecord, {
    event_type: "candidate_proposed",
    workspace_id: candidateRecord.workspace_id,
    actor: candidateRecord.proposed_by,
    candidate_id: candidateRecord.candidate_id,
    data: {
      operation: candidateRecord.operation,
      target_memory_id: candidateRecord.target_memory_id,
      kind: candidateRecord.proposed_memory?.kind ?? null,
      content_sha256: memoryContentDigest(candidateRecord.proposed_memory?.content ?? null),
      risk: candidateRecord.risk,
      autonomy_mode: candidateRecord.autonomy_mode,
    },
  });
}

export function listMemoryCandidates(status: MemoryCandidateRecord["status"] | "all" = "pending"): MemoryCandidateRecord[] {
  const relational = listPrimaryMemoryCandidates(workspaceId(), status);
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(workspaceDir(MEMORY_CANDIDATES_DIR))
    .map((file) => normalizeCandidateRecord(readCandidateFile(file)))
    .filter((record) => record.workspace_id === workspaceId())
    .filter((record) => status === "all" || record.status === status)
    .sort((left, right) => right.proposed_at.localeCompare(left.proposed_at));
}

export function getMemoryCandidate(candidateId: string): MemoryCandidateRecord | null {
  const relational = readPrimaryMemoryCandidate(candidateId, workspaceId());
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const file = candidatePath(candidateId);
  if (!storage.exists(file)) return null;
  const record = normalizeCandidateRecord(readCandidateFile(file));
  return record.workspace_id === workspaceId() ? record : null;
}

export function migratePrivateMemoryRecordsAtRest(targetWorkspaceId = workspaceId()): {
  memories: number;
  candidates: number;
} {
  const storage = getJsonStorageBackend();
  let memories = 0;
  let candidates = 0;
  for (const file of storage.listJsonFiles(workspaceDir(MEMORIES_DIR, targetWorkspaceId))) {
    const decoded = deserializeMemoryRecord(storage.readJson<unknown>(file));
    if (!decoded.legacyPlaintext) continue;
    storage.writeJson(file, serializeMemoryRecord(decoded.record));
    memories += 1;
  }
  for (const file of storage.listJsonFiles(workspaceDir(MEMORY_CANDIDATES_DIR, targetWorkspaceId))) {
    const decoded = deserializeMemoryCandidate(storage.readJson<unknown>(file));
    if (!decoded.legacyPlaintext) continue;
    storage.writeJson(file, serializeMemoryCandidate(decoded.record));
    candidates += 1;
  }
  return { memories, candidates };
}

export function approveMemoryCandidate(
  candidateId: string,
  input: { note?: unknown } = {},
): { candidate: MemoryCandidateRecord; memory: MemoryRecord } | null {
  const note = optionalText(input.note, "note", 500);
  const candidate = getMemoryCandidate(candidateId);
  if (!candidate) return null;
  if (candidate.status !== "pending") {
    throw new MemoryStoreError("memory_candidate_resolved", "Memory candidate has already been resolved.", 409);
  }
  const resolver = actorId("reviewer");
  const previous = candidate.target_memory_id ? getMemory(candidate.target_memory_id) : null;
  if ((candidate.operation === "update" || candidate.operation === "delete") && !previous) {
    throw new MemoryStoreError("memory_not_found", "Target memory was not found in this Workspace.", 404);
  }
  if (candidate.operation === "update" && previous?.status === "deleted") {
    throw new MemoryStoreError("memory_deleted", "Deleted memory cannot be updated.", 409);
  }

  const timestamp = nowIso();
  const proposal = candidate.proposed_memory;
  const records: MemoryRecord[] = [];
  const expectedMemoryVersions: { memory_id: string; workspace_id: string; version: number }[] = [];
  let memory: MemoryRecord;
  const events: import("./memory-lifecycle-events.js").MemoryLifecycleEventInput[] = [];
  if (candidate.operation === "create") {
    if (!proposal) throw new MemoryStoreError("memory_invalid", "proposed_memory is required for create candidates.");
    const superseded = proposal.supersedes_memory_id ? getMemory(proposal.supersedes_memory_id) : null;
    if (proposal.supersedes_memory_id && !superseded) throw new MemoryStoreError("memory_not_found", "Superseded memory was not found in this Workspace.", 404);
    if (superseded && (superseded.status !== "active" || superseded.scope_kind !== proposal.scope_kind || superseded.scope_id !== proposal.scope_id)) {
      throw new MemoryStoreError("memory_invalid", "Superseding memory must replace an active memory in the same scope.", 409);
    }
    memory = {
      schema_version: 1, memory_id: `mem_${randomUUID()}`, workspace_id: candidate.workspace_id,
      ...proposal, status: "active", version: 1, created_by: resolver, created_at: timestamp, updated_by: resolver, updated_at: timestamp,
    };
    records.push(memory);
    events.push({ event_type: "memory_created", workspace_id: memory.workspace_id, actor: resolver, memory_id: memory.memory_id, version: memory.version, data: {
      scope_kind: memory.scope_kind, scope_id: memory.scope_id, kind: memory.kind, content_sha256: memoryContentDigest(memory.content), origin: memory.source.origin, supersedes_memory_id: memory.supersedes_memory_id ?? null,
    } });
    if (superseded) {
      expectedMemoryVersions.push({ memory_id: superseded.memory_id, workspace_id: superseded.workspace_id, version: superseded.version });
      records.push({ ...superseded, status: "superseded", version: superseded.version + 1, updated_by: resolver, updated_at: timestamp });
      events.push({ event_type: "memory_superseded", workspace_id: superseded.workspace_id, actor: resolver, memory_id: superseded.memory_id, version: superseded.version + 1, data: { content_sha256: memoryContentDigest(superseded.content), superseded_by_memory_id: memory.memory_id } });
    }
  } else if (candidate.operation === "update") {
    if (!proposal || !previous) throw new MemoryStoreError("memory_not_found", "Target memory was not found in this Workspace.", 404);
    memory = { ...previous, ...normalizeProposal({ ...proposal, source: proposal.source ?? previous.source }, previous.workspace_id, previous.source.origin), version: previous.version + 1, updated_by: resolver, updated_at: timestamp };
    records.push(memory);
    expectedMemoryVersions.push({ memory_id: previous.memory_id, workspace_id: previous.workspace_id, version: previous.version });
    events.push({ event_type: "memory_updated", workspace_id: memory.workspace_id, actor: resolver, memory_id: memory.memory_id, version: memory.version, data: { kind: memory.kind, content_sha256: memoryContentDigest(memory.content) } });
  } else {
    memory = previous!;
    expectedMemoryVersions.push({ memory_id: previous!.memory_id, workspace_id: previous!.workspace_id, version: previous!.version });
    if (previous!.status !== "deleted") {
      memory = { ...previous!, status: "deleted", version: previous!.version + 1, updated_by: resolver, updated_at: timestamp };
      records.push(memory);
      events.push({ event_type: "memory_deleted", workspace_id: memory.workspace_id, actor: resolver, memory_id: memory.memory_id, version: memory.version, data: { content_sha256: memoryContentDigest(memory.content) } });
    }
  }
  const resolvedRecord: MemoryCandidateRecord = {
    ...candidate, status: "approved", resolved_by: resolver, resolved_at: timestamp, resolution_note: note, committed_memory_id: memory.memory_id,
  };
  const lifecycleEvents = [...events, {
    event_type: "candidate_approved" as const, workspace_id: resolvedRecord.workspace_id, actor: resolver, candidate_id: resolvedRecord.candidate_id, memory_id: memory.memory_id,
    data: { operation: resolvedRecord.operation, committed_memory_id: resolvedRecord.committed_memory_id, content_sha256: memoryContentDigest(memory.content) },
  }].map(createMemoryLifecycleEvent);
  let relational: boolean | undefined;
  try {
    relational = writePrimaryMemoryTransaction({
      records, candidates: [resolvedRecord], events: lifecycleEvents, expectedMemoryVersions,
      pendingCandidate: { candidate_id: candidate.candidate_id, workspace_id: candidate.workspace_id, proposed_at: candidate.proposed_at },
    });
  } catch (error) { rethrowMemoryTransactionConflict(error); }
  if (relational === true) {
    for (const record of records) {
      const file = memoryPath(record.memory_id, record.workspace_id); const data = serializeMemoryRecord(record);
      try { getJsonStorageBackend().writeJson(file, data); } catch (error) { queueMemoryMirrorExport(file, data, error); }
      try { syncMemoryKnowledgeProvider(record); } catch { /* derived index can be rebuilt */ }
    }
    const candidateFile = candidatePath(resolvedRecord.candidate_id, resolvedRecord.workspace_id); const candidateData = serializeMemoryCandidate(resolvedRecord);
    try { getJsonStorageBackend().writeJson(candidateFile, candidateData); } catch (error) { queueMemoryMirrorExport(candidateFile, candidateData, error); }
    for (const event of lifecycleEvents) appendDerivedMemoryLifecycleEvent(event);
    recordMemoryCandidateDecision("approved");
    return { candidate: resolvedRecord, memory };
  }

  // Legacy file-json has no multi-file transaction. Preserve its compatibility path.
  if (candidate.operation === "delete") memory = deleteMemory(candidate.target_memory_id!, resolver)!;
  else if (candidate.operation === "update") memory = updateMemory(candidate.target_memory_id!, candidate.proposed_memory || {}, resolver)!;
  else memory = createMemory(candidate.proposed_memory || {}, { origin: candidate.proposed_memory?.source.origin || "inferred", createdBy: resolver, workspaceId: candidate.workspace_id });
  const resolved = saveCandidateMutation({ ...resolvedRecord, committed_memory_id: memory.memory_id }, {
    event_type: "candidate_approved", workspace_id: candidate.workspace_id, actor: resolver, candidate_id: candidate.candidate_id, memory_id: memory.memory_id,
    data: { operation: candidate.operation, committed_memory_id: memory.memory_id, content_sha256: memoryContentDigest(memory.content) },
  });
  recordMemoryCandidateDecision("approved");
  return { candidate: resolved, memory };
}

export function rejectMemoryCandidate(
  candidateId: string,
  input: { note?: unknown } = {},
): MemoryCandidateRecord | null {
  const note = optionalText(input.note, "note", 500);
  const candidate = getMemoryCandidate(candidateId);
  if (!candidate) return null;
  if (candidate.status !== "pending") {
    throw new MemoryStoreError("memory_candidate_resolved", "Memory candidate has already been resolved.", 409);
  }
  const resolvedRecord: MemoryCandidateRecord = {
    ...candidate,
    status: "rejected",
    resolved_by: actorId("reviewer"),
    resolved_at: nowIso(),
    resolution_note: note,
  };
  const resolved = saveCandidateMutation(resolvedRecord, {
    event_type: "candidate_rejected",
    workspace_id: resolvedRecord.workspace_id,
    actor: resolvedRecord.resolved_by || actorId("reviewer"),
    candidate_id: resolvedRecord.candidate_id,
    data: {
      operation: resolvedRecord.operation,
      target_memory_id: resolvedRecord.target_memory_id,
      resolution_note: resolvedRecord.resolution_note,
    },
  }, true);
  recordMemoryCandidateDecision("rejected");
  return resolved;
}

/** Validate consolidated/proposed memory text with the same limits and secret screen as every write. */
export function assertMemoryContentAcceptable(value: unknown, maxLength = 4_000): string {
  const content = requiredText(value, "content", maxLength);
  ensureNoSecrets(content);
  return content;
}

/**
 * Apply a reviewed consolidation plan in one SQLite CAS: surviving records may
 * gain merged content/provenance, retired records become superseded/expired.
 * Every referenced record must still be active at its planned version.
 */
export function applyMemoryConsolidation(input: {
  survivors: readonly { memory_id: string; version: number; content?: string; absorbs?: readonly string[] }[];
  retire: readonly { memory_id: string; version: number; status: "superseded" | "expired"; superseded_by?: string }[];
}, actor: string): { updated: MemoryRecord[]; retired: MemoryRecord[] } {
  const ids = [...input.survivors, ...input.retire].map((item) => item.memory_id);
  if (new Set(ids).size !== ids.length) throw new MemoryStoreError("memory_invalid", "A memory may appear only once in a consolidation plan.", 409);
  const load = (item: { memory_id: string; version: number }): MemoryRecord => {
    const current = getMemory(item.memory_id);
    if (!current) throw new MemoryStoreError("memory_not_found", "Memory changed since consolidation preview.", 409);
    assertMemoryVersion(current, item.version);
    if (current.status !== "active") throw new MemoryStoreError("memory_invalid", "Only active memories can be consolidated.", 409);
    return current;
  };
  const retireCurrent = new Map(input.retire.map((item) => [item.memory_id, load(item)]));
  const survivorCurrent = input.survivors.map((item) => ({ item, current: load(item) }));
  const timestamp = nowIso();
  const retired = input.retire.map((item) => ({ ...retireCurrent.get(item.memory_id)!, status: item.status,
    version: item.version + 1, updated_by: actor, updated_at: timestamp }));
  const updated: MemoryRecord[] = [];
  for (const { item, current } of survivorCurrent) {
    const content = item.content === undefined ? current.content : assertMemoryContentAcceptable(item.content);
    const source = (item.absorbs || []).reduce((merged, id) => {
      const absorbed = retireCurrent.get(id);
      return absorbed ? mergeMemorySources(merged, absorbed.source, current.created_at, absorbed.created_at) : merged;
    }, current.source);
    if (content === current.content && source === current.source) continue;
    updated.push({ ...current, content, source, version: current.version + 1, updated_by: actor, updated_at: timestamp });
  }
  const supersededBy = new Map(input.retire.map((item) => [item.memory_id, item.superseded_by ?? null]));
  const events = [
    ...retired.map((record) => record.status === "expired"
      ? { event_type: "memory_expired" as const, workspace_id: record.workspace_id, actor, memory_id: record.memory_id, version: record.version,
        data: { content_sha256: memoryContentDigest(record.content), reason: "memory_consolidation" } }
      : { event_type: "memory_superseded" as const, workspace_id: record.workspace_id, actor, memory_id: record.memory_id, version: record.version,
        data: { content_sha256: memoryContentDigest(record.content), superseded_by_memory_id: supersededBy.get(record.memory_id) ?? null, reason: "memory_consolidation" } }),
    ...updated.map((record) => ({ event_type: "memory_updated" as const, workspace_id: record.workspace_id, actor, memory_id: record.memory_id, version: record.version,
      data: { content_sha256: memoryContentDigest(record.content), reason: "memory_consolidation" } })),
  ];
  const expected = [...retireCurrent.values(), ...survivorCurrent.map(({ current }) => current)]
    .map((record) => ({ memory_id: record.memory_id, workspace_id: record.workspace_id, version: record.version }));
  if (!retired.length && !updated.length) return { updated: [], retired: [] };
  const saved = saveMemoryMutation([...retired, ...updated], events, expected);
  return { updated: saved.filter((record) => record.status === "active"), retired: saved.filter((record) => record.status !== "active") };
}
