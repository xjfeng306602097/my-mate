import { createMemoryRelationalRepository, type MemoryRelationalRepository } from "../../relational/memory/repository.js";
import type { MemorySqliteDatabase } from "../../relational/memory/schema.js";

export interface MemoryJsonSourceRow { readonly path: string; readonly json_text: string }
type Entity = "memory" | "candidate" | "review" | "snapshot" | "context" | "feedback";
type SourceEntity = Entity | "access";
type Counts = { source_records: number; imported: number; skipped_existing: number; quarantined: number };
export interface MemoryQuarantineItem { readonly source_path: string; readonly entity: Entity; readonly reason: "malformed_json" | "invalid_record" | "invalid_relationship" | "target_conflict" | "write_failed"; readonly detail: string }
export interface MemoryParityReport { readonly ok: boolean; readonly source: Record<SourceEntity, number>; readonly relational: Record<Entity | "versions" | "sources" | "access", number>; readonly mismatches: readonly { entity: Entity; source_path: string; reason: string }[] }
export interface MemoryBackfillReport {
  readonly schema_version: 1; readonly domain: "memory"; readonly dry_run: boolean; readonly source_rows_seen: number;
  readonly audit_persistence: { readonly kind: "report_only"; readonly reason: string };
  readonly counts: Record<Entity, Counts>; readonly versions: Counts; readonly sources: Counts; readonly access: Counts;
  readonly quarantine: readonly MemoryQuarantineItem[]; readonly parity: MemoryParityReport;
}

export interface MemoryPrimaryExtensionBackfillReport { readonly source_records: number; readonly imported: number; readonly skipped_existing: number; readonly quarantined: number; readonly parity_ok: boolean; }

interface Parsed { readonly sourcePath: string; readonly entity: SourceEntity; readonly value: Record<string, unknown> }
const empty = (): Counts => ({ source_records: 0, imported: 0, skipped_existing: 0, quarantined: 0 });
const obj = (v: unknown): Record<string, unknown> | null => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const text = (v: unknown): string | null => typeof v === "string" && v.trim() ? v : null;
const nullable = (v: unknown): string | null => typeof v === "string" && v.trim() ? v : null;
const iso = (v: unknown): v is string => typeof v === "string" && v.length >= 20 && Number.isFinite(Date.parse(v));
const json = (v: unknown): string => JSON.stringify(v);
const arrayJson = (v: unknown): string => JSON.stringify(Array.isArray(v) ? v : []);

function sourceKind(path: string): SourceEntity | null {
  if (/^memories\/[^/]+\/[^/]+\.json$/u.test(path)) return "memory";
  if (/^memory-candidates\/[^/]+\/[^/]+\.json$/u.test(path)) return "candidate";
  if (/^memory-reviews\/[^/]+\/[^/]+\/[^/]+\.json$/u.test(path)) return "review";
  if (/^memory-snapshots\/[^/]+\/[^/]+\.json$/u.test(path)) return "snapshot";
  if (/^memory-turn-contexts\/[^/]+\/[^/]+\/[^/]+\.json$/u.test(path)) return "context";
  if (/^memory-feedback\/[^/]+\/[^/]+\/[^/]+\.json$/u.test(path)) return "feedback";
  if (/^memory-tier-state\/[^/]+\/[^/]+\.json$/u.test(path)) return "access";
  return null;
}

function rowsFromDb(db: MemorySqliteDatabase): readonly MemoryJsonSourceRow[] {
  return db.prepare(`SELECT path, json_text FROM json_records WHERE path LIKE 'memories/%' OR path LIKE 'memory-candidates/%' OR path LIKE 'memory-reviews/%' OR path LIKE 'memory-snapshots/%' OR path LIKE 'memory-turn-contexts/%' OR path LIKE 'memory-feedback/%' OR path LIKE 'memory-tier-state/%' OR path LIKE 'memory-overlays/%' OR path LIKE 'memory-collections/%' OR path LIKE 'memory-shares/%' OR path LIKE 'memory-conflicts/%' OR path LIKE 'memory-external-sources/%' OR path LIKE 'memory-external-bindings/%' OR path LIKE 'memory-sync-runs/%' OR path LIKE 'memory-settings/%' OR path LIKE 'memory-onboarding/%' OR path LIKE 'memory-observability/%' OR path LIKE 'memory-operations/%' ORDER BY path`).all().map((v) => {
    const r = obj(v); return { path: String(r?.path || ""), json_text: String(r?.json_text || "") };
  });
}

function parseRows(rows: readonly MemoryJsonSourceRow[], counts: Record<SourceEntity, Counts>, quarantine: MemoryQuarantineItem[]): Parsed[] {
  const parsed: Parsed[] = [];
  for (const source of rows) {
    const kind = sourceKind(source.path); if (!kind) continue;
    counts[kind].source_records += 1;
    try {
      const value = obj(JSON.parse(source.json_text));
      if (!value) throw new Error("Expected an object.");
      parsed.push({ sourcePath: source.path, entity: kind, value });
    } catch (error) {
      if (kind !== "access") counts[kind].quarantined += 1;
      quarantine.push({ source_path: source.path, entity: kind === "access" ? "memory" : kind, reason: "malformed_json", detail: error instanceof Error ? error.message : "JSON record is invalid." });
    }
  }
  return parsed;
}

function existing(db: MemorySqliteDatabase, table: string, column: string, value: string): Record<string, unknown> | null {
  return obj(db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).get(value));
}
function existingVersion(db: MemorySqliteDatabase, memoryId: string, version: number): Record<string, unknown> | null {
  return obj(db.prepare("SELECT * FROM memory_versions WHERE memory_id = ? AND version = ?").get(memoryId, version));
}
function same(row: Record<string, unknown> | null, expected: Record<string, unknown>): boolean {
  return Boolean(row && Object.entries(expected).every(([key, value]) => row[key] === value));
}
function addQuarantine(list: MemoryQuarantineItem[], counts: Counts, item: Parsed, reason: MemoryQuarantineItem["reason"], detail: string): void {
  counts.quarantined += 1; list.push({ source_path: item.sourcePath, entity: item.entity === "access" ? "memory" : item.entity, reason, detail });
}

/**
 * The extension tables are not an unordered JSON bag: several rows have
 * foreign keys to a parent persisted in a different directory.  Filesystem
 * lexical order puts `memory-external-bindings/*` before
 * `memory-external-sources/*`, which made a valid binding look orphaned during
 * a fresh backfill.  Keep deterministic ordering while honoring those
 * parent-before-child dependencies.
 */
function extensionSourceRank(sourcePath: string): number {
  if (sourcePath.startsWith("memory-collections/")) return 10;
  if (sourcePath.startsWith("memory-external-sources/")) return 20;
  if (sourcePath.startsWith("memory-settings/")) return 30;
  if (sourcePath.startsWith("memory-onboarding/")) return 40;
  if (sourcePath.startsWith("memory-observability/")) return 50;
  if (sourcePath.startsWith("memory-tier-state/")) return 60;
  if (sourcePath.startsWith("memory-overlays/")) return 70;
  if (sourcePath.startsWith("memory-shares/")) return 80;
  if (sourcePath.startsWith("memory-conflicts/")) return 90;
  if (sourcePath.startsWith("memory-external-bindings/")) return 100;
  if (sourcePath.startsWith("memory-sync-runs/")) return 110;
  if (sourcePath.startsWith("memory-operations/")) return 120;
  return 1000;
}

function sourceData(source: unknown): Record<string, unknown> {
  return obj(source) || {};
}

function encryptedPayload(record: Record<string, unknown>): string | null {
  return obj(record.private_payload) ? json(record.private_payload) : null;
}

function memoryMapping(item: Parsed): { id: string; workspace: string; version: number; row: Record<string, unknown>; source: Record<string, unknown> } | null {
  const value = item.value;
  const id = text(value.memory_id); const workspace = text(value.workspace_id); const version = value.version;
  if (!id || !workspace || !Number.isInteger(version) || Number(version) < 1 || !text(value.scope_kind) || !text(value.scope_id) || !text(value.kind) || !text(value.sensitivity) || !text(value.status) || !iso(value.created_at) || !iso(value.updated_at) || !text(value.created_by) || !text(value.updated_by)) return null;
  const privatePayload = encryptedPayload(value);
  const privateRecord = Boolean(privatePayload);
  const content = privateRecord ? "[encrypted]" : text(value.content);
  if (!content) return null;
  const tags = privateRecord ? [] : Array.isArray(value.tags) ? value.tags : null;
  if (!tags) return null;
  const sourceValue = obj(value.source);
  if (!sourceValue) return null;
  const source = sourceValue;
  const row: Record<string, unknown> = {
    memory_id: id, workspace_id: workspace, scope_kind: String(value.scope_kind), scope_id: String(value.scope_id), kind: String(value.kind), content,
    confidence: Number(value.confidence), importance: Number(value.importance), sensitivity: String(value.sensitivity), status: String(value.status), tags_json: arrayJson(tags), current_version: Number(version),
    created_by: String(value.created_by), created_at: value.created_at, updated_by: String(value.updated_by), updated_at: value.updated_at,
    valid_from: nullable(value.valid_from), valid_until: nullable(value.valid_until), expires_at: nullable(value.expires_at), supersedes_memory_id: nullable(value.supersedes_memory_id),
    encrypted_payload_json: privatePayload, source_json: json(source), metadata_json: json(value),
  };
  if (![row.confidence, row.importance].every((n) => typeof n === "number" && Number.isFinite(n) && Number(n) >= 0 && Number(n) <= 1)) return null;
  return { id, workspace, version: Number(version), row, source };
}

function withTx<T>(db: MemorySqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const result = fn(); db.exec("COMMIT"); return result; } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

/**
 * Backfills canonical memory and its review/activation lineage. Private records
 * remain opaque encrypted envelopes (`[encrypted]` + encrypted_payload_json);
 * this module never creates FTS rows or decrypts private content.
 */
export function backfillMemoryDomain(db: MemorySqliteDatabase, options: { readonly dryRun?: boolean; readonly rows?: readonly MemoryJsonSourceRow[] } = {}): MemoryBackfillReport {
  const repo = createMemoryRelationalRepository(db);
  const rows = options.rows || rowsFromDb(db);
  const counts: Record<Entity, Counts> = { memory: empty(), candidate: empty(), review: empty(), snapshot: empty(), context: empty(), feedback: empty() };
  const versions = empty(); const sources = empty(); const access = empty();
  const quarantine: MemoryQuarantineItem[] = [];
  const parsed = parseRows(rows, { ...counts, access }, quarantine);
  const memoryItems = parsed.filter((item) => item.entity === "memory");
  const memoryItemById = new Map(memoryItems.map((item) => [text(item.value.memory_id), item]).filter((entry): entry is [string, Parsed] => Boolean(entry[0])));
  const memoryDepth = (item: Parsed, visiting = new Set<string>()): number => {
    const id = text(item.value.memory_id); const parentId = text(item.value.supersedes_memory_id);
    if (!id || !parentId || visiting.has(id)) return 0;
    const parent = memoryItemById.get(parentId); if (!parent) return 0;
    visiting.add(id); const depth = 1 + memoryDepth(parent, visiting); visiting.delete(id); return depth;
  };
  memoryItems.sort((left, right) => memoryDepth(left) - memoryDepth(right) || left.sourcePath.localeCompare(right.sourcePath));
  const candidateItems = parsed.filter((item) => item.entity === "candidate");
  const reviewItems = parsed.filter((item) => item.entity === "review");
  const snapshotItems = parsed.filter((item) => item.entity === "snapshot");
  const contextItems = parsed.filter((item) => item.entity === "context");
  const feedbackItems = parsed.filter((item) => item.entity === "feedback");
  const accessItems = parsed.filter((item) => item.entity === "access");
  const memoryIds = new Set(memoryItems.map((item) => text(item.value.memory_id)).filter((v): v is string => Boolean(v)));
  const candidateIds = new Set(candidateItems.map((item) => text(item.value.candidate_id)).filter((v): v is string => Boolean(v)));
  const doWork = () => {
    const ensureSnapshotMemory = (entry: Record<string, unknown>, workspace: string, createdAt: string): string | null => {
      const memoryId = text(entry.memory_id); if (!memoryId) return null;
      if (existing(db, "memories", "memory_id", memoryId)) return memoryId;
      const version = Math.max(1, Number(entry.memory_version) || 1);
      const content = text(entry.content) || "[retained snapshot entry]";
      const source = obj(entry.source) || { origin: "snapshot" };
      const row = { memory_id: memoryId, workspace_id: workspace, scope_kind: text(entry.scope_kind) || "workspace", scope_id: text(entry.scope_id) || workspace,
        kind: text(entry.kind) || "fact", content, confidence: Number(entry.confidence) || 0, importance: Number(entry.importance) || 0,
        sensitivity: text(entry.sensitivity) || "normal", status: "active", tags_json: arrayJson(entry.tags), current_version: version,
        created_by: "relational-cutover", created_at: createdAt, updated_by: "relational-cutover", updated_at: iso(entry.updated_at) ? entry.updated_at : createdAt,
        valid_from: null, valid_until: null, expires_at: null, supersedes_memory_id: null, encrypted_payload_json: null,
        source_json: json(source), metadata_json: json({ legacy_placeholder: true, source: "retained-snapshot-entry" }) };
      repo.insertMemory(row as Record<string, string | number | null>);
      repo.insertVersion({ memory_id: memoryId, version, workspace_id: workspace, content, confidence: row.confidence, importance: row.importance,
        sensitivity: row.sensitivity, status: "active", tags_json: row.tags_json, valid_from: null, valid_until: null, expires_at: null,
        supersedes_memory_id: null, created_by: "relational-cutover", created_at: createdAt, encrypted_payload_json: null, source_json: row.source_json } as Record<string, string | number | null>);
      repo.insertSource({ memory_id: memoryId, memory_version: version, source_ordinal: 0, origin: text(source.origin) || "snapshot",
        session_id: nullable(source.session_id), action_id: nullable(source.action_id), provider_id: nullable(source.provider_id), note: nullable(source.note), message_ids_json: arrayJson(source.message_ids) } as Record<string, string | number | null>);
      memoryIds.add(memoryId);
      return memoryId;
    };
    for (const item of memoryItems) {
      const mapped = memoryMapping(item); if (!mapped) { addQuarantine(quarantine, counts.memory, item, "invalid_record", "Required Memory fields or encrypted envelope are invalid."); continue; }
      const target = existing(db, "memories", "memory_id", mapped.id);
      const expected = { workspace_id: mapped.workspace, content: mapped.row.content, current_version: mapped.version, updated_at: mapped.row.updated_at, source_json: mapped.row.source_json, encrypted_payload_json: mapped.row.encrypted_payload_json };
      if (target) { if (same(target, expected)) counts.memory.skipped_existing += 1; else addQuarantine(quarantine, counts.memory, item, "target_conflict", "Relational canonical Memory differs from source."); continue; }
      if (mapped.row.supersedes_memory_id && !memoryIds.has(String(mapped.row.supersedes_memory_id)) && !existing(db, "memories", "memory_id", String(mapped.row.supersedes_memory_id))) { addQuarantine(quarantine, counts.memory, item, "invalid_relationship", "supersedes_memory_id does not resolve."); continue; }
      try {
        repo.insertMemory(mapped.row as Record<string, string | number | null>);
        counts.memory.imported += 1;
        const versionRow = { memory_id: mapped.id, version: mapped.version, workspace_id: mapped.workspace, content: mapped.row.content, confidence: mapped.row.confidence, importance: mapped.row.importance, sensitivity: mapped.row.sensitivity,
          status: mapped.row.status, tags_json: mapped.row.tags_json, valid_from: mapped.row.valid_from, valid_until: mapped.row.valid_until, expires_at: mapped.row.expires_at, supersedes_memory_id: mapped.row.supersedes_memory_id,
          created_by: mapped.row.created_by, created_at: mapped.row.created_at, encrypted_payload_json: mapped.row.encrypted_payload_json, source_json: mapped.row.source_json };
        if (!existingVersion(db, mapped.id, mapped.version)) { repo.insertVersion(versionRow as Record<string, string | number | null>); versions.imported += 1; } else versions.skipped_existing += 1;
        const source = mapped.source;
        const sourceRow = { memory_id: mapped.id, memory_version: mapped.version, source_ordinal: 0, origin: text(source.origin) || "imported", session_id: nullable(source.session_id), action_id: nullable(source.action_id), provider_id: nullable(source.provider_id), note: nullable(source.note), message_ids_json: arrayJson(source.message_ids) };
        if (!db.prepare("SELECT 1 FROM memory_sources WHERE memory_id = ? AND memory_version = ? AND source_ordinal = 0").get(mapped.id, mapped.version)) { repo.insertSource(sourceRow as Record<string, string | number | null>); sources.imported += 1; } else sources.skipped_existing += 1;
      } catch (error) { addQuarantine(quarantine, counts.memory, item, "write_failed", error instanceof Error ? error.message : String(error)); }
    }
    for (const item of candidateItems) {
      const value = item.value; const id = text(value.candidate_id); const workspace = text(value.workspace_id); const operation = text(value.operation); const status = text(value.status);
      const candidateSource = obj(value.source);
      if (!id || !workspace || !operation || !status || !text(value.risk) || !text(value.proposed_by) || !iso(value.proposed_at) || !candidateSource) { addQuarantine(quarantine, counts.candidate, item, "invalid_record", "Candidate identity, lifecycle, or source is invalid."); continue; }
      const targetMemoryId = nullable(value.target_memory_id); const proposed = obj(value.proposed_memory); const privatePayload = encryptedPayload(value);
      if (targetMemoryId && !memoryIds.has(targetMemoryId) && !existing(db, "memories", "memory_id", targetMemoryId)) { addQuarantine(quarantine, counts.candidate, item, "invalid_relationship", "target_memory_id does not resolve."); continue; }
      if (value.committed_memory_id && !memoryIds.has(String(value.committed_memory_id)) && !existing(db, "memories", "memory_id", String(value.committed_memory_id))) { addQuarantine(quarantine, counts.candidate, item, "invalid_relationship", "committed_memory_id does not resolve."); continue; }
      const row: Record<string, unknown> = { candidate_id: id, workspace_id: workspace, operation, target_memory_id: targetMemoryId, proposed_memory_json: proposed ? json(proposed) : null,
        proposed_scope_kind: proposed ? nullable(proposed.scope_kind) : null, proposed_scope_id: proposed ? nullable(proposed.scope_id) : null, proposed_kind: proposed ? nullable(proposed.kind) : null, proposed_content: privatePayload ? "[encrypted]" : proposed ? nullable(proposed.content) : null,
        proposed_sensitivity: proposed ? nullable(proposed.sensitivity) : null, proposed_version: proposed && Number.isInteger(proposed.version) ? Number(proposed.version) : null,
        source_json: json(candidateSource), rationale: text(value.rationale) || "", risk: text(value.risk)!, autonomy_mode: text(value.autonomy_mode) || "assisted", status, proposed_by: text(value.proposed_by)!, proposed_at: value.proposed_at,
        resolved_by: nullable(value.resolved_by), resolved_at: iso(value.resolved_at) ? value.resolved_at : null, resolution_note: nullable(value.resolution_note), committed_memory_id: nullable(value.committed_memory_id), encrypted_payload_json: privatePayload };
      const target = existing(db, "memory_candidates", "candidate_id", id);
      if (target) { if (same(target, { workspace_id: workspace, status, operation, source_json: row.source_json })) counts.candidate.skipped_existing += 1; else addQuarantine(quarantine, counts.candidate, item, "target_conflict", "Relational candidate differs from source."); continue; }
      try { repo.insertCandidate(row as Record<string, string | number | null>); counts.candidate.imported += 1; } catch (error) { addQuarantine(quarantine, counts.candidate, item, "write_failed", error instanceof Error ? error.message : String(error)); }
    }
    for (const item of reviewItems) {
      const v = item.value; const id = text(v.message_digest); const workspace = text(v.workspace_id); const session = text(v.session_id); const reviewedAt = v.reviewed_at;
      // Early memory-review writers did not persist an extractor for terminal
      // "skipped"/"completed" decisions.  Preserve those audit records with
      // an explicit provenance marker instead of dropping them during the
      // relational cutover.
      const extractor = text(v.extractor) || "legacy-json";
      if (!id || !workspace || !session || !iso(reviewedAt) || !text(v.status)) { addQuarantine(quarantine, counts.review, item, "invalid_record", "Review identity or lifecycle is invalid."); continue; }
      const reviewId = `${workspace}:${session}:${id}`;
      const row = { review_id: reviewId, workspace_id: workspace, session_id: session, message_digest: id, status: text(v.status)!, reviewed_message_ids_json: arrayJson(v.reviewed_message_ids), extractor, provider_connection_id: nullable(v.provider_connection_id), proposed_operations_json: json(v.proposed_operations || {}), reason: nullable(v.reason), reviewed_at: reviewedAt, trigger: nullable(v.trigger), trigger_id: nullable(v.trigger_id) };
      const target = existing(db, "memory_reviews", "review_id", reviewId);
      if (target) counts.review.skipped_existing += 1; else { try { repo.insertReview(row); counts.review.imported += 1; } catch (error) { addQuarantine(quarantine, counts.review, item, "write_failed", error instanceof Error ? error.message : String(error)); continue; } }
      for (const candidateId of Array.isArray(v.candidate_ids) ? v.candidate_ids : []) {
        if (typeof candidateId !== "string" || !candidateIds.has(candidateId) && !existing(db, "memory_candidates", "candidate_id", candidateId)) { addQuarantine(quarantine, counts.review, item, "invalid_relationship", `candidate_id ${String(candidateId)} does not resolve.`); continue; }
        try { repo.linkReviewCandidate(reviewId, candidateId); } catch (error) { addQuarantine(quarantine, counts.review, item, "write_failed", error instanceof Error ? error.message : String(error)); }
      }
      for (const memoryId of Array.isArray(v.committed_memory_ids) ? v.committed_memory_ids : []) {
        if (typeof memoryId !== "string" || !memoryIds.has(memoryId) && !existing(db, "memories", "memory_id", memoryId)) { addQuarantine(quarantine, counts.review, item, "invalid_relationship", `committed_memory_id ${String(memoryId)} does not resolve.`); continue; }
        try { repo.linkReviewCommit(reviewId, memoryId); } catch (error) { addQuarantine(quarantine, counts.review, item, "write_failed", error instanceof Error ? error.message : String(error)); }
      }
    }
    const insertSnapshot = (item: Parsed, isContext: boolean) => {
      const v = item.value; const id = text(isContext ? v.context_id : v.snapshot_id); const workspace = text(v.workspace_id); const session = text(v.session_id); const privatePayload = obj(isContext ? v.private_context : v.private_snapshot);
      const privateUpdatedAt = privatePayload && iso(privatePayload.updated_at) ? privatePayload.updated_at : null;
      const created = iso(v.created_at) ? v.created_at : privateUpdatedAt;
      const entries = Array.isArray(v.entries) ? v.entries : null;
      if (!id || !workspace || !session || !created || (!entries && !privatePayload)) { addQuarantine(quarantine, counts[isContext ? "context" : "snapshot"], item, "invalid_record", "Snapshot/context identity or entries are invalid."); return; }
      const target = existing(db, isContext ? "memory_turn_contexts" : "memory_snapshots", isContext ? "context_id" : "snapshot_id", id);
      if (target) { counts[isContext ? "context" : "snapshot"].skipped_existing += 1; return; }
      try {
        if (isContext) repo.insertContext({ context_id: id, workspace_id: workspace, session_id: session, source_user_message_id: text(v.source_user_message_id) || "unknown", provider_connection_id: nullable(v.provider_connection_id), model: nullable(v.model), character_count: Number(v.character_count) || 0, prompt_digest: text(v.prompt_digest) || "", created_at: created, encrypted_payload_json: privatePayload ? json(privatePayload) : null });
        else repo.insertSnapshot({ snapshot_id: id, workspace_id: workspace, session_id: session, owner_principal_id: text(v.owner_principal_id) || "encrypted", character_budget: Number(v.character_budget) || 0, estimated_token_budget: Number(v.estimated_token_budget) || 0, digest: text(v.digest) || "", created_at: created, project_binding_json: v.project_binding ? json(v.project_binding) : null, source_json: "{}", encrypted_payload_json: privatePayload ? json(privatePayload) : null });
        counts[isContext ? "context" : "snapshot"].imported += 1;
        let ordinal = 0;
        const expandedEntries = [...(entries || []), ...(isContext ? [] : Array.isArray(v.project_entries) ? v.project_entries : [])];
        for (const entry of expandedEntries) {
          const e = obj(entry); const memoryId = e ? ensureSnapshotMemory(e, workspace, created) : null;
          if (!memoryId || !memoryIds.has(memoryId) && !existing(db, "memories", "memory_id", memoryId)) { addQuarantine(quarantine, counts[isContext ? "context" : "snapshot"], item, "invalid_relationship", `Entry memory_id ${String(memoryId)} does not resolve.`); continue; }
          if (isContext) repo.insertContextItem({ context_id: id, ordinal, memory_id: memoryId, memory_version: Number(e!.memory_version) || 1, source: text(e!.source) || "automatic_recall", scope_kind: text(e!.scope_kind) || "workspace", scope_id: text(e!.scope_id) || workspace, kind: text(e!.kind) || "fact", sensitivity: text(e!.sensitivity) || "normal", content: text(e!.content) || "", content_digest: text(e!.content_digest) || "" });
          else repo.insertSnapshotItem({ snapshot_id: id, ordinal, memory_id: memoryId, memory_version: Number(e!.memory_version) || 1, scope_kind: text(e!.scope_kind) || "workspace", scope_id: text(e!.scope_id) || workspace, kind: text(e!.kind) || "fact", content: text(e!.content) || "", sensitivity: text(e!.sensitivity) || "normal", tags_json: arrayJson(e!.tags), source_json: json(e!.source || {}), updated_at: iso(e!.updated_at) ? e!.updated_at : created, is_project_entry: ordinal >= (entries?.length || 0) ? 1 : 0 });
          ordinal += 1;
        }
      } catch (error) { addQuarantine(quarantine, counts[isContext ? "context" : "snapshot"], item, "write_failed", error instanceof Error ? error.message : String(error)); }
    };
    for (const item of snapshotItems) insertSnapshot(item, false);
    for (const item of contextItems) insertSnapshot(item, true);
    for (const item of feedbackItems) {
      const v = item.value; const id = text(v.feedback_id); const memoryId = text(v.memory_id); const workspace = text(v.workspace_id); const session = text(v.session_id);
      if (!id || !memoryId || !workspace || !session || !iso(v.created_at) || !text(v.action) || !text(v.actor_id)) { addQuarantine(quarantine, counts.feedback, item, "invalid_record", "Feedback identity or lifecycle is invalid."); continue; }
      if (!memoryIds.has(memoryId) && !existing(db, "memories", "memory_id", memoryId)) { addQuarantine(quarantine, counts.feedback, item, "invalid_relationship", `memory_id ${memoryId} does not resolve.`); continue; }
      const target = existing(db, "memory_feedback", "feedback_id", id); if (target) { counts.feedback.skipped_existing += 1; continue; }
      try { repo.insertFeedback({ feedback_id: id, recommendation_id: text(v.recommendation_id) || "", workspace_id: workspace, session_id: session, memory_id: memoryId, memory_version: Number(v.memory_version) || 1, action: text(v.action)!, reason_code: nullable(v.reason_code), actor_id: text(v.actor_id)!, created_at: v.created_at }); counts.feedback.imported += 1; } catch (error) { addQuarantine(quarantine, counts.feedback, item, "write_failed", error instanceof Error ? error.message : String(error)); }
    }
    // Current storage persists a tier aggregate rather than individual access
    // events. One deterministic event preserves the available evidence without
    // inventing a false per-turn history.
    for (const item of accessItems) {
      const v = item.value; const memoryId = text(v.memory_id); const workspace = text(v.workspace_id); const accessedAt = iso(v.last_accessed_at) ? v.last_accessed_at : iso(v.updated_at) ? v.updated_at : null;
      if (!memoryId || !workspace || !accessedAt) { access.quarantined += 1; quarantine.push({ source_path: item.sourcePath, entity: "memory", reason: "invalid_record", detail: "Tier state lacks a Memory identity or timestamp." }); continue; }
      if (!memoryIds.has(memoryId) && !existing(db, "memories", "memory_id", memoryId)) { access.quarantined += 1; quarantine.push({ source_path: item.sourcePath, entity: "memory", reason: "invalid_relationship", detail: `Tier state memory_id ${memoryId} does not resolve.` }); continue; }
      const accessId = `tier:${workspace}:${memoryId}:${accessedAt}`;
      if (existing(db, "memory_access_events", "access_id", accessId)) { access.skipped_existing += 1; continue; }
      try { repo.insertAccess({ access_id: accessId, workspace_id: workspace, session_id: null, memory_id: memoryId, memory_version: Number(v.memory_version) || 1, query: null, rank: null, retrieval_mode: null, purpose: "tier_state_aggregate", accessed_at: accessedAt, evidence_json: json(v) }); access.imported += 1; } catch (error) { access.quarantined += 1; quarantine.push({ source_path: item.sourcePath, entity: "memory", reason: "write_failed", detail: error instanceof Error ? error.message : String(error) }); }
    }
  };
  if (!options.dryRun) withTx(db, doWork);
  const parity = checkMemoryDomainParity(db, { rows });
  return { schema_version: 1, domain: "memory", dry_run: options.dryRun === true, source_rows_seen: rows.length,
    audit_persistence: { kind: "report_only", reason: "data_migration_items is not registered by the SQLite core migration." }, counts, versions, sources, access, quarantine, parity };
}

/** Read-only checker. It intentionally excludes FTS/embedding indexes and private payload plaintext. */
export function checkMemoryDomainParity(db: MemorySqliteDatabase, options: { readonly rows?: readonly MemoryJsonSourceRow[] } = {}): MemoryParityReport {
  const rows = options.rows || rowsFromDb(db); const source: Record<SourceEntity, number> = { memory: 0, candidate: 0, review: 0, snapshot: 0, context: 0, feedback: 0, access: 0 }; const ignored: MemoryQuarantineItem[] = [];
  for (const row of rows) { const kind = sourceKind(row.path); if (kind) source[kind] += 1; }
  const relational = { memory: Number((db.prepare("SELECT count(*) AS c FROM memories").get() as { c: number }).c), versions: Number((db.prepare("SELECT count(*) AS c FROM memory_versions").get() as { c: number }).c), sources: Number((db.prepare("SELECT count(*) AS c FROM memory_sources").get() as { c: number }).c), candidate: Number((db.prepare("SELECT count(*) AS c FROM memory_candidates").get() as { c: number }).c), review: Number((db.prepare("SELECT count(*) AS c FROM memory_reviews").get() as { c: number }).c), access: Number((db.prepare("SELECT count(*) AS c FROM memory_access_events").get() as { c: number }).c), snapshot: Number((db.prepare("SELECT count(*) AS c FROM memory_snapshots").get() as { c: number }).c), context: Number((db.prepare("SELECT count(*) AS c FROM memory_turn_contexts").get() as { c: number }).c), feedback: Number((db.prepare("SELECT count(*) AS c FROM memory_feedback").get() as { c: number }).c) };
  const mismatches: { entity: Entity; source_path: string; reason: string }[] = [];
  for (const row of rows) { const kind = sourceKind(row.path); if (!kind || kind === "access") continue; let value: Record<string, unknown>; try { value = obj(JSON.parse(row.json_text)) || {}; } catch { continue; }
    const idKey = kind === "memory" ? "memory_id" : kind === "candidate" ? "candidate_id" : kind === "review" ? "message_digest" : kind === "snapshot" ? "snapshot_id" : kind === "context" ? "context_id" : "feedback_id";
    const id = text(value[idKey]); if (!id) continue;
    const table = kind === "memory" ? "memories" : kind === "candidate" ? "memory_candidates" : kind === "review" ? "memory_reviews" : kind === "snapshot" ? "memory_snapshots" : kind === "context" ? "memory_turn_contexts" : "memory_feedback";
    const column = kind === "review" ? "message_digest" : idKey;
    if (!existing(db, table, column, id)) mismatches.push({ entity: kind, source_path: row.path, reason: "Missing relational row." });
  }
  return { ok: mismatches.length === 0 && ignored.length === 0, source, relational, mismatches };
}

/**
 * Backfill the post-0005 Memory aggregates.  Each record is mapped to its
 * owning relation and link tables; there is no catch-all JSON record table.
 * This intentionally excludes rebuildable retrieval/embedding caches.
 */
export function backfillMemoryPrimaryExtension(db: MemorySqliteDatabase, options: { readonly rows?: readonly MemoryJsonSourceRow[] } = {}): MemoryPrimaryExtensionBackfillReport {
  const rows = [...(options.rows || rowsFromDb(db))].sort((left, right) => extensionSourceRank(left.path) - extensionSourceRank(right.path) || left.path.localeCompare(right.path)); let source_records = 0; let imported = 0; let skipped_existing = 0; let quarantined = 0; let expected = 0; let present = 0;
  const existsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_overlays'").get());
  if (!existsTable) return { source_records: 0, imported: 0, skipped_existing: 0, quarantined: 1, parity_ok: false };
  const write = (sql: string, ...values: unknown[]) => { db.prepare(sql).run(...values); };
  const count = (table: string, key: string, value: string) => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE ${key}=?`).get(value));
  withTx(db, () => {
    for (const input of rows) {
      const match = /^(memory-overlays|memory-collections|memory-shares|memory-conflicts|memory-external-sources|memory-external-bindings|memory-sync-runs|memory-settings|memory-onboarding|memory-observability|memory-tier-state|memory-operations)\//u.exec(input.path);
      if (!match) continue;
      // Nested capture-generation fences remain KV runtime metadata, not settings aggregates.
      if (match[1] === "memory-settings" && !/^memory-settings\/[^/]+\.json$/u.test(input.path)) continue;
      source_records += 1;
      let value: Record<string, unknown>; try { value = obj(JSON.parse(input.json_text)) || {}; } catch { quarantined += 1; continue; }
      try {
        const kind = match[1];
        if (kind === "memory-overlays") {
          const id = text(value.overlay_id); if (!id || !text(value.workspace_id) || !text(value.session_id) || !text(value.memory_id) || !Number.isInteger(value.memory_version) || !text(value.created_by) || !iso(value.created_at)) throw new Error("invalid overlay"); expected += 1; if (count("memory_overlays", "overlay_id", id)) { skipped_existing += 1; present += 1; continue; }
          const privatePayload = obj(value.private_overlay); const entry = obj(value.entry); if (!privatePayload && (!entry || !text(entry.content) || !text(entry.content_digest))) throw new Error("overlay entry missing");
          write("INSERT INTO memory_overlays(overlay_id,workspace_id,session_id,memory_id,memory_version,mode,status,scope_kind,scope_id,kind,sensitivity,content,content_digest,created_by,created_at,consumed_context_id,consumed_at,revoked_at,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, value.workspace_id, value.session_id, value.memory_id, value.memory_version, text(value.mode) || "next_turn", text(value.status) || "queued", privatePayload ? "encrypted" : entry!.scope_kind, privatePayload ? "encrypted" : entry!.scope_id, privatePayload ? "fact" : entry!.kind, privatePayload ? "private" : entry!.sensitivity, privatePayload ? "[encrypted]" : entry!.content, privatePayload ? "" : entry!.content_digest, value.created_by, value.created_at, nullable(value.consumed_context_id), nullable(value.consumed_at), nullable(value.revoked_at), privatePayload ? json(privatePayload) : null); imported += 1; present += 1;
        } else if (kind === "memory-collections") {
          const id = text(value.collection_id); if (!id || !text(value.owner_workspace_id) || !text(value.name) || !iso(value.created_at) || !iso(value.updated_at) || !text(value.created_by)) throw new Error("invalid collection"); expected += 1; if (count("memory_collections", "collection_id", id)) { skipped_existing += 1; present += 1; continue; }
          write("INSERT INTO memory_collections(collection_id,kind,name,owner_workspace_id,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", id, text(value.kind) || "team", value.name, value.owner_workspace_id, text(value.status) || "active", value.created_by, value.created_at, value.updated_at); for (const member of Array.isArray(value.member_workspace_ids) ? value.member_workspace_ids : []) if (typeof member === "string" && member) write("INSERT OR IGNORE INTO memory_collection_items(collection_id,workspace_id) VALUES(?,?)", id, member); imported += 1; present += 1;
        } else if (kind === "memory-shares") {
          const id = text(value.share_id); if (!id || !text(value.collection_id) || !text(value.source_workspace_id) || !text(value.source_memory_id) || !Number.isInteger(value.source_memory_version) || !text(value.published_content) || !text(value.published_digest) || !text(value.created_by) || !iso(value.created_at) || !iso(value.updated_at)) throw new Error("invalid share"); expected += 1; if (count("memory_shares", "share_id", id)) { skipped_existing += 1; present += 1; continue; }
          write("INSERT INTO memory_shares(share_id,collection_id,source_workspace_id,source_memory_id,source_memory_version,mode,version_policy,status,published_content,published_digest,created_by,created_at,updated_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, value.collection_id, value.source_workspace_id, value.source_memory_id, value.source_memory_version, text(value.mode) || "read_only", text(value.version_policy) || "pinned", text(value.status) || "active", value.published_content, value.published_digest, value.created_by, value.created_at, value.updated_at, nullable(value.revoked_at)); for (const target of Array.isArray(value.target_workspace_ids) ? value.target_workspace_ids : []) if (typeof target === "string" && target) write("INSERT OR IGNORE INTO memory_share_targets(share_id,workspace_id) VALUES(?,?)", id, target); imported += 1; present += 1;
        } else if (kind === "memory-conflicts") {
          const id = text(value.conflict_id); if (!id || !text(value.workspace_id) || !text(value.target_memory_id) || !text(value.current_content) || !text(value.proposed_content) || !text(value.proposed_by) || !iso(value.created_at)) throw new Error("invalid conflict"); expected += 1; if (count("memory_conflicts", "conflict_id", id)) { skipped_existing += 1; present += 1; continue; }
          write("INSERT INTO memory_conflicts(conflict_id,workspace_id,kind,status,target_memory_id,share_id,source_id,external_id,external_version,base_memory_version,current_content,proposed_content,proposed_deleted,proposed_kind,proposed_tags_json,proposed_by,resolution,resolved_memory_version,resolved_by,resolved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, value.workspace_id, text(value.kind) || "external_update", text(value.status) || "pending", value.target_memory_id, nullable(value.share_id), nullable(value.source_id), nullable(value.external_id), nullable(value.external_version), Number(value.base_memory_version) || 1, value.current_content, value.proposed_content, value.proposed_deleted === true ? 1 : 0, text(value.proposed_kind) || "fact", arrayJson(value.proposed_tags), value.proposed_by, nullable(value.resolution), Number.isInteger(value.resolved_memory_version) ? value.resolved_memory_version : null, nullable(value.resolved_by), nullable(value.resolved_at), value.created_at); imported += 1; present += 1;
        } else if (kind === "memory-external-sources") {
          const id = text(value.source_id); if (!id || !text(value.workspace_id) || !text(value.name) || !text(value.provider) || !text(value.created_by) || !iso(value.created_at) || !iso(value.updated_at)) throw new Error("invalid source"); expected += 1; if (count("memory_external_sources", "source_id", id)) { skipped_existing += 1; present += 1; continue; }
          write("INSERT INTO memory_external_sources(source_id,workspace_id,name,provider,server_id,tool_name,tool_arguments_json,collection_id,status,last_cursor,last_sync_at,last_error,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, value.workspace_id, value.name, value.provider, nullable(value.server_id), nullable(value.tool_name), json(obj(value.tool_arguments) || {}), nullable(value.collection_id), text(value.status) || "active", nullable(value.last_cursor), nullable(value.last_sync_at), nullable(value.last_error), value.created_by, value.created_at, value.updated_at); imported += 1; present += 1;
        } else if (kind === "memory-external-bindings") {
          const sourceId = text(value.source_id); const externalId = text(value.external_id); if (!sourceId || !externalId || !text(value.workspace_id) || !text(value.memory_id) || !text(value.external_version) || !text(value.last_synced_digest) || !Number.isInteger(value.last_synced_memory_version) || !iso(value.updated_at)) throw new Error("invalid binding"); expected += 1; if (Boolean(db.prepare("SELECT 1 FROM memory_external_bindings WHERE source_id=? AND external_id=?").get(sourceId, externalId))) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_external_bindings(workspace_id,source_id,external_id,external_version,memory_id,last_synced_memory_version,last_synced_digest,updated_at) VALUES(?,?,?,?,?,?,?,?)", value.workspace_id, sourceId, externalId, value.external_version, value.memory_id, value.last_synced_memory_version, value.last_synced_digest, value.updated_at); imported += 1; present += 1;
        } else if (kind === "memory-settings") {
          const workspace = text(value.workspace_id); if (!workspace || !iso(value.updated_at) || !text(value.updated_by)) throw new Error("invalid settings"); expected += 1; if (count("memory_settings", "workspace_id", workspace)) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_settings(workspace_id,settings_json,updated_by,updated_at) VALUES(?,?,?,?)", workspace, json(value), value.updated_by, value.updated_at); imported += 1; present += 1;
        } else if (kind === "memory-onboarding") {
          const workspace = text(value.workspace_id); const principal = text(value.principal_id); if (!workspace || !principal || !text(value.status) || !Number.isInteger(value.step) || !iso(value.updated_at)) throw new Error("invalid onboarding"); expected += 1; if (Boolean(db.prepare("SELECT 1 FROM memory_onboardings WHERE workspace_id=? AND principal_id=?").get(workspace, principal))) { skipped_existing += 1; present += 1; continue; } const encrypted = obj(value.private_onboarding); const draft = encrypted ? null : Array.isArray(value.draft_entries) ? json(value.draft_entries) : "[]"; write("INSERT INTO memory_onboardings(workspace_id,principal_id,status,step,committed_memory_ids_json,candidate_ids_json,started_at,completed_at,dismissed_at,updated_at,draft_entries_json,encrypted_payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", workspace, principal, value.status, value.step, arrayJson(value.committed_memory_ids), arrayJson(value.candidate_ids), nullable(value.started_at), nullable(value.completed_at), nullable(value.dismissed_at), value.updated_at, draft, encrypted ? json(encrypted) : null); imported += 1; present += 1;
        } else if (kind === "memory-observability") {
          const workspace = text(value.workspace_id); if (!workspace || !iso(value.updated_at)) throw new Error("invalid observability"); expected += 1; if (count("memory_observability", "workspace_id", workspace)) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_observability(workspace_id,metrics_json,updated_at) VALUES(?,?,?)", workspace, json(value), value.updated_at); imported += 1; present += 1;
        } else if (kind === "memory-tier-state") {
          const workspace = text(value.workspace_id); const memory = text(value.memory_id); if (!workspace || !memory || !text(value.tier) || !iso(value.updated_at)) throw new Error("invalid tier"); expected += 1; if (Boolean(db.prepare("SELECT 1 FROM memory_tier_states WHERE workspace_id=? AND memory_id=?").get(workspace, memory))) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_tier_states(workspace_id,memory_id,tier,access_count,consecutive_hits,activation_score,last_accessed_at,last_promoted_at,last_demoted_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", workspace, memory, value.tier, Number(value.access_count) || 0, Number(value.consecutive_hits) || 0, Number(value.activation_score) || 0, nullable(value.last_accessed_at), nullable(value.last_promoted_at), nullable(value.last_demoted_at), value.updated_at); imported += 1; present += 1;
        } else if (kind === "memory-operations") {
          const workspace = text(value.workspace_id); const completed = nullable(value.completed_at) || nullable(value.scanned_at); if (!workspace || !completed) throw new Error("invalid operation result"); const operation = input.path.includes("last-integrity") ? "integrity" : input.path.includes("last-retention") ? "retention" : input.path.includes("last-key-rotation") ? "key_rotation" : input.path.includes("purge-") ? "purge" : "operation"; const id = text(value.report_id) || text(value.purge_id) || `${operation}:${completed}`; expected += 1; if (count("memory_operation_results", "operation_id", id)) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_operation_results(operation_id,workspace_id,operation_kind,result_json,completed_at) VALUES(?,?,?,?,?)", id, workspace, operation, json(value), completed); imported += 1; present += 1;
        } else {
          const id = text(value.sync_id); if (!id || !text(value.workspace_id) || !text(value.source_id) || !text(value.status) || !iso(value.completed_at)) throw new Error("invalid sync run"); expected += 1; if (count("memory_sync_runs", "sync_id", id)) { skipped_existing += 1; present += 1; continue; } write("INSERT INTO memory_sync_runs(sync_id,workspace_id,source_id,status,received,created,updated,deleted,conflicts,skipped,cursor,error,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", id, value.workspace_id, value.source_id, value.status, Number(value.received) || 0, Number(value.created) || 0, Number(value.updated) || 0, Number(value.deleted) || 0, Number(value.conflicts) || 0, Number(value.skipped) || 0, nullable(value.cursor), nullable(value.error), value.completed_at); imported += 1; present += 1;
        }
      } catch { quarantined += 1; }
    }
  });
  return { source_records, imported, skipped_existing, quarantined, parity_ok: quarantined === 0 && expected === present };
}
