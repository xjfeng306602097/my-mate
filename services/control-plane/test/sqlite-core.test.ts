import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { cloneAndSwapSqliteDatabase, restoreSqliteDatabase } from "../src/db/clone-and-swap.js";
import { assertStorageHealthy, inspectStorageHealth, sampleStorageHealth } from "../src/db/health.js";
import { applyRegisteredSchemaMigrations, applySchemaMigrations } from "../src/db/migration-runner.js";
import { createHash } from "node:crypto";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import {
  beginDataMigrationRun,
  completeDataMigrationRun,
  recordCompatibilityUsage,
  recordDataMigrationItem,
  recordProjectionCheckpoint,
  runRegisteredDomainBackfill,
  setDomainCutover,
} from "../src/data-migrations/migration-runner.js";

function temporaryDatabase(name: string): { root: string; databasePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `my-mate-${name}-`));
  return { root, databasePath: path.join(root, "control-plane.sqlite3") };
}

function withDatabase(name: string, callback: (database: ReturnType<typeof openRelationalDatabase>, root: string, databasePath: string) => void): void {
  const { root, databasePath } = temporaryDatabase(name);
  const database = openRelationalDatabase(databasePath);
  try {
    callback(database, root, databasePath);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("sqlite core applies append-only system migrations with a verified ledger", () => {
  withDatabase("core", (database) => {
    const first = applySchemaMigrations(database, {
      appVersion: "test-build",
      now: () => new Date("2026-08-17T00:00:00.000Z"),
    });
    assert.deepEqual(first.map((entry) => entry.migration_id), ["0001"]);
    assert.equal(first[0]?.app_version, "test-build");
    assert.equal(applySchemaMigrations(database).length, 1);
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
      .map((row) => String((row as { name: string }).name));
    for (const table of [
      "schema_migrations", "data_migration_runs", "data_migration_items", "domain_cutovers",
      "projection_checkpoints", "storage_health_samples", "compatibility_usage",
    ]) assert.ok(tables.includes(table), `missing ${table}`);
  });
});

test("sqlite core detects historical migration checksum drift", () => {
  withDatabase("checksum", (database, root) => {
    const migrations = path.join(root, "migrations");
    fs.mkdirSync(migrations);
    fs.writeFileSync(path.join(migrations, "0001-system.sql"), "CREATE TABLE checksum_probe (id TEXT PRIMARY KEY);\n", "utf8");
    applySchemaMigrations(database, { migrationsPath: migrations });
    fs.writeFileSync(path.join(migrations, "0001-system.sql"), "CREATE TABLE checksum_probe (id TEXT PRIMARY KEY, changed INTEGER);\n", "utf8");
    assert.throws(() => applySchemaMigrations(database, { migrationsPath: migrations }), /Checksum mismatch/u);
  });
});

test("registered schema migrations apply in stable order and are idempotent", () => {
  withDatabase("registered-schema", (database) => {
    applySchemaMigrations(database);
    database.exec("CREATE TABLE registered_order (step TEXT PRIMARY KEY)");
    const descriptor = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");
    const registrations = [
      { id: "registry:0002", canonicalSql: "CREATE TABLE registry_second (id TEXT PRIMARY KEY);", checksum: descriptor("CREATE TABLE registry_second (id TEXT PRIMARY KEY);"), apply: (db: ReturnType<typeof openRelationalDatabase>) => { db.prepare("INSERT INTO registered_order(step) VALUES(?)").run("second"); db.exec("CREATE TABLE registry_second (id TEXT PRIMARY KEY)"); } },
      { id: "registry:0001", canonicalSql: "CREATE TABLE registry_first (id TEXT PRIMARY KEY);", checksum: descriptor("CREATE TABLE registry_first (id TEXT PRIMARY KEY);"), apply: (db: ReturnType<typeof openRelationalDatabase>) => { db.prepare("INSERT INTO registered_order(step) VALUES(?)").run("first"); db.exec("CREATE TABLE registry_first (id TEXT PRIMARY KEY)"); } },
    ];
    const applied = applyRegisteredSchemaMigrations(database, registrations, { appVersion: "registered-test", now: () => new Date("2026-08-18T00:00:00.000Z") });
    assert.deepEqual(database.prepare("SELECT step FROM registered_order ORDER BY rowid").all().map((row) => String((row as { step: string }).step)), ["first", "second"]);
    assert.deepEqual(applied.map((entry) => entry.migration_id), ["0001", "registry:0001", "registry:0002"]);
    assert.equal(applyRegisteredSchemaMigrations(database, [...registrations].reverse()).length, 3);
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM registered_order").get() as { count: number }).count, 2);
  });
});

test("registered schema migration checksum drift and invalid descriptor fail closed", () => {
  withDatabase("registered-checksum", (database) => {
    applySchemaMigrations(database);
    const canonicalSql = "CREATE TABLE registry_drift (id TEXT PRIMARY KEY);";
    const checksum = createHash("sha256").update(canonicalSql, "utf8").digest("hex");
    const registration = { id: "registry:0001", canonicalSql, checksum, apply: (db: ReturnType<typeof openRelationalDatabase>) => db.exec(canonicalSql) };
    applyRegisteredSchemaMigrations(database, [registration]);
    assert.throws(() => applyRegisteredSchemaMigrations(database, [{ ...registration, canonicalSql: "CREATE TABLE registry_drift (id TEXT PRIMARY KEY, changed INTEGER);" }]), /Checksum mismatch/u);
    assert.throws(() => applyRegisteredSchemaMigrations(database, [{ ...registration, id: "registry:0001", checksum: "0".repeat(64) }]), /Checksum mismatch/u);
    assert.throws(() => applyRegisteredSchemaMigrations(database, [{ ...registration, id: "registry/0002" }]), /namespaced/u);
  });
});

test("registered migration callback and ledger row roll back together", () => {
  withDatabase("registered-failure", (database) => {
    applySchemaMigrations(database);
    const canonicalSql = "CREATE TABLE registry_failure (id TEXT PRIMARY KEY);";
    const checksum = createHash("sha256").update(canonicalSql, "utf8").digest("hex");
    assert.throws(() => applyRegisteredSchemaMigrations(database, [{ id: "registry:0001", canonicalSql, checksum, apply: (db: ReturnType<typeof openRelationalDatabase>) => { db.exec(canonicalSql); throw new Error("injected registered failure"); } }]), /injected registered failure/u);
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE migration_id='registry:0001'").get() as { count: number }).count, 0);
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='registry_failure'").get() as { count: number }).count, 0);
  });
});

test("sqlite core transaction coordinator nests savepoints and rolls back only failed work", () => {
  withDatabase("transaction", (database) => {
    database.exec("CREATE TABLE transaction_probe (id TEXT PRIMARY KEY)");
    database.transaction(() => {
      database.prepare("INSERT INTO transaction_probe(id) VALUES(?)").run("outer-before");
      assert.throws(() => database.transaction(() => {
        database.prepare("INSERT INTO transaction_probe(id) VALUES(?)").run("inner");
        throw new Error("injected nested failure");
      }), /injected nested failure/u);
      database.prepare("INSERT INTO transaction_probe(id) VALUES(?)").run("outer-after");
    });
    assert.deepEqual(database.prepare("SELECT id FROM transaction_probe ORDER BY id").all().map((entry) => ({ ...(entry as object) })), [
      { id: "outer-after" }, { id: "outer-before" },
    ]);
  });
});

test("data migration metadata preserves item attempts, cutover source and compatibility telemetry", () => {
  withDatabase("metadata", (database) => {
    applySchemaMigrations(database);
    const digest = "a".repeat(64);
    const run = beginDataMigrationRun(database, {
      migrationRunId: "migration-run-1", domain: "conversation", operation: "shadow_compare", sourceDigest: digest, sourceCount: 1,
      now: () => new Date("2026-08-17T00:00:00.000Z"),
    });
    recordDataMigrationItem(database, { migrationRunId: run.migration_run_id, entityKey: "session-1", status: "mismatched", sourceDigest: digest, mismatchPaths: ["$.messages[0]"], now: () => new Date("2026-08-17T00:01:00.000Z") });
    recordDataMigrationItem(database, { migrationRunId: run.migration_run_id, entityKey: "session-1", status: "matched", sourceDigest: digest, targetDigest: digest, now: () => new Date("2026-08-17T00:02:00.000Z") });
    completeDataMigrationRun(database, { migrationRunId: run.migration_run_id, status: "completed", targetDigest: digest, targetCount: 1, now: () => new Date("2026-08-17T00:03:00.000Z") });
    setDomainCutover(database, { domain: "conversation", phase: "shadow", watermark: "42", updatedBy: "test", now: () => new Date("2026-08-17T00:04:00.000Z") });
    recordProjectionCheckpoint(database, { projectionName: "conversation_fts", sourceSequence: "42", sourceDigest: digest, now: () => new Date("2026-08-17T00:04:00.000Z") });
    recordCompatibilityUsage(database, { key: "conversation.json_reader", reads: 2, writerVersion: "test", now: () => new Date("2026-08-17T00:04:00.000Z") });
    const item = { ...(database.prepare("SELECT status, attempts, mismatch_paths_json FROM data_migration_items").get() as { status: string; attempts: number; mismatch_paths_json: string | null }) };
    assert.deepEqual(item, { status: "matched", attempts: 2, mismatch_paths_json: null });
    assert.deepEqual({ ...(database.prepare("SELECT phase, primary_source, watermark FROM domain_cutovers").get() as object) }, { phase: "shadow", primary_source: "json_records", watermark: "42" });
    assert.deepEqual({ ...(database.prepare("SELECT read_count, write_count FROM compatibility_usage").get() as object) }, { read_count: 2, write_count: 0 });
  });
});

test("storage health samples integrity and foreign-key results", () => {
  withDatabase("health", (database) => {
    applySchemaMigrations(database);
    assert.equal(assertStorageHealthy(database).integrityStatus, "ok");
    sampleStorageHealth(database, { migrationStatus: "schema_current", sampleId: "health-1", now: () => new Date("2026-08-17T00:00:00.000Z") });
    assert.deepEqual({ ...(database.prepare("SELECT integrity_status, foreign_key_violations FROM storage_health_samples WHERE sample_id = ?").get("health-1") as object) }, { integrity_status: "ok", foreign_key_violations: 0 });
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare("INSERT INTO data_migration_items(migration_run_id, entity_key, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
      .run("missing-run", "orphan", "failed", "2026-08-17T00:00:00.000Z", "2026-08-17T00:00:00.000Z");
    database.exec("PRAGMA foreign_keys = ON");
    assert.equal(inspectStorageHealth(database).foreignKeyViolations.length, 1);
    assert.throws(() => assertStorageHealthy(database), /foreign_key_check/u);
  });
});

test("clone-and-swap keeps a backup and rollback restores it", () => {
  const { root, databasePath } = temporaryDatabase("swap");
  const stagedPath = path.join(root, "control-plane.next.sqlite3");
  const backupPath = path.join(root, "control-plane.backup.sqlite3");
  const failedPath = path.join(root, "control-plane.failed.sqlite3");
  let database = openRelationalDatabase(databasePath);
  try {
    applySchemaMigrations(database);
    database.exec("CREATE TABLE swap_probe (value TEXT NOT NULL)");
    database.prepare("INSERT INTO swap_probe(value) VALUES(?)").run("before");
  } finally {
    database.close();
  }
  cloneAndSwapSqliteDatabase({
    sourcePath: databasePath, stagedPath, backupPath,
    prepareStaged: (staged) => staged.prepare("INSERT INTO swap_probe(value) VALUES(?)").run("after"),
  });
  database = openRelationalDatabase(databasePath);
  try {
    assert.deepEqual(database.prepare("SELECT value FROM swap_probe ORDER BY value").all().map((entry) => ({ ...(entry as object) })), [{ value: "after" }, { value: "before" }]);
  } finally { database.close(); }
  restoreSqliteDatabase({ targetPath: databasePath, backupPath, failedPath });
  database = openRelationalDatabase(databasePath);
  try {
    assert.deepEqual(database.prepare("SELECT value FROM swap_probe").all().map((entry) => ({ ...(entry as object) })), [{ value: "before" }]);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("read-only relational access cannot mutate or create a database", () => {
  const { root, databasePath } = temporaryDatabase("readonly");
  let database = openRelationalDatabase(databasePath);
  try {
    applySchemaMigrations(database);
  } finally { database.close(); }
  const readonly = openRelationalDatabase(databasePath, { readonlyPath: true });
  try {
    assert.equal(Number((readonly.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count), 1);
    assert.throws(() => readonly.exec("CREATE TABLE must_not_exist (id TEXT)"), /readonly|attempt to write|SQLITE_READONLY/ui);
  } finally {
    readonly.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.throws(() => openRelationalDatabase(path.join(root, "missing.sqlite3"), { readonlyPath: true }));
});

test("registered domain backfills are transactional and idempotent over an existing KV database", () => {
  withDatabase("registered-backfill", (database) => {
    // Simulates a pre-existing SQLite KV install: the system migration must
    // add metadata without modifying the legacy json_records contents.
    database.exec(`CREATE TABLE json_records (
      path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL
    )`);
    database.prepare("INSERT INTO json_records(path, parent_path, name, json_text) VALUES (?, ?, ?, ?)")
      .run("sessions/s1.json", "sessions", "s1.json", '{"session_id":"s1"}');
    applySchemaMigrations(database);
    database.exec("CREATE TABLE test_backfill_target (entity_key TEXT PRIMARY KEY, copied_json TEXT NOT NULL)");
    const items = database.prepare("SELECT path, json_text FROM json_records ORDER BY path").all()
      .map((row) => ({ ...(row as { path: string; json_text: string }) }));
    let invocations = 0;
    const registration = {
      domain: "conversation", readerVersion: "kv-v1", sourceDigest: "b".repeat(64), items,
      entityKey: (item: { path: string }) => item.path,
      sourceDigestForItem: () => "c".repeat(64),
      migrateItem: ({ database: target, item }: { database: ReturnType<typeof openRelationalDatabase>; item: { path: string; json_text: string } }) => {
        invocations += 1;
        target.prepare("INSERT INTO test_backfill_target(entity_key, copied_json) VALUES (?, ?)").run(item.path, item.json_text);
        return { status: "migrated" as const, targetDigest: "d".repeat(64) };
      },
      targetDigest: "d".repeat(64),
    };
    const first = runRegisteredDomainBackfill(database, registration);
    assert.equal(first.reusedCompletedRun, false);
    assert.equal(first.processedItems, 1);
    assert.equal(invocations, 1);
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM json_records").get() as { count: number }).count, 1);
    const repeated = runRegisteredDomainBackfill(database, registration);
    assert.equal(repeated.reusedCompletedRun, true);
    assert.equal(invocations, 1);
    assert.deepEqual({ ...(database.prepare("SELECT status, source_count, target_count FROM data_migration_runs").get() as object) }, {
      status: "completed", source_count: 1, target_count: 1,
    });
  });
});

test("failed registered backfills leave failure evidence and can resume with the same deterministic run", () => {
  withDatabase("registered-backfill-retry", (database) => {
    applySchemaMigrations(database);
    database.exec("CREATE TABLE test_retry_target (entity_key TEXT PRIMARY KEY)");
    let fail = true;
    const registration = {
      domain: "workflow", readerVersion: "kv-v1", sourceDigest: "e".repeat(64), items: [{ key: "dag-1" }],
      entityKey: (item: { key: string }) => item.key,
      migrateItem: ({ database: target, item }: { database: ReturnType<typeof openRelationalDatabase>; item: { key: string } }) => {
        if (fail) throw new Error("injected target write failure");
        target.prepare("INSERT INTO test_retry_target(entity_key) VALUES (?)").run(item.key);
        return { status: "migrated" as const, targetDigest: "f".repeat(64) };
      },
    };
    assert.throws(() => runRegisteredDomainBackfill(database, registration), /injected target write failure/u);
    assert.deepEqual({ ...(database.prepare("SELECT status, error_code FROM data_migration_runs").get() as object) }, { status: "failed", error_code: "backfill_failed" });
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM test_retry_target").get() as { count: number }).count, 0);
    fail = false;
    const resumed = runRegisteredDomainBackfill(database, registration);
    assert.equal(resumed.reusedCompletedRun, false);
    assert.deepEqual({ ...(database.prepare("SELECT status, attempts FROM data_migration_items").get() as object) }, { status: "migrated", attempts: 2 });
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM test_retry_target").get() as { count: number }).count, 1);
  });
});
