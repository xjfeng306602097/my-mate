import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { DATA_DIR } from "../src/config.js";
import {
  createJsonStorageBackend,
  migratePhysicalFileJsonToSqlite,
  readFileJsonMigrationManifest,
  resolveJsonStorageBackendSelection,
  rollbackFileJsonMigration,
  type JsonStorageBackend,
} from "../src/storage-backend.js";
import { resetTestRoot } from "./helpers.js";

class FaultInjectingSqliteBackend implements JsonStorageBackend {
  readonly kind = "sqlite";
  private readonly records = new Map<string, unknown>();
  private failPath: string | null = null;

  seed(filePath: string, value: unknown): void {
    this.records.set(path.resolve(filePath), structuredClone(value));
  }

  failNextWrite(filePath: string): void {
    this.failPath = path.resolve(filePath);
  }

  ensureDir(): void {}
  exists(filePath: string): boolean { return this.records.has(path.resolve(filePath)); }
  listDirs(): string[] { return []; }
  listJsonFiles(): string[] { return []; }
  listJsonFilesPage(): string[] { return []; }
  readJson<T>(filePath: string): T {
    if (!this.records.has(path.resolve(filePath))) throw new Error(`Missing record: ${filePath}`);
    return structuredClone(this.records.get(path.resolve(filePath))) as T;
  }
  writeJson(filePath: string, data: unknown): void {
    const target = path.resolve(filePath);
    if (this.failPath === target) {
      this.failPath = null;
      throw new Error("injected migration write failure");
    }
    this.records.set(target, structuredClone(data));
  }
  removeJson(filePath: string): void { this.records.delete(path.resolve(filePath)); }
  transaction<T>(callback: () => T): T { return callback(); }
}

function writePhysicalJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("storage selection defaults fresh installs to SQLite and preserves legacy or incomplete migrations", () => {
  resetTestRoot();
  const fresh = path.join(DATA_DIR, "fresh-selection");
  const legacy = path.join(DATA_DIR, "legacy-selection");
  const existing = path.join(DATA_DIR, "existing-sqlite-selection");
  const existingWithMirror = path.join(DATA_DIR, "existing-sqlite-with-json-mirror");
  const incomplete = path.join(DATA_DIR, "incomplete-selection");
  fs.mkdirSync(fresh, { recursive: true });
  writePhysicalJson(path.join(legacy, "sessions", "legacy.json"), { legacy: true });
  fs.mkdirSync(path.join(existing, "_storage"), { recursive: true });
  fs.writeFileSync(path.join(existing, "_storage", "control-plane.sqlite3"), "", "utf8");
  fs.mkdirSync(path.join(existingWithMirror, "_storage"), { recursive: true });
  fs.writeFileSync(path.join(existingWithMirror, "_storage", "control-plane.sqlite3"), "", "utf8");
  writePhysicalJson(path.join(existingWithMirror, "provider-connections", "mirrored.json"), { mirrored: true });
  writePhysicalJson(path.join(incomplete, "sessions", "legacy.json"), { legacy: true });
  writePhysicalJson(path.join(incomplete, "_storage", "file-json-migration.json"), {
    schema_version: 2,
    status: "failed",
    records: [],
  });

  assert.deepEqual(resolveJsonStorageBackendSelection("", fresh), { kind: "sqlite", reason: "fresh_install" });
  assert.deepEqual(resolveJsonStorageBackendSelection("", legacy), { kind: "file-json", reason: "legacy_file_json" });
  assert.deepEqual(resolveJsonStorageBackendSelection("", existing), { kind: "sqlite", reason: "existing_sqlite" });
  assert.deepEqual(resolveJsonStorageBackendSelection("", existingWithMirror), { kind: "sqlite", reason: "existing_sqlite" });
  assert.deepEqual(resolveJsonStorageBackendSelection("", incomplete), { kind: "file-json", reason: "migration_incomplete" });
  assert.deepEqual(resolveJsonStorageBackendSelection("file-json", fresh), { kind: "file-json", reason: "explicit" });
});

test("Node SQLite helper works without adding --experimental-sqlite to the parent process", () => {
  const previousRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  resetTestRoot();
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage", "no-parent-flag.sqlite3");
  try {
    const backend = createJsonStorageBackend("sqlite");
    const target = path.join(DATA_DIR, "sessions", "node-helper.json");
    backend.writeJson(target, { ok: true });
    assert.deepEqual(backend.readJson(target), { ok: true });
    assert.deepEqual(backend.listJsonFiles(path.dirname(target)).map((file) => path.basename(file)), ["node-helper.json"]);
    if (!process.execArgv.includes("--experimental-sqlite")) {
      assert.equal(backend.diagnostics?.().helper_mode, "subprocess");
    }
  } finally {
    if (previousRuntime === undefined) delete process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
    else process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = previousRuntime;
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
  }
});

test("schema-v2 migration verifies aggregate digests and restores both backends on rollback", () => {
  const previousRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  resetTestRoot();
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage", "rollback.sqlite3");
  try {
    const sourcePath = path.join(DATA_DIR, "sessions", "migration-record.json");
    const target = createJsonStorageBackend("sqlite");
    target.writeJson(sourcePath, { revision: "sqlite-before" });
    writePhysicalJson(sourcePath, { revision: "file-source" });

    const complete = migratePhysicalFileJsonToSqlite({
      storage: target,
      dataDir: DATA_DIR,
      now: () => new Date("2026-08-16T16:00:00.000Z"),
    });
    assert.equal(complete.schema_version, 2);
    assert.equal(complete.status, "complete");
    if (complete.schema_version !== 2) throw new Error("Expected schema-v2 migration manifest.");
    assert.equal(complete.source_digest, complete.backup_digest);
    assert.equal(complete.source_digest, complete.target_digest);
    assert.equal(complete.verified_count, 1);
    assert.deepEqual(target.readJson(sourcePath), { revision: "file-source" });
    assert.deepEqual(migratePhysicalFileJsonToSqlite({ storage: target, dataDir: DATA_DIR }), complete);

    // Simulate a crash after the SQLite transaction committed but before the
    // terminal manifest. A retry must restore the original target snapshot
    // before creating its new migration attempt.
    const manifestPath = path.join(DATA_DIR, "_storage", "file-json-migration.json");
    writePhysicalJson(manifestPath, { ...complete, status: "prepared", completed_at: null });
    const retried = migratePhysicalFileJsonToSqlite({
      storage: target,
      dataDir: DATA_DIR,
      now: () => new Date("2026-08-16T16:30:00.000Z"),
    });
    assert.equal(retried.status, "complete");
    assert.deepEqual(target.readJson(sourcePath), { revision: "file-source" });
    if (retried.schema_version !== 2) throw new Error("Expected retried schema-v2 migration manifest.");

    // Simulate a crash after file-json was restored and rollback_prepared was
    // persisted but before the SQLite target snapshot was restored.
    writePhysicalJson(manifestPath, { ...retried, status: "rollback_prepared", rolled_back_at: null });

    const rolledBack = rollbackFileJsonMigration({
      storage: target,
      dataDir: DATA_DIR,
      now: () => new Date("2026-08-16T17:00:00.000Z"),
    });
    assert.equal(rolledBack.status, "rolled_back");
    assert.deepEqual(target.readJson(sourcePath), { revision: "sqlite-before" });
    assert.deepEqual(JSON.parse(fs.readFileSync(sourcePath, "utf8")), { revision: "file-source" });
    assert.deepEqual(resolveJsonStorageBackendSelection("", DATA_DIR), { kind: "file-json", reason: "migration_rolled_back" });
  } finally {
    if (previousRuntime === undefined) delete process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
    else process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = previousRuntime;
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
  }
});

test("failed migration restores target records and leaves legacy selection fail-closed", () => {
  resetTestRoot();
  const firstPath = path.join(DATA_DIR, "sessions", "first.json");
  const secondPath = path.join(DATA_DIR, "sessions", "second.json");
  writePhysicalJson(firstPath, { source: 1 });
  writePhysicalJson(secondPath, { source: 2 });
  const target = new FaultInjectingSqliteBackend();
  target.seed(firstPath, { previous: 1 });
  target.failNextWrite(secondPath);

  assert.throws(() => migratePhysicalFileJsonToSqlite({
    storage: target,
    dataDir: DATA_DIR,
    now: () => new Date("2026-08-16T18:00:00.000Z"),
  }), /injected migration write failure/u);
  assert.deepEqual(target.readJson(firstPath), { previous: 1 });
  assert.equal(target.exists(secondPath), false);
  const manifest = readFileJsonMigrationManifest(DATA_DIR);
  assert.equal(manifest?.status, "failed");
  assert.deepEqual(resolveJsonStorageBackendSelection("", DATA_DIR), { kind: "file-json", reason: "migration_incomplete" });
  assert.deepEqual(JSON.parse(fs.readFileSync(secondPath, "utf8")), { source: 2 });
});
