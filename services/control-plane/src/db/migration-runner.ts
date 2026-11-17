import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RelationalDatabase } from "./sqlite-database.js";

export interface SchemaMigration {
  id: string;
  sql: string;
  checksum: string;
}

export interface AppliedSchemaMigration {
  migration_id: string;
  checksum: string;
  applied_at: string;
  duration_ms: number;
  app_version: string | null;
}

export interface ApplySchemaMigrationsOptions {
  migrationsPath?: string;
  appVersion?: string | null;
  now?: () => Date;
}

export interface RegisteredSchemaMigration {
  /** Namespaced, append-only id (for example `registry:0001`). */
  id: string;
  /** Canonical SQL/schema descriptor. It is hashed before execution. */
  canonicalSql?: string;
  /** Alias retained for callers that register a descriptor rather than raw SQL. */
  descriptor?: string;
  checksum: string;
  /** Runs inside the same transaction as its ledger row. */
  apply: (database: RelationalDatabase) => void;
}

export interface ApplyRegisteredSchemaMigrationsOptions {
  appVersion?: string | null;
  now?: () => Date;
}

const migrationName = /^(\d{4,})-([a-z0-9][a-z0-9_-]*)\.sql$/u;

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function row<T extends object>(value: unknown): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected SQLite row.");
  return value as T;
}

export function loadSchemaMigrations(migrationsPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations")): SchemaMigration[] {
  const directory = path.resolve(migrationsPath);
  const migrations = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && migrationName.test(entry.name))
    .map((entry) => {
      const match = migrationName.exec(entry.name);
      if (!match) throw new Error(`Invalid relational migration filename: ${entry.name}`);
      const sql = fs.readFileSync(path.join(directory, entry.name), "utf8");
      if (!sql.trim()) throw new Error(`Relational migration ${entry.name} is empty.`);
      return { id: match[1], sql, checksum: digest(sql) };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  const duplicates = migrations.find((migration, index) => index > 0 && migration.id === migrations[index - 1]?.id);
  if (duplicates) throw new Error(`Duplicate relational migration id: ${duplicates.id}`);
  return migrations;
}

function ensureMigrationLedger(database: RelationalDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      migration_id TEXT PRIMARY KEY NOT NULL,
      checksum TEXT NOT NULL CHECK(length(checksum) = 64),
      applied_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
      app_version TEXT
    );
  `);
}

export function listAppliedSchemaMigrations(database: RelationalDatabase): AppliedSchemaMigration[] {
  ensureMigrationLedger(database);
  return database.prepare(`
    SELECT migration_id, checksum, applied_at, duration_ms, app_version
    FROM schema_migrations ORDER BY migration_id ASC
  `).all().map((value) => row<AppliedSchemaMigration>(value));
}

/** Refuses changed or missing historical migrations; migrations are append-only. */
export function applySchemaMigrations(database: RelationalDatabase, options: ApplySchemaMigrationsOptions = {}): AppliedSchemaMigration[] {
  ensureMigrationLedger(database);
  const now = options.now || (() => new Date());
  const migrations = loadSchemaMigrations(options.migrationsPath);
  const available = new Map(migrations.map((migration) => [migration.id, migration]));
  const applied = listAppliedSchemaMigrations(database);
  for (const entry of applied) {
    const source = available.get(entry.migration_id);
    if (!source) throw new Error(`Applied relational migration ${entry.migration_id} is missing from this application version.`);
    if (source.checksum !== entry.checksum) {
      throw new Error(`Checksum mismatch for relational migration ${entry.migration_id}; applied SQL must never be rewritten.`);
    }
  }
  for (const migration of migrations) {
    if (available.has(migration.id) && applied.some((entry) => entry.migration_id === migration.id)) continue;
    const started = performance.now();
    database.transaction(() => {
      database.exec(migration.sql);
      database.prepare(`
        INSERT INTO schema_migrations(migration_id, checksum, applied_at, duration_ms, app_version)
        VALUES (?, ?, ?, ?, ?)
      `).run(migration.id, migration.checksum, now().toISOString(), Math.max(0, Math.round(performance.now() - started)), options.appVersion || null);
    });
  }
  return listAppliedSchemaMigrations(database);
}

/**
 * Applies code-registered domain schemas without coupling them to the core
 * SQL directory. Registration descriptors are hashed exactly like file SQL;
 * changing a descriptor after it was applied is a fail-closed error. Each
 * callback and its ledger row are committed atomically, and registrations are
 * always ordered by their stable id.
 */
export function applyRegisteredSchemaMigrations(
  database: RelationalDatabase,
  registrations: readonly RegisteredSchemaMigration[],
  options: ApplyRegisteredSchemaMigrationsOptions = {},
): AppliedSchemaMigration[] {
  ensureMigrationLedger(database);
  const now = options.now || (() => new Date());
  // Namespaced IDs retain the numeric append order across domains while the
  // namespace provides a deterministic tie-breaker. Pure lexical ordering
  // would incorrectly apply `artifact:0006` before `conversation:0002`.
  const registeredIdOrder = (id: string): [number, string] => {
    const match = /:(\d{4,})$/u.exec(id);
    return [match ? Number(match[1]) : Number.MAX_SAFE_INTEGER, id];
  };
  const sorted = [...registrations].sort((left, right) => {
    const [leftNumber, leftId] = registeredIdOrder(left.id);
    const [rightNumber, rightId] = registeredIdOrder(right.id);
    return leftNumber - rightNumber || leftId.localeCompare(rightId);
  });
  const ids = new Set<string>();
  for (const migration of sorted) {
    if (!/^[a-z][a-z0-9_.-]*:[0-9]{4,}$/u.test(migration.id)) {
      throw new Error(`Registered relational migration id must be namespaced and append-only: ${migration.id}`);
    }
    if (ids.has(migration.id)) throw new Error(`Duplicate registered relational migration id: ${migration.id}`);
    ids.add(migration.id);
    const canonicalSql = migration.canonicalSql ?? migration.descriptor ?? "";
    if (!canonicalSql.trim()) throw new Error(`Registered relational migration ${migration.id} has an empty descriptor.`);
    if (!/^[a-f0-9]{64}$/u.test(migration.checksum) || digest(canonicalSql) !== migration.checksum) {
      throw new Error(`Checksum mismatch in registered relational migration ${migration.id}; descriptor checksum is invalid.`);
    }
  }
  const applied = listAppliedSchemaMigrations(database);
  const appliedById = new Map(applied.map((entry) => [entry.migration_id, entry]));
  for (const migration of sorted) {
    const previous = appliedById.get(migration.id);
    if (previous) {
      if (previous.checksum !== migration.checksum) {
        throw new Error(`Checksum mismatch for registered relational migration ${migration.id}; applied descriptor must never be rewritten.`);
      }
      continue;
    }
    const started = performance.now();
    database.transaction(() => {
      migration.apply(database);
      database.prepare(`INSERT INTO schema_migrations(migration_id, checksum, applied_at, duration_ms, app_version)
        VALUES (?, ?, ?, ?, ?)`)
        .run(migration.id, migration.checksum, now().toISOString(), Math.max(0, Math.round(performance.now() - started)), options.appVersion || null);
    });
    appliedById.set(migration.id, {
      migration_id: migration.id,
      checksum: migration.checksum,
      applied_at: now().toISOString(),
      duration_ms: Math.max(0, Math.round(performance.now() - started)),
      app_version: options.appVersion || null,
    });
  }
  return listAppliedSchemaMigrations(database);
}
