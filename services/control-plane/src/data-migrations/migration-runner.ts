import { createHash, randomUUID } from "node:crypto";
import type { RelationalDatabase } from "../db/sqlite-database.js";

export type DataMigrationOperation = "backfill" | "shadow_compare" | "cutover" | "rollback" | "repair";
export type DataMigrationStatus = "running" | "completed" | "failed" | "rolled_back" | "cancelled";
export type DataMigrationItemStatus = "pending" | "migrated" | "matched" | "mismatched" | "skipped" | "failed" | "quarantined";

export interface DataMigrationRun {
  migration_run_id: string;
  domain: string;
  operation: DataMigrationOperation;
  status: DataMigrationStatus;
  source_digest: string | null;
  target_digest: string | null;
  source_count: number;
  target_count: number;
  reader_version: string | null;
  error_code: string | null;
  error_detail: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface RegisteredBackfillItemResult {
  status: Extract<DataMigrationItemStatus, "migrated" | "matched" | "skipped" | "quarantined">;
  targetDigest?: string | null;
  mismatchPaths?: string[];
}

export interface RegisteredDomainBackfill<Item> {
  /** Domain table owner, for example "conversation" or "workflow". */
  domain: string;
  /** Bump when the source reader/canonical serializer changes. */
  readerVersion: string;
  /** Canonical digest of the complete source snapshot. */
  sourceDigest: string;
  items: Iterable<Item>;
  entityKey: (item: Item) => string;
  sourceDigestForItem?: (item: Item) => string | null | undefined;
  /**
   * Must make only SQLite work. Provider/filesystem effects belong behind a
   * durable intent/outbox and must never run inside this callback.
   */
  migrateItem: (input: { database: RelationalDatabase; item: Item; migrationRunId: string }) => RegisteredBackfillItemResult;
  targetDigest?: string | null;
  now?: () => Date;
}

export interface RegisteredBackfillResult {
  migrationRunId: string;
  reusedCompletedRun: boolean;
  processedItems: number;
  targetCount: number;
}

function validateDigest(value: string | null | undefined, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error(`${name} must be a lowercase SHA-256 digest.`);
  return value;
}

function validateDomain(domain: string): string {
  const normalized = domain.trim();
  if (!normalized) throw new Error("Data migration domain is required.");
  return normalized;
}

function readRun(database: RelationalDatabase, migrationRunId: string): DataMigrationRun | null {
  const value = database.prepare(`SELECT migration_run_id, domain, operation, status, source_digest, target_digest,
    source_count, target_count, reader_version, error_code, error_detail, started_at, completed_at
    FROM data_migration_runs WHERE migration_run_id = ?`).get(migrationRunId);
  return value && typeof value === "object" && !Array.isArray(value) ? value as DataMigrationRun : null;
}

function registeredBackfillRunId(input: { domain: string; readerVersion: string; sourceDigest: string }): string {
  const stableInput = `${input.domain}\u0000${input.readerVersion}\u0000${input.sourceDigest}`;
  return `backfill_${createHash("sha256").update(stableInput, "utf8").digest("hex").slice(0, 32)}`;
}

function assertRunMatchesRegistration(run: DataMigrationRun, input: {
  domain: string; readerVersion: string; sourceDigest: string; sourceCount: number;
}): void {
  if (
    run.domain !== input.domain || run.operation !== "backfill" || run.reader_version !== input.readerVersion ||
    run.source_digest !== input.sourceDigest || run.source_count !== input.sourceCount
  ) {
    throw new Error(`Registered backfill ${run.migration_run_id} does not match its domain/source registration.`);
  }
}

/**
 * Runs an in-database domain backfill as one transaction with its run/item
 * evidence.  The deterministic run id makes a completed source snapshot a
 * no-op on restart; a failed or interrupted run is retried under the same
 * evidence chain.  This does not change the current JSON/KV authority.
 */
export function runRegisteredDomainBackfill<Item>(database: RelationalDatabase, registration: RegisteredDomainBackfill<Item>): RegisteredBackfillResult {
  const domain = validateDomain(registration.domain);
  const sourceDigest = validateDigest(registration.sourceDigest, "sourceDigest");
  if (!sourceDigest) throw new Error("Registered domain backfill requires a sourceDigest.");
  const readerVersion = registration.readerVersion.trim();
  if (!readerVersion) throw new Error("Registered domain backfill requires a readerVersion.");
  const items = [...registration.items];
  const entityKeys = items.map((item) => registration.entityKey(item));
  if (entityKeys.some((entityKey) => !entityKey)) {
    throw new Error("Registered domain backfill produced an empty entity key.");
  }
  if (new Set(entityKeys).size !== entityKeys.length) {
    const first = new Map<string, number>();
    const duplicates: string[] = [];
    entityKeys.forEach((key, index) => {
      const previous = first.get(key);
      if (previous === undefined) first.set(key, index);
      else if (duplicates.length < 20) duplicates.push(`${key} (items ${previous},${index})`);
    });
    throw new Error(`Registered domain backfill ${domain} contains duplicate entity keys: ${duplicates.join(", ")}`);
  }
  const migrationRunId = registeredBackfillRunId({ domain, readerVersion, sourceDigest });
  const now = registration.now || (() => new Date());
  let currentEntityKey: string | null = null;
  let processedItems = 0;
  let targetCount = 0;
  try {
    return database.transaction(() => {
      const existing = readRun(database, migrationRunId);
      if (existing) {
        assertRunMatchesRegistration(existing, { domain, readerVersion, sourceDigest, sourceCount: items.length });
        if (existing.status === "completed") {
          return { migrationRunId, reusedCompletedRun: true, processedItems: 0, targetCount: existing.target_count };
        }
        if (existing.status !== "running") {
          database.prepare(`UPDATE data_migration_runs SET status = 'running', error_code = NULL, error_detail = NULL,
            completed_at = NULL WHERE migration_run_id = ?`).run(migrationRunId);
        }
      } else {
        beginDataMigrationRun(database, {
          migrationRunId, domain, operation: "backfill", sourceDigest, sourceCount: items.length, readerVersion, now,
        });
      }
      for (const [index, item] of items.entries()) {
        currentEntityKey = entityKeys[index] || null;
        if (!currentEntityKey) throw new Error("Registered domain backfill produced an empty entity key.");
        const result = registration.migrateItem({ database, item, migrationRunId });
        recordDataMigrationItem(database, {
          migrationRunId, entityKey: currentEntityKey, status: result.status,
          sourceDigest: registration.sourceDigestForItem?.(item) || null,
          targetDigest: result.targetDigest || null, mismatchPaths: result.mismatchPaths, now,
        });
        processedItems += 1;
        if (result.status === "migrated" || result.status === "matched") targetCount += 1;
      }
      completeDataMigrationRun(database, {
        migrationRunId, status: "completed", targetDigest: registration.targetDigest || null, targetCount, now,
      });
      return { migrationRunId, reusedCompletedRun: false, processedItems, targetCount };
    });
  } catch (error) {
    const errorDetail = error instanceof Error ? error.message : String(error);
    // The successful per-item audit is atomic with the target writes.  Save a
    // separate, minimal failure record so an interrupted run remains visible
    // and can resume without treating JSON/KV as a silent fallback.
    database.transaction(() => {
      const existing = readRun(database, migrationRunId);
      if (!existing) {
        beginDataMigrationRun(database, {
          migrationRunId, domain, operation: "backfill", sourceDigest, sourceCount: items.length, readerVersion, now,
        });
      } else {
        assertRunMatchesRegistration(existing, { domain, readerVersion, sourceDigest, sourceCount: items.length });
        if (existing.status === "completed") return;
        if (existing.status !== "running") {
          database.prepare("UPDATE data_migration_runs SET status = 'running', completed_at = NULL WHERE migration_run_id = ?").run(migrationRunId);
        }
      }
      if (currentEntityKey) {
        recordDataMigrationItem(database, {
          migrationRunId, entityKey: currentEntityKey, status: "failed",
          sourceDigest: null, errorCode: "backfill_item_failed", errorDetail, now,
        });
      }
      completeDataMigrationRun(database, {
        migrationRunId, status: "failed", targetCount: 0, errorCode: "backfill_failed", errorDetail, now,
      });
    });
    throw error;
  }
}

export function beginDataMigrationRun(database: RelationalDatabase, input: {
  migrationRunId?: string;
  domain: string;
  operation: DataMigrationOperation;
  sourceDigest?: string | null;
  sourceCount?: number;
  readerVersion?: string | null;
  now?: () => Date;
}): DataMigrationRun {
  const now = (input.now || (() => new Date()))().toISOString();
  const record: DataMigrationRun = {
    migration_run_id: input.migrationRunId || randomUUID(), domain: validateDomain(input.domain), operation: input.operation,
    status: "running", source_digest: validateDigest(input.sourceDigest, "sourceDigest"), target_digest: null,
    source_count: Math.max(0, Math.floor(input.sourceCount || 0)), target_count: 0,
    reader_version: input.readerVersion || null, error_code: null, error_detail: null, started_at: now, completed_at: null,
  };
  database.prepare(`INSERT INTO data_migration_runs(
    migration_run_id, domain, operation, status, source_digest, target_digest, source_count, target_count,
    reader_version, error_code, error_detail, started_at, completed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...Object.values(record));
  return record;
}

export function recordDataMigrationItem(database: RelationalDatabase, input: {
  migrationRunId: string;
  entityKey: string;
  status: DataMigrationItemStatus;
  sourceDigest?: string | null;
  targetDigest?: string | null;
  mismatchPaths?: string[];
  errorCode?: string | null;
  errorDetail?: string | null;
  now?: () => Date;
}): void {
  if (!input.migrationRunId || !input.entityKey) throw new Error("migrationRunId and entityKey are required.");
  const now = (input.now || (() => new Date()))().toISOString();
  database.prepare(`INSERT INTO data_migration_items(
    migration_run_id, entity_key, source_digest, target_digest, status, mismatch_paths_json,
    error_code, error_detail, first_seen_at, last_seen_at, attempts
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(migration_run_id, entity_key) DO UPDATE SET
    source_digest = excluded.source_digest, target_digest = excluded.target_digest, status = excluded.status,
    mismatch_paths_json = excluded.mismatch_paths_json, error_code = excluded.error_code,
    error_detail = excluded.error_detail, last_seen_at = excluded.last_seen_at, attempts = data_migration_items.attempts + 1`)
    .run(input.migrationRunId, input.entityKey, validateDigest(input.sourceDigest, "sourceDigest"), validateDigest(input.targetDigest, "targetDigest"),
      input.status, input.mismatchPaths ? JSON.stringify(input.mismatchPaths) : null, input.errorCode || null, input.errorDetail || null, now, now);
}

export function completeDataMigrationRun(database: RelationalDatabase, input: {
  migrationRunId: string;
  status: Exclude<DataMigrationStatus, "running">;
  targetDigest?: string | null;
  targetCount?: number;
  errorCode?: string | null;
  errorDetail?: string | null;
  now?: () => Date;
}): void {
  const now = (input.now || (() => new Date()))().toISOString();
  const result = database.prepare(`UPDATE data_migration_runs SET
    status = ?, target_digest = ?, target_count = ?, error_code = ?, error_detail = ?, completed_at = ?
    WHERE migration_run_id = ? AND status = 'running'`)
    .run(input.status, validateDigest(input.targetDigest, "targetDigest"), Math.max(0, Math.floor(input.targetCount || 0)), input.errorCode || null, input.errorDetail || null, now, input.migrationRunId) as { changes?: number };
  if (Number(result.changes || 0) !== 1) throw new Error(`Data migration run ${input.migrationRunId} is not running or does not exist.`);
}

export function setDomainCutover(database: RelationalDatabase, input: {
  domain: string;
  phase: "json_primary" | "backfill" | "shadow" | "relational_primary" | "relational_only" | "compatibility_removed";
  watermark?: string | null;
  updatedBy: string;
  now?: () => Date;
}): void {
  const primary = ["json_primary", "backfill", "shadow"].includes(input.phase) ? "json_records" : "relational";
  database.prepare(`INSERT INTO domain_cutovers(domain, phase, primary_source, watermark, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET phase = excluded.phase, primary_source = excluded.primary_source,
      watermark = excluded.watermark, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .run(validateDomain(input.domain), input.phase, primary, input.watermark || null, (input.now || (() => new Date()))().toISOString(), input.updatedBy || "unknown");
}

export function recordProjectionCheckpoint(database: RelationalDatabase, input: {
  projectionName: string; scopeKey?: string; sourceSequence: string; sourceDigest?: string | null; now?: () => Date;
}): void {
  if (!input.projectionName.trim() || !input.sourceSequence.trim()) throw new Error("projectionName and sourceSequence are required.");
  database.prepare(`INSERT INTO projection_checkpoints(projection_name, scope_key, source_sequence, source_digest, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(projection_name, scope_key) DO UPDATE SET
      source_sequence = excluded.source_sequence, source_digest = excluded.source_digest, updated_at = excluded.updated_at`)
    .run(input.projectionName, input.scopeKey || "", input.sourceSequence, validateDigest(input.sourceDigest, "sourceDigest"), (input.now || (() => new Date()))().toISOString());
}

export function recordCompatibilityUsage(database: RelationalDatabase, input: {
  key: string; reads?: number; writes?: number; readerVersion?: string | null; writerVersion?: string | null; now?: () => Date;
}): void {
  if (!input.key.trim()) throw new Error("Compatibility usage key is required.");
  const reads = Math.max(0, Math.floor(input.reads || 0));
  const writes = Math.max(0, Math.floor(input.writes || 0));
  const now = (input.now || (() => new Date()))().toISOString();
  database.prepare(`INSERT INTO compatibility_usage(
    compatibility_key, read_count, write_count, first_used_at, last_used_at, last_reader_version, last_writer_version
  ) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(compatibility_key) DO UPDATE SET
    read_count = compatibility_usage.read_count + excluded.read_count, write_count = compatibility_usage.write_count + excluded.write_count,
    last_used_at = excluded.last_used_at, last_reader_version = COALESCE(excluded.last_reader_version, compatibility_usage.last_reader_version),
    last_writer_version = COALESCE(excluded.last_writer_version, compatibility_usage.last_writer_version)`)
    .run(input.key, reads, writes, now, now, input.readerVersion || null, input.writerVersion || null);
}
