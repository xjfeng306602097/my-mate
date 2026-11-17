import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../../config.js";
import { openRelationalDatabase, type RelationalDatabase } from "../../db/sqlite-database.js";
import { getJsonStorageBackendKind } from "../../storage-backend.js";
import { deserializeMemoryCandidate, deserializeMemoryRecord, serializeMemoryCandidate, serializeMemoryRecord } from "../../memory-encryption.js";
import type {
  CoreMemorySnapshot, MemoryCandidateRecord, MemoryCollection, MemoryConflictRecord,
  MemoryExternalSource, MemoryLifecycleEvent, MemoryOverlayRecord, MemoryRecommendationFeedback,
  MemoryReviewRecord, MemoryShareGrant, MemorySyncRun, MemoryRecord, TurnMemoryContextSnapshot, MemoryOnboardingRecord, MemoryObservability, MemorySettings,
} from "../../types.js";
import {
  deserializeCoreMemorySnapshot, deserializeMemoryOnboarding, deserializeMemoryOverlay, deserializeTurnMemoryContext,
  serializeCoreMemorySnapshot, serializeMemoryOnboarding, serializeMemoryOverlay, serializeTurnMemoryContext,
} from "../../memory-encryption.js";

type Row = Record<string, unknown>;
const PRIMARY_PHASES = new Set(["relational_primary", "relational_only", "compatibility_removed"]);
// All adapter callbacks are synchronous. Reuse this connection so composed
// operations participate in the same transaction rather than opening a writer.
let activeDatabase: RelationalDatabase | null = null;

function databasePath(): string {
  return path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
}

function row(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try { return JSON.parse(value) as T; } catch { throw new Error("MEMORY_RELATIONAL_JSON_INVALID"); }
}

function isRetiredHistoricalMemoryKey(error: unknown): boolean {
  return error instanceof Error && error.message === "MEMORY_ENCRYPTION_KEY_NOT_FOUND";
}

function readMemoryRowIfDecryptable(value: unknown): MemoryRecord | null {
  try {
    return readMemoryRow(value);
  } catch (error) {
    // A retired test/profile key can make an old private row unrecoverable.
    // The relational-primary list must remain usable for current records, but
    // every other format, identity, or authentication error still fails closed.
    if (isRetiredHistoricalMemoryKey(error)) return null;
    throw error;
  }
}

function assertReady(database: RelationalDatabase): boolean {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domain_cutovers'").get()) return false;
  const cutover = row(database.prepare("SELECT phase, primary_source FROM domain_cutovers WHERE domain='memory'").get());
  if (!cutover || !PRIMARY_PHASES.has(String(cutover.phase))) return false;
  if (cutover.primary_source !== "relational") throw new Error("MEMORY_RELATIONAL_CUTOVER_INCOMPLETE");
  for (const table of ["memories", "memory_versions", "memory_sources", "memory_candidates", "memory_overlays", "memory_collections", "memory_shares", "memory_conflicts", "memory_external_sources", "memory_sync_runs", "memory_sync_items", "memory_lifecycle_events"]) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      throw new Error(`MEMORY_RELATIONAL_CUTOVER_INCOMPLETE:${table}`);
    }
  }
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE migration_id='memory:0005'").get() || !database.prepare("SELECT 1 FROM schema_migrations WHERE migration_id='memory:0008'").get() || !database.prepare("SELECT 1 FROM schema_migrations WHERE migration_id='memory:0011'").get()) {
    throw new Error("MEMORY_RELATIONAL_CUTOVER_INCOMPLETE:memory-schema");
  }
  if (!database.prepare("SELECT 1 FROM data_migration_runs WHERE domain='memory' AND operation='backfill' AND status='completed' LIMIT 1").get()) {
    throw new Error("MEMORY_RELATIONAL_CUTOVER_INCOMPLETE:backfill");
  }
  return true;
}

export function withMemoryRelationalPrimary<T>(operation: (database: RelationalDatabase) => T): T | undefined {
  if (activeDatabase) return operation(activeDatabase);
  if (getJsonStorageBackendKind() !== "sqlite") return undefined;
  const target = databasePath();
  if (!fs.existsSync(target)) return undefined;
  const database = openRelationalDatabase(target);
  try {
    if (!assertReady(database)) return undefined;
    activeDatabase = database;
    return operation(database);
  } finally {
    activeDatabase = null;
    database.close();
  }
}

export function isMemoryRelationalPrimaryAdapterActive(input: { readonly database: RelationalDatabase }): boolean {
  if (getJsonStorageBackendKind() !== "sqlite") return false;
  return ["memories", "memory_versions", "memory_sources", "memory_candidates", "memory_overlays", "memory_collections", "memory_shares", "memory_conflicts", "memory_external_sources", "memory_sync_runs", "memory_sync_items", "memory_lifecycle_events", "memory_settings", "memory_onboardings", "memory_observability", "memory_tier_states", "memory_operation_results", "schema_migrations", "domain_cutovers"]
    .every((table) => Boolean(input.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)));
}

function readMemoryRow(value: unknown): MemoryRecord {
  const source = row(value);
  if (!source) throw new Error("MEMORY_RELATIONAL_ROW_INVALID");
  const persisted: Record<string, unknown> = {
    schema_version: 1,
    memory_id: source.memory_id,
    workspace_id: source.workspace_id,
    scope_kind: source.scope_kind,
    scope_id: source.scope_id,
    kind: source.kind,
    content: source.content,
    confidence: Number(source.confidence),
    importance: Number(source.importance),
    sensitivity: source.sensitivity,
    status: source.status,
    tags: parseJson(source.tags_json, [] as string[]),
    source: parseJson(source.source_json, {}),
    valid_from: source.valid_from ?? null,
    valid_until: source.valid_until ?? null,
    expires_at: source.expires_at ?? null,
    supersedes_memory_id: source.supersedes_memory_id ?? null,
    version: Number(source.current_version),
    created_by: source.created_by,
    created_at: source.created_at,
    updated_by: source.updated_by,
    updated_at: source.updated_at,
  };
  if (source.encrypted_payload_json) persisted.private_payload = parseJson(source.encrypted_payload_json, null);
  return deserializeMemoryRecord(persisted).record;
}

function readCandidateRow(value: unknown): MemoryCandidateRecord {
  const source = row(value);
  if (!source) throw new Error("MEMORY_RELATIONAL_CANDIDATE_ROW_INVALID");
  const proposed = source.proposed_memory_json ? parseJson(source.proposed_memory_json, null) : null;
  const persisted: Record<string, unknown> = {
    schema_version: 1,
    candidate_id: source.candidate_id,
    workspace_id: source.workspace_id,
    operation: source.operation,
    target_memory_id: source.target_memory_id ?? null,
    proposed_memory: proposed,
    source: parseJson(source.source_json, {}),
    rationale: source.rationale,
    risk: source.risk,
    autonomy_mode: source.autonomy_mode,
    status: source.status,
    proposed_by: source.proposed_by,
    proposed_at: source.proposed_at,
    resolved_by: source.resolved_by ?? null,
    resolved_at: source.resolved_at ?? null,
    resolution_note: source.resolution_note ?? null,
    committed_memory_id: source.committed_memory_id ?? null,
  };
  if (source.encrypted_payload_json) persisted.private_payload = parseJson(source.encrypted_payload_json, null);
  return deserializeMemoryCandidate(persisted).record;
}

export function readPrimaryMemory(memoryId: string, workspaceId: string): MemoryRecord | null | undefined {
  return withMemoryRelationalPrimary((database) => {
    const result = database.prepare("SELECT * FROM memories WHERE memory_id=? AND workspace_id=?").get(memoryId, workspaceId);
    return result ? readMemoryRowIfDecryptable(result) : null;
  });
}

// A null workspace is reserved for rebuilding the shared derived index.
export function listPrimaryMemories(workspaceId: string | null, filters: { status?: string; scopeKind?: string; scopeId?: string; kind?: string; query?: string }): MemoryRecord[] | undefined {
  return withMemoryRelationalPrimary((database) => {
    const clauses: string[] = []; const params: unknown[] = [];
    if (workspaceId !== null) { clauses.push("workspace_id=?"); params.push(workspaceId); }
    if (filters.status && filters.status !== "all") { clauses.push("status=?"); params.push(filters.status); }
    else if (!filters.status) { clauses.push("status='active'"); }
    if (filters.scopeKind) { clauses.push("scope_kind=?"); params.push(filters.scopeKind); }
    if (filters.scopeId) { clauses.push("scope_id=?"); params.push(filters.scopeId); }
    if (filters.kind) { clauses.push("kind=?"); params.push(filters.kind); }
    const query = filters.query?.trim().toLowerCase();
    return database.prepare(`SELECT * FROM memories${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC, memory_id DESC`).all(...params)
      .flatMap((value) => {
        const record = readMemoryRowIfDecryptable(value);
        return record && (!query || record.content.toLowerCase().includes(query) || record.tags.some((tag) => tag.includes(query))) ? [record] : [];
      });
  });
}

function writeMemoryRow(database: RelationalDatabase, record: MemoryRecord): void {
    const persisted = serializeMemoryRecord(record) as unknown as Record<string, unknown>;
    const privatePayload = persisted.private_payload ? JSON.stringify(persisted.private_payload) : null;
    database.prepare(`INSERT INTO memories(memory_id,workspace_id,scope_kind,scope_id,kind,content,confidence,importance,sensitivity,status,tags_json,current_version,created_by,created_at,updated_by,updated_at,valid_from,valid_until,expires_at,supersedes_memory_id,encrypted_payload_json,source_json,metadata_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET
      workspace_id=excluded.workspace_id,scope_kind=excluded.scope_kind,scope_id=excluded.scope_id,kind=excluded.kind,content=excluded.content,confidence=excluded.confidence,importance=excluded.importance,sensitivity=excluded.sensitivity,status=excluded.status,tags_json=excluded.tags_json,current_version=excluded.current_version,updated_by=excluded.updated_by,updated_at=excluded.updated_at,valid_from=excluded.valid_from,valid_until=excluded.valid_until,expires_at=excluded.expires_at,supersedes_memory_id=excluded.supersedes_memory_id,encrypted_payload_json=excluded.encrypted_payload_json,source_json=excluded.source_json`)
      .run(record.memory_id, record.workspace_id, record.scope_kind, record.scope_id, record.kind, persisted.content, record.confidence, record.importance, record.sensitivity, record.status, JSON.stringify(persisted.tags || []), record.version, record.created_by, record.created_at, record.updated_by, record.updated_at, record.valid_from, record.valid_until, record.expires_at, record.supersedes_memory_id, privatePayload, JSON.stringify(record.source), "{}");
    database.prepare(`INSERT OR REPLACE INTO memory_versions(memory_id,version,workspace_id,content,confidence,importance,sensitivity,status,tags_json,valid_from,valid_until,expires_at,supersedes_memory_id,created_by,created_at,encrypted_payload_json,source_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.memory_id, record.version, record.workspace_id, persisted.content, record.confidence, record.importance, record.sensitivity, record.status, JSON.stringify(persisted.tags || []), record.valid_from, record.valid_until, record.expires_at, record.supersedes_memory_id, record.created_by, record.created_at, privatePayload, JSON.stringify(record.source));
    database.prepare("DELETE FROM memory_sources WHERE memory_id=? AND memory_version=?").run(record.memory_id, record.version);
    database.prepare("INSERT INTO memory_sources(memory_id,memory_version,source_ordinal,origin,session_id,action_id,provider_id,note,message_ids_json) VALUES(?,?,?,?,?,?,?,?,?)").run(record.memory_id, record.version, 0, record.source.origin, record.source.session_id, record.source.action_id, record.source.provider_id, record.source.note, JSON.stringify(record.source.message_ids));
}

function writeCandidateRow(database: RelationalDatabase, record: MemoryCandidateRecord): void {
    const persisted = serializeMemoryCandidate(record) as unknown as Record<string, unknown>;
    const proposed = persisted.proposed_memory && typeof persisted.proposed_memory === "object" ? persisted.proposed_memory : null;
    database.prepare(`INSERT INTO memory_candidates(candidate_id,workspace_id,operation,target_memory_id,proposed_memory_json,proposed_scope_kind,proposed_scope_id,proposed_kind,proposed_content,proposed_sensitivity,proposed_version,source_json,rationale,risk,autonomy_mode,status,proposed_by,proposed_at,resolved_by,resolved_at,resolution_note,committed_memory_id,encrypted_payload_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(candidate_id) DO UPDATE SET
      operation=excluded.operation,target_memory_id=excluded.target_memory_id,proposed_memory_json=excluded.proposed_memory_json,proposed_content=excluded.proposed_content,status=excluded.status,resolved_by=excluded.resolved_by,resolved_at=excluded.resolved_at,resolution_note=excluded.resolution_note,committed_memory_id=excluded.committed_memory_id,encrypted_payload_json=excluded.encrypted_payload_json`)
      .run(record.candidate_id, record.workspace_id, record.operation, record.target_memory_id, proposed ? JSON.stringify(proposed) : null, proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).scope_kind : null, proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).scope_id : null, proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).kind : null, persisted.proposed_memory === null ? "[encrypted]" : proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).content : null, proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).sensitivity : null, proposed && typeof proposed === "object" ? (proposed as Record<string, unknown>).version || null : null, JSON.stringify(record.source), record.rationale, record.risk, record.autonomy_mode, record.status, record.proposed_by, record.proposed_at, record.resolved_by, record.resolved_at, record.resolution_note, record.committed_memory_id, persisted.private_payload ? JSON.stringify(persisted.private_payload) : null);
}

/** Commit canonical Memory aggregates and lifecycle evidence in one SQLite transaction. */
export function writePrimaryMemoryTransaction(input: {
  records?: readonly MemoryRecord[];
  candidates?: readonly MemoryCandidateRecord[];
  events?: readonly MemoryLifecycleEvent[];
  expectedMemoryVersions?: readonly { memory_id: string; workspace_id: string; version: number }[];
  pendingCandidate?: { candidate_id: string; workspace_id: string; proposed_at: string };
}): boolean | undefined {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    const pendingCandidate = input.pendingCandidate;
    if (pendingCandidate) {
      database.prepare("UPDATE memory_candidates SET status=status WHERE candidate_id=? AND workspace_id=? AND status='pending' AND proposed_at=?")
        .run(pendingCandidate.candidate_id, pendingCandidate.workspace_id, pendingCandidate.proposed_at);
      const changes = row(database.prepare("SELECT changes() AS count").get());
      if (Number(changes?.count || 0) !== 1) throw new Error("MEMORY_CANDIDATE_CONFLICT");
    }
    for (const expected of input.expectedMemoryVersions || []) {
      const current = row(database.prepare("SELECT current_version FROM memories WHERE memory_id=? AND workspace_id=?").get(expected.memory_id, expected.workspace_id));
      if (!current || Number(current.current_version) !== expected.version) throw new Error("MEMORY_VERSION_CONFLICT");
    }
    for (const record of input.records || []) writeMemoryRow(database, record);
    for (const candidate of input.candidates || []) writeCandidateRow(database, candidate);
    for (const event of input.events || []) {
      // Atomic callers must observe evidence failures; INSERT OR IGNORE would
      // silently commit a fact without its lifecycle event.
      database.prepare("INSERT INTO memory_lifecycle_events(event_id,event_type,workspace_id,at,actor,memory_id,candidate_id,memory_version,data_json) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(event.event_id, event.event_type, event.workspace_id, event.at, event.actor, event.memory_id, event.candidate_id, event.version, JSON.stringify(event.data));
    }
    return true;
  }));
}

export function writePrimaryMemory(record: MemoryRecord): boolean {
  return writePrimaryMemoryTransaction({ records: [record] }) === true;
}

export function writePrimaryMemoryCandidate(record: MemoryCandidateRecord): boolean {
  return writePrimaryMemoryTransaction({ candidates: [record] }) === true;
}

export function listPrimaryMemoryCandidates(workspaceId: string, status: string): MemoryCandidateRecord[] | undefined {
  return withMemoryRelationalPrimary((database) => database.prepare("SELECT * FROM memory_candidates WHERE workspace_id=? AND (?='all' OR status=?) ORDER BY proposed_at DESC, candidate_id DESC").all(workspaceId, status, status).map(readCandidateRow));
}

export function readPrimaryMemoryCandidate(candidateId: string, workspaceId: string): MemoryCandidateRecord | null | undefined {
  return withMemoryRelationalPrimary((database) => {
    const result = database.prepare("SELECT * FROM memory_candidates WHERE candidate_id=? AND workspace_id=?").get(candidateId, workspaceId);
    return result ? readCandidateRow(result) : null;
  });
}

function tableRows<T>(sql: string, params: readonly unknown[], mapper: (row: Row) => T): T[] | undefined {
  return withMemoryRelationalPrimary((database) => database.prepare(sql).all(...params).map((value) => mapper(value as Row)));
}

function tableRow<T>(sql: string, params: readonly unknown[], mapper: (row: Row) => T): T | null | undefined {
  return withMemoryRelationalPrimary((database) => {
    const result = database.prepare(sql).get(...params);
    return result ? mapper(result as Row) : null;
  });
}

function writeRows(operation: (database: RelationalDatabase) => void): boolean {
  return withMemoryRelationalPrimary((database) => { database.transaction(() => operation(database)); return true; }) === true;
}

function encodedSnapshot(snapshot: CoreMemorySnapshot): Record<string, unknown> {
  const persisted = serializeCoreMemorySnapshot(snapshot) as unknown as Record<string, unknown>;
  return { encrypted: persisted.private_snapshot ? JSON.stringify(persisted.private_snapshot) : null, persisted };
}

function snapshotFromRows(header: Row, entries: readonly Row[]): CoreMemorySnapshot {
  const encrypted = header.encrypted_payload_json ? { schema_version: 1, snapshot_id: header.snapshot_id, session_id: header.session_id, workspace_id: header.workspace_id, private_snapshot: parseJson(header.encrypted_payload_json, {}) } : null;
  if (encrypted) return deserializeCoreMemorySnapshot(encrypted).snapshot;
  const toEntry = (entry: Row) => ({ memory_id: String(entry.memory_id), memory_version: Number(entry.memory_version), scope_kind: entry.scope_kind, scope_id: entry.scope_id, kind: entry.kind, content: entry.content, confidence: Number(entry.confidence), importance: Number(entry.importance), sensitivity: entry.sensitivity, tags: parseJson(entry.tags_json, [] as string[]), source: parseJson(entry.source_json, {}), updated_at: entry.updated_at });
  const regular = entries.filter((entry) => Number(entry.is_project_entry) === 0).map(toEntry) as CoreMemorySnapshot["entries"];
  const project = entries.filter((entry) => Number(entry.is_project_entry) === 1).map(toEntry) as CoreMemorySnapshot["project_entries"];
  return { schema_version: 1, snapshot_id: String(header.snapshot_id), session_id: String(header.session_id), workspace_id: String(header.workspace_id), owner_principal_id: String(header.owner_principal_id), entries: regular, project_entries: project, memory_versions: Object.fromEntries([...regular, ...project].map((entry) => [entry.memory_id, entry.memory_version])), character_budget: Number(header.character_budget), estimated_token_budget: Number(header.estimated_token_budget), digest: String(header.digest), created_at: String(header.created_at), project_binding: header.project_binding_json ? parseJson(header.project_binding_json, null) : null };
}

export function readPrimaryCoreMemorySnapshot(workspaceId: string, sessionId: string): CoreMemorySnapshot | null | undefined {
  return withMemoryRelationalPrimary((database) => {
    const header = row(database.prepare("SELECT * FROM memory_snapshots WHERE workspace_id=? AND session_id=? ORDER BY created_at DESC LIMIT 1").get(workspaceId, sessionId));
    if (!header) return null;
    return snapshotFromRows(header, database.prepare("SELECT * FROM memory_snapshot_items WHERE snapshot_id=? ORDER BY ordinal").all(header.snapshot_id).map((value) => value as Row));
  });
}

export function listAllPrimaryCoreMemorySnapshots(workspaceId: string): CoreMemorySnapshot[] | undefined {
  return withMemoryRelationalPrimary((database) => database.prepare("SELECT * FROM memory_snapshots WHERE workspace_id=?").all(workspaceId).map((value) => {
    const header = value as Row;
    return snapshotFromRows(header, database.prepare("SELECT * FROM memory_snapshot_items WHERE snapshot_id=? ORDER BY ordinal").all(header.snapshot_id) as Row[]);
  }));
}

export function writePrimaryCoreMemorySnapshot(snapshot: CoreMemorySnapshot): boolean {
  return writeRows((database) => {
    const encoded = encodedSnapshot(snapshot);
    database.prepare("INSERT INTO memory_snapshots(snapshot_id,workspace_id,session_id,owner_principal_id,character_budget,estimated_token_budget,digest,created_at,project_binding_json,source_json,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET digest=excluded.digest,project_binding_json=excluded.project_binding_json,encrypted_payload_json=excluded.encrypted_payload_json")
      .run(snapshot.snapshot_id, snapshot.workspace_id, snapshot.session_id, snapshot.owner_principal_id, snapshot.character_budget, snapshot.estimated_token_budget, snapshot.digest, snapshot.created_at, snapshot.project_binding ? JSON.stringify(snapshot.project_binding) : null, "{}", encoded.encrypted);
    database.prepare("DELETE FROM memory_snapshot_items WHERE snapshot_id=?").run(snapshot.snapshot_id);
    if (encoded.encrypted) return;
    let ordinal = 0;
    for (const [entry, project] of [...snapshot.entries.map((value) => [value, false] as const), ...snapshot.project_entries.map((value) => [value, true] as const)]) {
      database.prepare("INSERT INTO memory_snapshot_items(snapshot_id,ordinal,memory_id,memory_version,scope_kind,scope_id,kind,content,sensitivity,tags_json,source_json,updated_at,is_project_entry) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(snapshot.snapshot_id, ordinal++, entry.memory_id, entry.memory_version, entry.scope_kind, entry.scope_id, entry.kind, entry.content, entry.sensitivity, JSON.stringify(entry.tags), JSON.stringify(entry.source), entry.updated_at, project ? 1 : 0);
    }
  });
}

function contextFromRows(header: Row, entries: readonly Row[]): TurnMemoryContextSnapshot {
  const encrypted = header.encrypted_payload_json ? { schema_version: 1, context_id: header.context_id, session_id: header.session_id, workspace_id: header.workspace_id, private_context: parseJson(header.encrypted_payload_json, {}) } : null;
  if (encrypted) return deserializeTurnMemoryContext(encrypted).snapshot;
  return { schema_version: 1, context_id: String(header.context_id), workspace_id: String(header.workspace_id), session_id: String(header.session_id), source_user_message_id: String(header.source_user_message_id), provider_connection_id: header.provider_connection_id ? String(header.provider_connection_id) : null, model: header.model ? String(header.model) : null, entries: entries.map((entry) => ({ memory_id: String(entry.memory_id), memory_version: Number(entry.memory_version), source: entry.source, scope_kind: entry.scope_kind, scope_id: entry.scope_id, kind: entry.kind, sensitivity: entry.sensitivity, content: entry.content, content_digest: entry.content_digest })) as TurnMemoryContextSnapshot["entries"], character_count: Number(header.character_count), prompt_digest: String(header.prompt_digest), created_at: String(header.created_at) };
}

export function listPrimaryTurnMemoryContexts(workspaceId: string, sessionId: string): TurnMemoryContextSnapshot[] | undefined {
  return withMemoryRelationalPrimary((database) => database.prepare("SELECT * FROM memory_turn_contexts WHERE workspace_id=? AND session_id=? ORDER BY created_at DESC").all(workspaceId, sessionId).map((value) => { const header = value as Row; return contextFromRows(header, database.prepare("SELECT * FROM memory_turn_context_items WHERE context_id=? ORDER BY ordinal").all(header.context_id).map((item) => item as Row)); }));
}
export function listAllPrimaryTurnMemoryContexts(workspaceId: string): TurnMemoryContextSnapshot[] | undefined {
  return withMemoryRelationalPrimary((database) => database.prepare("SELECT * FROM memory_turn_contexts WHERE workspace_id=? ORDER BY created_at DESC").all(workspaceId).map((value) => { const header = value as Row; return contextFromRows(header, database.prepare("SELECT * FROM memory_turn_context_items WHERE context_id=? ORDER BY ordinal").all(header.context_id).map((item) => item as Row)); }));
}

export function writePrimaryTurnMemoryContext(snapshot: TurnMemoryContextSnapshot): boolean {
  return writeRows((database) => {
    const persisted = serializeTurnMemoryContext(snapshot) as unknown as Record<string, unknown>; const encrypted = persisted.private_context ? JSON.stringify(persisted.private_context) : null;
    database.prepare("INSERT INTO memory_turn_contexts(context_id,workspace_id,session_id,source_user_message_id,provider_connection_id,model,character_count,prompt_digest,created_at,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(context_id) DO UPDATE SET prompt_digest=excluded.prompt_digest,encrypted_payload_json=excluded.encrypted_payload_json").run(snapshot.context_id, snapshot.workspace_id, snapshot.session_id, snapshot.source_user_message_id, snapshot.provider_connection_id, snapshot.model, snapshot.character_count, snapshot.prompt_digest, snapshot.created_at, encrypted);
    database.prepare("DELETE FROM memory_turn_context_items WHERE context_id=?").run(snapshot.context_id);
    if (encrypted) return;
    snapshot.entries.forEach((entry, ordinal) => database.prepare("INSERT INTO memory_turn_context_items(context_id,ordinal,memory_id,memory_version,source,scope_kind,scope_id,kind,sensitivity,content,content_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(snapshot.context_id, ordinal, entry.memory_id, entry.memory_version, entry.source, entry.scope_kind, entry.scope_id, entry.kind, entry.sensitivity, entry.content, entry.content_digest));
  });
}

function overlayFromRow(source: Row): MemoryOverlayRecord {
  const encrypted = source.encrypted_payload_json ? { schema_version: 1, overlay_id: source.overlay_id, session_id: source.session_id, workspace_id: source.workspace_id, private_overlay: parseJson(source.encrypted_payload_json, {}) } : null;
  if (encrypted) return deserializeMemoryOverlay(encrypted).overlay;
  return { schema_version: 1, overlay_id: String(source.overlay_id), workspace_id: String(source.workspace_id), session_id: String(source.session_id), memory_id: String(source.memory_id), memory_version: Number(source.memory_version), mode: source.mode as MemoryOverlayRecord["mode"], status: source.status as MemoryOverlayRecord["status"], entry: { memory_id: String(source.memory_id), memory_version: Number(source.memory_version), scope_kind: source.scope_kind as MemoryOverlayRecord["entry"]["scope_kind"], scope_id: String(source.scope_id), kind: source.kind as MemoryOverlayRecord["entry"]["kind"], sensitivity: source.sensitivity as MemoryOverlayRecord["entry"]["sensitivity"], content: String(source.content), content_digest: String(source.content_digest) }, created_by: String(source.created_by), created_at: String(source.created_at), consumed_context_id: source.consumed_context_id ? String(source.consumed_context_id) : null, consumed_at: source.consumed_at ? String(source.consumed_at) : null, revoked_at: source.revoked_at ? String(source.revoked_at) : null };
}

export function listPrimaryMemoryOverlays(workspaceId: string, sessionId: string): MemoryOverlayRecord[] | undefined { return tableRows("SELECT * FROM memory_overlays WHERE workspace_id=? AND session_id=? ORDER BY created_at DESC", [workspaceId, sessionId], overlayFromRow); }
export function listAllPrimaryMemoryOverlays(workspaceId: string): MemoryOverlayRecord[] | undefined { return tableRows("SELECT * FROM memory_overlays WHERE workspace_id=? ORDER BY created_at DESC", [workspaceId], overlayFromRow); }
export function writePrimaryMemoryOverlay(record: MemoryOverlayRecord): boolean { return writeRows((database) => { const persisted = serializeMemoryOverlay(record) as unknown as Record<string, unknown>; const encrypted = persisted.private_overlay ? JSON.stringify(persisted.private_overlay) : null; database.prepare("INSERT INTO memory_overlays(overlay_id,workspace_id,session_id,memory_id,memory_version,mode,status,scope_kind,scope_id,kind,sensitivity,content,content_digest,created_by,created_at,consumed_context_id,consumed_at,revoked_at,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(overlay_id) DO UPDATE SET status=excluded.status,consumed_context_id=excluded.consumed_context_id,consumed_at=excluded.consumed_at,revoked_at=excluded.revoked_at,encrypted_payload_json=excluded.encrypted_payload_json").run(record.overlay_id, record.workspace_id, record.session_id, record.memory_id, record.memory_version, record.mode, record.status, record.entry.scope_kind, record.entry.scope_id, record.entry.kind, record.entry.sensitivity, encrypted ? "[encrypted]" : record.entry.content, record.entry.content_digest, record.created_by, record.created_at, record.consumed_context_id, record.consumed_at, record.revoked_at, encrypted); }); }

export function listPrimaryMemoryFeedback(workspaceId: string, sessionId?: string): MemoryRecommendationFeedback[] | undefined { return tableRows(`SELECT * FROM memory_feedback WHERE workspace_id=?${sessionId ? " AND session_id=?" : ""} ORDER BY created_at DESC`, sessionId ? [workspaceId, sessionId] : [workspaceId], (value) => ({ schema_version: 1, feedback_id: String(value.feedback_id), recommendation_id: String(value.recommendation_id), workspace_id: String(value.workspace_id), session_id: String(value.session_id), memory_id: String(value.memory_id), memory_version: Number(value.memory_version), action: value.action as MemoryRecommendationFeedback["action"], reason_code: value.reason_code as MemoryRecommendationFeedback["reason_code"], actor_id: String(value.actor_id), created_at: String(value.created_at) })); }
export function writePrimaryMemoryFeedback(record: MemoryRecommendationFeedback): boolean { return writeRows((database) => database.prepare("INSERT OR REPLACE INTO memory_feedback(feedback_id,recommendation_id,workspace_id,session_id,memory_id,memory_version,action,reason_code,actor_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(record.feedback_id, record.recommendation_id, record.workspace_id, record.session_id, record.memory_id, record.memory_version, record.action, record.reason_code, record.actor_id, record.created_at)); }

function reviewFromRows(value: Row, candidates: readonly Row[], commits: readonly Row[]): MemoryReviewRecord { return { schema_version: 1, workspace_id: String(value.workspace_id), session_id: String(value.session_id), message_digest: String(value.message_digest), status: value.status as MemoryReviewRecord["status"], reviewed_message_ids: parseJson(value.reviewed_message_ids_json, [] as string[]), candidate_ids: candidates.map((item) => String(item.candidate_id)), committed_memory_ids: commits.map((item) => String(item.memory_id)), extractor: value.extractor as MemoryReviewRecord["extractor"], provider_connection_id: value.provider_connection_id ? String(value.provider_connection_id) : null, proposed_operations: parseJson(value.proposed_operations_json, { create: 0, update: 0, supersede: 0, delete: 0 }), reason: value.reason ? String(value.reason) : null, reviewed_at: String(value.reviewed_at), trigger: value.trigger as MemoryReviewRecord["trigger"], trigger_id: value.trigger_id ? String(value.trigger_id) : undefined }; }
export function readPrimaryMemoryReview(workspaceId: string, sessionId: string, messageDigest: string): MemoryReviewRecord | null | undefined { return withMemoryRelationalPrimary((database) => { const value = row(database.prepare("SELECT * FROM memory_reviews WHERE workspace_id=? AND session_id=? AND message_digest=?").get(workspaceId, sessionId, messageDigest)); return value ? reviewFromRows(value, database.prepare("SELECT candidate_id FROM memory_review_candidates WHERE review_id=?").all(value.review_id).map((item) => item as Row), database.prepare("SELECT memory_id FROM memory_review_commits WHERE review_id=?").all(value.review_id).map((item) => item as Row)) : null; }); }
export function listPrimaryMemoryReviews(workspaceId: string, sessionId: string): MemoryReviewRecord[] | undefined { return withMemoryRelationalPrimary((database) => database.prepare("SELECT * FROM memory_reviews WHERE workspace_id=? AND session_id=? ORDER BY reviewed_at DESC").all(workspaceId, sessionId).map((item) => { const value = item as Row; return reviewFromRows(value, database.prepare("SELECT candidate_id FROM memory_review_candidates WHERE review_id=?").all(value.review_id).map((candidate) => candidate as Row), database.prepare("SELECT memory_id FROM memory_review_commits WHERE review_id=?").all(value.review_id).map((commit) => commit as Row)); })); }
export function writePrimaryMemoryReview(record: MemoryReviewRecord): boolean { return writeRows((database) => { const reviewId = `${record.workspace_id}:${record.session_id}:${record.message_digest}`; database.prepare("INSERT INTO memory_reviews(workspace_id,review_id,session_id,message_digest,status,reviewed_message_ids_json,extractor,provider_connection_id,proposed_operations_json,reason,reviewed_at,trigger,trigger_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(review_id) DO UPDATE SET status=excluded.status,proposed_operations_json=excluded.proposed_operations_json,reason=excluded.reason,reviewed_at=excluded.reviewed_at,trigger=excluded.trigger,trigger_id=excluded.trigger_id").run(record.workspace_id, reviewId, record.session_id, record.message_digest, record.status, JSON.stringify(record.reviewed_message_ids), record.extractor, record.provider_connection_id, JSON.stringify(record.proposed_operations), record.reason, record.reviewed_at, record.trigger || null, record.trigger_id || null); database.prepare("DELETE FROM memory_review_candidates WHERE review_id=?").run(reviewId); database.prepare("DELETE FROM memory_review_commits WHERE review_id=?").run(reviewId); for (const candidateId of record.candidate_ids) database.prepare("INSERT OR IGNORE INTO memory_review_candidates(review_id,candidate_id) VALUES(?,?)").run(reviewId, candidateId); for (const memoryId of record.committed_memory_ids) database.prepare("INSERT OR IGNORE INTO memory_review_commits(review_id,memory_id) VALUES(?,?)").run(reviewId, memoryId); }); }

function collectionFromRows(source: Row, members: readonly Row[]): MemoryCollection { return { schema_version: 1, collection_id: String(source.collection_id), kind: source.kind as MemoryCollection["kind"], name: String(source.name), owner_workspace_id: String(source.owner_workspace_id), member_workspace_ids: members.map((item) => String(item.workspace_id)), status: source.status as MemoryCollection["status"], created_by: String(source.created_by), created_at: String(source.created_at), updated_at: String(source.updated_at) }; }
export function readPrimaryMemoryCollection(collectionId: string): MemoryCollection | null | undefined { return withMemoryRelationalPrimary((database) => { const source = row(database.prepare("SELECT * FROM memory_collections WHERE collection_id=?").get(collectionId)); return source ? collectionFromRows(source, database.prepare("SELECT workspace_id FROM memory_collection_items WHERE collection_id=? ORDER BY workspace_id").all(collectionId).map((value) => value as Row)) : null; }); }
export function listPrimaryMemoryCollections(workspaceId: string): MemoryCollection[] | undefined { return withMemoryRelationalPrimary((database) => database.prepare("SELECT c.* FROM memory_collections c JOIN memory_collection_items i ON i.collection_id=c.collection_id WHERE i.workspace_id=? ORDER BY c.name").all(workspaceId).map((value) => { const source = value as Row; return collectionFromRows(source, database.prepare("SELECT workspace_id FROM memory_collection_items WHERE collection_id=? ORDER BY workspace_id").all(source.collection_id).map((item) => item as Row)); })); }
export function writePrimaryMemoryCollection(record: MemoryCollection): boolean { return writeRows((database) => { database.prepare("INSERT INTO memory_collections(collection_id,kind,name,owner_workspace_id,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(collection_id) DO UPDATE SET name=excluded.name,status=excluded.status,updated_at=excluded.updated_at").run(record.collection_id, record.kind, record.name, record.owner_workspace_id, record.status, record.created_by, record.created_at, record.updated_at); database.prepare("DELETE FROM memory_collection_items WHERE collection_id=?").run(record.collection_id); for (const workspaceId of [...new Set(record.member_workspace_ids)]) database.prepare("INSERT INTO memory_collection_items(collection_id,workspace_id) VALUES(?,?)").run(record.collection_id, workspaceId); }); }

function shareFromRows(source: Row, targets: readonly Row[]): MemoryShareGrant { return { schema_version: 1, share_id: String(source.share_id), collection_id: String(source.collection_id), source_workspace_id: String(source.source_workspace_id), source_memory_id: String(source.source_memory_id), source_memory_version: Number(source.source_memory_version), target_workspace_ids: targets.map((item) => String(item.workspace_id)), mode: source.mode as MemoryShareGrant["mode"], version_policy: source.version_policy as MemoryShareGrant["version_policy"], status: source.status as MemoryShareGrant["status"], published_content: String(source.published_content), published_digest: String(source.published_digest), created_by: String(source.created_by), created_at: String(source.created_at), updated_at: String(source.updated_at), revoked_at: source.revoked_at ? String(source.revoked_at) : null }; }
export function listPrimaryMemoryShares(workspaceId: string, includeAll = false): MemoryShareGrant[] | undefined { return withMemoryRelationalPrimary((database) => { const rows = includeAll ? database.prepare("SELECT * FROM memory_shares ORDER BY updated_at DESC").all() : database.prepare("SELECT DISTINCT s.* FROM memory_shares s LEFT JOIN memory_share_targets t ON t.share_id=s.share_id WHERE s.source_workspace_id=? OR t.workspace_id=? ORDER BY s.updated_at DESC").all(workspaceId, workspaceId); return rows.map((value) => { const source = value as Row; return shareFromRows(source, database.prepare("SELECT workspace_id FROM memory_share_targets WHERE share_id=? ORDER BY workspace_id").all(source.share_id).map((item) => item as Row)); }); }); }
export function readPrimaryMemoryShare(shareId: string): MemoryShareGrant | null | undefined { return withMemoryRelationalPrimary((database) => { const source = row(database.prepare("SELECT * FROM memory_shares WHERE share_id=?").get(shareId)); return source ? shareFromRows(source, database.prepare("SELECT workspace_id FROM memory_share_targets WHERE share_id=? ORDER BY workspace_id").all(shareId).map((item) => item as Row)) : null; }); }
export function writePrimaryMemoryShare(record: MemoryShareGrant): boolean { return writeRows((database) => { database.prepare("INSERT INTO memory_shares(share_id,collection_id,source_workspace_id,source_memory_id,source_memory_version,mode,version_policy,status,published_content,published_digest,created_by,created_at,updated_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(share_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,revoked_at=excluded.revoked_at,published_content=excluded.published_content,published_digest=excluded.published_digest").run(record.share_id, record.collection_id, record.source_workspace_id, record.source_memory_id, record.source_memory_version, record.mode, record.version_policy, record.status, record.published_content, record.published_digest, record.created_by, record.created_at, record.updated_at, record.revoked_at); database.prepare("DELETE FROM memory_share_targets WHERE share_id=?").run(record.share_id); for (const workspaceId of [...new Set(record.target_workspace_ids)]) database.prepare("INSERT INTO memory_share_targets(share_id,workspace_id) VALUES(?,?)").run(record.share_id, workspaceId); }); }

function conflictFromRow(value: Row): MemoryConflictRecord { return { schema_version: 1, conflict_id: String(value.conflict_id), workspace_id: String(value.workspace_id), kind: value.kind as MemoryConflictRecord["kind"], status: value.status as MemoryConflictRecord["status"], target_memory_id: String(value.target_memory_id), share_id: value.share_id ? String(value.share_id) : null, source_id: value.source_id ? String(value.source_id) : null, external_id: value.external_id ? String(value.external_id) : null, external_version: value.external_version ? String(value.external_version) : null, base_memory_version: Number(value.base_memory_version), current_content: String(value.current_content), proposed_content: String(value.proposed_content), proposed_deleted: Boolean(value.proposed_deleted), proposed_kind: value.proposed_kind as MemoryConflictRecord["proposed_kind"], proposed_tags: parseJson(value.proposed_tags_json, [] as string[]), proposed_by: String(value.proposed_by), resolution: value.resolution as MemoryConflictRecord["resolution"], resolved_memory_version: value.resolved_memory_version === null ? null : Number(value.resolved_memory_version), resolved_by: value.resolved_by ? String(value.resolved_by) : null, resolved_at: value.resolved_at ? String(value.resolved_at) : null, created_at: String(value.created_at) }; }
export function listPrimaryMemoryConflicts(workspaceId: string): MemoryConflictRecord[] | undefined { return tableRows("SELECT * FROM memory_conflicts WHERE workspace_id=? ORDER BY created_at DESC", [workspaceId], conflictFromRow); }
export function readPrimaryMemoryConflict(conflictId: string): MemoryConflictRecord | null | undefined { return tableRow("SELECT * FROM memory_conflicts WHERE conflict_id=?", [conflictId], conflictFromRow); }
export function writePrimaryMemoryConflict(record: MemoryConflictRecord): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_conflicts(conflict_id,workspace_id,kind,status,target_memory_id,share_id,source_id,external_id,external_version,base_memory_version,current_content,proposed_content,proposed_deleted,proposed_kind,proposed_tags_json,proposed_by,resolution,resolved_memory_version,resolved_by,resolved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(conflict_id) DO UPDATE SET status=excluded.status,resolution=excluded.resolution,resolved_memory_version=excluded.resolved_memory_version,resolved_by=excluded.resolved_by,resolved_at=excluded.resolved_at").run(record.conflict_id, record.workspace_id, record.kind, record.status, record.target_memory_id, record.share_id, record.source_id, record.external_id, record.external_version, record.base_memory_version, record.current_content, record.proposed_content, record.proposed_deleted ? 1 : 0, record.proposed_kind, JSON.stringify(record.proposed_tags), record.proposed_by, record.resolution, record.resolved_memory_version, record.resolved_by, record.resolved_at, record.created_at)); }

function sourceFromRow(value: Row): MemoryExternalSource { return { schema_version: 1, source_id: String(value.source_id), workspace_id: String(value.workspace_id), name: String(value.name), provider: value.provider as MemoryExternalSource["provider"], server_id: value.server_id ? String(value.server_id) : null, tool_name: value.tool_name ? String(value.tool_name) : null, tool_arguments: parseJson(value.tool_arguments_json, {}), collection_id: value.collection_id ? String(value.collection_id) : null, status: value.status as MemoryExternalSource["status"], last_cursor: value.last_cursor ? String(value.last_cursor) : null, last_sync_at: value.last_sync_at ? String(value.last_sync_at) : null, last_error: value.last_error ? String(value.last_error) : null, created_by: String(value.created_by), created_at: String(value.created_at), updated_at: String(value.updated_at) }; }
export function listPrimaryMemoryExternalSources(workspaceId: string): MemoryExternalSource[] | undefined { return tableRows("SELECT * FROM memory_external_sources WHERE workspace_id=? ORDER BY name", [workspaceId], sourceFromRow); }
export function readPrimaryMemoryExternalSource(sourceId: string, workspaceId: string): MemoryExternalSource | null | undefined { return tableRow("SELECT * FROM memory_external_sources WHERE source_id=? AND workspace_id=?", [sourceId, workspaceId], sourceFromRow); }
export function writePrimaryMemoryExternalSource(record: MemoryExternalSource): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_external_sources(source_id,workspace_id,name,provider,server_id,tool_name,tool_arguments_json,collection_id,status,last_cursor,last_sync_at,last_error,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,tool_arguments_json=excluded.tool_arguments_json,collection_id=excluded.collection_id,status=excluded.status,last_cursor=excluded.last_cursor,last_sync_at=excluded.last_sync_at,last_error=excluded.last_error,updated_at=excluded.updated_at").run(record.source_id, record.workspace_id, record.name, record.provider, record.server_id, record.tool_name, JSON.stringify(record.tool_arguments), record.collection_id, record.status, record.last_cursor, record.last_sync_at, record.last_error, record.created_by, record.created_at, record.updated_at)); }

export function readPrimaryExternalBinding(sourceId: string, externalId: string): Record<string, unknown> | null | undefined { return tableRow("SELECT * FROM memory_external_bindings WHERE source_id=? AND external_id=?", [sourceId, externalId], (value) => value); }
export function writePrimaryExternalBinding(record: Record<string, unknown>): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_external_bindings(workspace_id,source_id,external_id,external_version,memory_id,last_synced_memory_version,last_synced_digest,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_id,external_id) DO UPDATE SET external_version=excluded.external_version,memory_id=excluded.memory_id,last_synced_memory_version=excluded.last_synced_memory_version,last_synced_digest=excluded.last_synced_digest,updated_at=excluded.updated_at").run(record.workspace_id, record.source_id, record.external_id, record.external_version, record.memory_id, record.last_synced_memory_version, record.last_synced_digest, record.updated_at)); }
export function listPrimaryMemorySyncRuns(workspaceId: string, sourceId?: string): MemorySyncRun[] | undefined { return tableRows(`SELECT * FROM memory_sync_runs WHERE workspace_id=?${sourceId ? " AND source_id=?" : ""} ORDER BY completed_at DESC`, sourceId ? [workspaceId, sourceId] : [workspaceId], (value) => ({ schema_version: 1, sync_id: String(value.sync_id), workspace_id: String(value.workspace_id), source_id: String(value.source_id), status: value.status as MemorySyncRun["status"], received: Number(value.received), created: Number(value.created), updated: Number(value.updated), deleted: Number(value.deleted), conflicts: Number(value.conflicts), skipped: Number(value.skipped), cursor: value.cursor ? String(value.cursor) : null, error: value.error ? String(value.error) : null, completed_at: String(value.completed_at) })); }
export function writePrimaryMemorySyncRun(record: MemorySyncRun): boolean { return writeRows((database) => database.prepare("INSERT OR REPLACE INTO memory_sync_runs(sync_id,workspace_id,source_id,status,received,created,updated,deleted,conflicts,skipped,cursor,error,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(record.sync_id, record.workspace_id, record.source_id, record.status, record.received, record.created, record.updated, record.deleted, record.conflicts, record.skipped, record.cursor, record.error, record.completed_at)); }
export function writePrimaryMemorySyncItems(syncId: string, items: readonly { external_id: string; external_version: string; kind: string; content_digest: string; deleted: boolean; outcome: string }[]): boolean { return writeRows((database) => { database.prepare("DELETE FROM memory_sync_items WHERE sync_id=?").run(syncId); items.forEach((item, ordinal) => database.prepare("INSERT INTO memory_sync_items(sync_id,ordinal,external_id,external_version,kind,content_digest,deleted,outcome) VALUES(?,?,?,?,?,?,?,?)").run(syncId, ordinal, item.external_id, item.external_version, item.kind, item.content_digest, item.deleted ? 1 : 0, item.outcome)); }); }

export function writePrimaryMemoryLifecycleEvent(record: MemoryLifecycleEvent): boolean {
  return writeRows((database) => database.prepare("INSERT OR IGNORE INTO memory_lifecycle_events(event_id,event_type,workspace_id,at,actor,memory_id,candidate_id,memory_version,data_json) VALUES(?,?,?,?,?,?,?,?,?)").run(record.event_id, record.event_type, record.workspace_id, record.at, record.actor, record.memory_id, record.candidate_id, record.version, JSON.stringify(record.data)))
    === true;
}
export function listPrimaryMemoryLifecycleEvents(filters: { workspaceId?: string; memoryId?: string; candidateId?: string; eventType?: string; limit?: number }): MemoryLifecycleEvent[] | undefined { return withMemoryRelationalPrimary((database) => { const clauses: string[] = []; const params: unknown[] = []; if (filters.workspaceId) { clauses.push("workspace_id=?"); params.push(filters.workspaceId); } if (filters.memoryId) { clauses.push("memory_id=?"); params.push(filters.memoryId); } if (filters.candidateId) { clauses.push("candidate_id=?"); params.push(filters.candidateId); } if (filters.eventType) { clauses.push("event_type=?"); params.push(filters.eventType); } params.push(Math.max(1, filters.limit || 1_000)); return database.prepare(`SELECT * FROM memory_lifecycle_events${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY event_id LIMIT ?`).all(...params).map((value) => { const item = value as Row; return { schema_version: 1, event_id: String(item.event_id), event_type: item.event_type as MemoryLifecycleEvent["event_type"], workspace_id: String(item.workspace_id), at: String(item.at), actor: String(item.actor), memory_id: item.memory_id ? String(item.memory_id) : null, candidate_id: item.candidate_id ? String(item.candidate_id) : null, version: item.memory_version === null ? null : Number(item.memory_version), data: parseJson(item.data_json, {}) }; }); }); }

export function readPrimaryMemorySettings(workspaceId: string): MemorySettings | null | undefined { return tableRow("SELECT settings_json FROM memory_settings WHERE workspace_id=?", [workspaceId], (value) => parseJson(value.settings_json, null)); }
export function writePrimaryMemorySettings(record: MemorySettings): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_settings(workspace_id,settings_json,updated_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET settings_json=excluded.settings_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at").run(record.workspace_id, JSON.stringify(record), record.updated_by, record.updated_at)); }
export function readPrimaryMemoryOnboarding(workspaceId: string, principalId: string): MemoryOnboardingRecord | null | undefined { return tableRow("SELECT * FROM memory_onboardings WHERE workspace_id=? AND principal_id=?", [workspaceId, principalId], (value) => { if (value.encrypted_payload_json) return deserializeMemoryOnboarding({ schema_version: 1, workspace_id: value.workspace_id, principal_id: value.principal_id, private_onboarding: parseJson(value.encrypted_payload_json, {}) }).record; return { schema_version: 1, workspace_id: String(value.workspace_id), principal_id: String(value.principal_id), status: value.status as MemoryOnboardingRecord["status"], step: Number(value.step), draft_entries: parseJson(value.draft_entries_json, []), committed_memory_ids: parseJson(value.committed_memory_ids_json, []), candidate_ids: parseJson(value.candidate_ids_json, []), started_at: value.started_at ? String(value.started_at) : null, completed_at: value.completed_at ? String(value.completed_at) : null, dismissed_at: value.dismissed_at ? String(value.dismissed_at) : null, updated_at: String(value.updated_at) }; }); }
export function writePrimaryMemoryOnboarding(record: MemoryOnboardingRecord): boolean { return writeRows((database) => { const persisted = serializeMemoryOnboarding(record) as unknown as Record<string, unknown>; const encrypted = persisted.private_onboarding ? JSON.stringify(persisted.private_onboarding) : null; database.prepare("INSERT INTO memory_onboardings(workspace_id,principal_id,status,step,committed_memory_ids_json,candidate_ids_json,started_at,completed_at,dismissed_at,updated_at,draft_entries_json,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,principal_id) DO UPDATE SET status=excluded.status,step=excluded.step,committed_memory_ids_json=excluded.committed_memory_ids_json,candidate_ids_json=excluded.candidate_ids_json,started_at=excluded.started_at,completed_at=excluded.completed_at,dismissed_at=excluded.dismissed_at,updated_at=excluded.updated_at,draft_entries_json=excluded.draft_entries_json,encrypted_payload_json=excluded.encrypted_payload_json").run(record.workspace_id, record.principal_id, record.status, record.step, JSON.stringify(record.committed_memory_ids), JSON.stringify(record.candidate_ids), record.started_at, record.completed_at, record.dismissed_at, record.updated_at, encrypted ? null : JSON.stringify(record.draft_entries), encrypted); }); }
export function readPrimaryMemoryObservability(workspaceId: string): MemoryObservability | null | undefined { return tableRow("SELECT metrics_json FROM memory_observability WHERE workspace_id=?", [workspaceId], (value) => parseJson(value.metrics_json, null)); }
export function writePrimaryMemoryObservability(record: MemoryObservability): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_observability(workspace_id,metrics_json,updated_at) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET metrics_json=excluded.metrics_json,updated_at=excluded.updated_at").run(record.workspace_id, JSON.stringify(record), record.updated_at)); }
export function readPrimaryMemoryTierState(workspaceId: string, memoryId: string): Record<string, unknown> | null | undefined { return tableRow("SELECT * FROM memory_tier_states WHERE workspace_id=? AND memory_id=?", [workspaceId, memoryId], (value) => value); }
export function writePrimaryMemoryTierState(record: Record<string, unknown>): boolean { return writeRows((database) => database.prepare("INSERT INTO memory_tier_states(workspace_id,memory_id,tier,access_count,consecutive_hits,activation_score,last_accessed_at,last_promoted_at,last_demoted_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,memory_id) DO UPDATE SET tier=excluded.tier,access_count=excluded.access_count,consecutive_hits=excluded.consecutive_hits,activation_score=excluded.activation_score,last_accessed_at=excluded.last_accessed_at,last_promoted_at=excluded.last_promoted_at,last_demoted_at=excluded.last_demoted_at,updated_at=excluded.updated_at").run(record.workspace_id, record.memory_id, record.tier, record.access_count, record.consecutive_hits, record.activation_score, record.last_accessed_at, record.last_promoted_at, record.last_demoted_at, record.updated_at)); }
export function readPrimaryMemoryOperationResult<T>(workspaceId: string, operationKind: string): T | null | undefined { return tableRow("SELECT result_json FROM memory_operation_results WHERE workspace_id=? AND operation_kind=? ORDER BY completed_at DESC LIMIT 1", [workspaceId, operationKind], (value) => parseJson(value.result_json, null)); }
export function writePrimaryMemoryOperationResult(workspaceId: string, operationId: string, operationKind: string, result: unknown, completedAt: string): boolean { return writeRows((database) => database.prepare("INSERT OR REPLACE INTO memory_operation_results(operation_id,workspace_id,operation_kind,result_json,completed_at) VALUES(?,?,?,?,?)").run(operationId, workspaceId, operationKind, JSON.stringify(result), completedAt)); }
export function purgePrimaryMemory(memoryId: string, workspaceId: string): Record<string, number> | undefined {
  return withMemoryRelationalPrimary((database) => database.transaction(() => {
    const changes = (sql: string, ...args: unknown[]): number => {
      database.prepare(sql).run(...args);
      return Number(row(database.prepare("SELECT changes() AS count").get())?.count || 0);
    };
    const candidateIds = database.prepare("SELECT candidate_id FROM memory_candidates WHERE target_memory_id=? OR committed_memory_id=?").all(memoryId, memoryId) as Row[];
    const shareIds = database.prepare("SELECT share_id FROM memory_shares WHERE source_workspace_id=? AND source_memory_id=?").all(workspaceId, memoryId) as Row[];
    const snapshotIds = new Set(database.prepare("SELECT DISTINCT snapshot_id FROM memory_snapshot_items WHERE memory_id=?").all(memoryId).map((value) => String((value as Row).snapshot_id)));
    const contextIds = new Set(database.prepare("SELECT DISTINCT context_id FROM memory_turn_context_items WHERE memory_id=?").all(memoryId).map((value) => String((value as Row).context_id)));
    // Private snapshots store their entries only in the encrypted header.
    for (const value of database.prepare("SELECT * FROM memory_snapshots WHERE workspace_id=? AND encrypted_payload_json IS NOT NULL").all(workspaceId)) {
      const snapshot = snapshotFromRows(value as Row, []);
      if ([...snapshot.entries, ...snapshot.project_entries].some((entry) => entry.memory_id === memoryId)) snapshotIds.add(snapshot.snapshot_id);
    }
    for (const value of database.prepare("SELECT * FROM memory_turn_contexts WHERE workspace_id=? AND encrypted_payload_json IS NOT NULL").all(workspaceId)) {
      const context = contextFromRows(value as Row, []);
      if (context.entries.some((entry) => entry.memory_id === memoryId)) contextIds.add(context.context_id);
    }
    let onboardings = 0;
    for (const value of database.prepare("SELECT principal_id,committed_memory_ids_json FROM memory_onboardings WHERE workspace_id=?").all(workspaceId) as Row[]) {
      if (parseJson<string[]>(value.committed_memory_ids_json, []).includes(memoryId)) {
        onboardings += changes("DELETE FROM memory_onboardings WHERE workspace_id=? AND principal_id=?", workspaceId, value.principal_id);
      }
    }
    for (const value of candidateIds) database.prepare("DELETE FROM memory_review_candidates WHERE candidate_id=?").run(value.candidate_id);
    database.prepare("DELETE FROM memory_review_commits WHERE memory_id=?").run(memoryId);
    for (const value of shareIds) database.prepare("DELETE FROM memory_share_targets WHERE share_id=?").run(value.share_id);
    database.prepare("UPDATE memories SET supersedes_memory_id=NULL WHERE supersedes_memory_id=?").run(memoryId);
    const output = {
      candidate: changes("DELETE FROM memory_candidates WHERE target_memory_id=? OR committed_memory_id=?", memoryId, memoryId),
      overlay: changes("DELETE FROM memory_overlays WHERE workspace_id=? AND memory_id=?", workspaceId, memoryId),
      feedback: changes("DELETE FROM memory_feedback WHERE workspace_id=? AND memory_id=?", workspaceId, memoryId),
      share: changes("DELETE FROM memory_shares WHERE source_workspace_id=? AND source_memory_id=?", workspaceId, memoryId),
      conflict: changes("DELETE FROM memory_conflicts WHERE workspace_id=? AND target_memory_id=?", workspaceId, memoryId),
      external_binding: changes("DELETE FROM memory_external_bindings WHERE workspace_id=? AND memory_id=?", workspaceId, memoryId),
      tier: changes("DELETE FROM memory_tier_states WHERE workspace_id=? AND memory_id=?", workspaceId, memoryId),
      access_event: changes("DELETE FROM memory_access_events WHERE workspace_id=? AND memory_id=?", workspaceId, memoryId),
      onboarding: onboardings,
    };
    for (const id of snapshotIds) {
      database.prepare("DELETE FROM memory_snapshot_items WHERE snapshot_id=?").run(id);
      database.prepare("DELETE FROM memory_snapshots WHERE snapshot_id=?").run(id);
    }
    for (const id of contextIds) {
      database.prepare("DELETE FROM memory_turn_context_items WHERE context_id=?").run(id);
      database.prepare("DELETE FROM memory_turn_contexts WHERE context_id=?").run(id);
    }
    database.prepare("DELETE FROM memory_sources WHERE memory_id=?").run(memoryId);
    database.prepare("DELETE FROM memory_versions WHERE memory_id=?").run(memoryId);
    const memory = changes("DELETE FROM memories WHERE memory_id=? AND workspace_id=?", memoryId, workspaceId);
    return { ...output, snapshot: snapshotIds.size, turn_context: contextIds.size, memory };
  }));
}
