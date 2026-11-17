import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { applyAllDomainSchemaMigrations } from "../src/db/all-domain-schema-registrations.js";
import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { claimConversationRequestReceipt } from "../src/conversation-request-receipt-store.js";
import {
  applyRelationalPrimaryStartupMigrations,
  assertRelationalRuntimeStartupGate,
  inspectRelationalRuntimeGate,
} from "../src/relational-runtime-gate.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend, type JsonStorageBackend } from "../src/storage-backend.js";

function restore(value: string | undefined, key: string): void {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

function sqliteBackendStub(): JsonStorageBackend {
  return {
    kind: "sqlite",
    ensureDir() {},
    exists() { return false; },
    listDirs() { return []; },
    listJsonFiles() { return []; },
    listJsonFilesPage() { return []; },
    readJson<T>() { throw new Error("not implemented"); },
    writeJson() {},
    removeJson() {},
  };
}

test("relational startup gate is a no-op when no relational database exists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-empty-"));
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "file-json";
    delete process.env.MY_MATE_SQLITE_PATH;
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    const status = inspectRelationalRuntimeGate();
    assert.equal(status.available, false);
    assert.doesNotThrow(() => assertRelationalRuntimeStartupGate());
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relational startup gate fails closed for an incompatible primary phase", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-primary-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL);
    CREATE TABLE logical_dirs(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL);
    CREATE TABLE schema_migrations(migration_id TEXT PRIMARY KEY, checksum TEXT NOT NULL);
    CREATE TABLE domain_cutovers(domain TEXT PRIMARY KEY, phase TEXT NOT NULL, primary_source TEXT NOT NULL, watermark TEXT, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
    INSERT INTO domain_cutovers(domain,phase,primary_source,watermark,updated_at,updated_by) VALUES('workflow-runtime','relational_primary','relational','1',datetime('now'),'test');
  `);
  db.close();
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    overrideDataDir(root);
    setJsonStorageBackend(sqliteBackendStub());
    const status = inspectRelationalRuntimeGate();
    assert.deepEqual(status.primary_domains, ["workflow-runtime"]);
    assert.equal(status.primary_compatible, false);
    assert.throws(() => assertRelationalRuntimeStartupGate(), /RELATIONAL_STARTUP_GATE_BLOCKED/u);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relational-primary startup upgrades a v6 ledger through the receipt migration without replacing existing data", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-upgrade-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const timestamp = "2026-09-16T00:00:00.000Z";
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    overrideDataDir(root);
    setJsonStorageBackend(sqliteBackendStub());
    const database = openRelationalDatabase(databasePath);
    try {
      applySchemaMigrations(database, { appVersion: "v6" });
      applyAllDomainSchemaMigrations(database, { appVersion: "v7" });
      database.prepare(`INSERT INTO sessions(
        session_id, workspace_id, parent_session_id, root_session_id, status, execution_preference,
        metadata_schema_version, metadata_json, created_at, updated_at, row_version
      ) VALUES (?, ?, NULL, NULL, 'running', 'auto', 1, ?, ?, ?, 1)`).run(
        "session-v6", "workspace-v6", JSON.stringify({ session_id: "session-v6", workspace_id: "workspace-v6", title: "Preserved task" }), timestamp, timestamp,
      );
      database.prepare("INSERT INTO workspaces(workspace_id, name, status, created_by, created_at, updated_at) VALUES (?, ?, 'active', 'test', ?, ?)")
        .run("workspace-v6", "Preserved workspace", timestamp, timestamp);
      database.prepare(`INSERT INTO provider_connections(
        connection_id, workspace_id, name, agent_runtime, provider, protocol, base_url, models_json,
        default_model, model_descriptors_json, max_input_tokens, max_output_tokens,
        context_compression_enabled, context_compression_threshold_percent, max_continuation_rounds,
        max_tool_rounds, credential_source, credential_env, secret_present, verification_json, status,
        metadata_json, metadata_schema_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'codex', 'openai', 'openai-compatible', NULL, ?, ?, ?, 128000, 16000, 1, 75, 8, 32, 'environment', 'OPENAI_API_KEY', 1, NULL, 'active', '{}', 1, ?, ?)`)
        .run("provider-v6", "workspace-v6", "Preserved provider", JSON.stringify(["gpt-test"]), "gpt-test", JSON.stringify([]), timestamp, timestamp);
      database.prepare("INSERT INTO domain_cutovers(domain, phase, primary_source, watermark, updated_at, updated_by) VALUES ('conversation', 'relational_primary', 'relational', '42', ?, 'v6')")
        .run(timestamp);
      database.prepare(`INSERT INTO data_migration_runs(
        migration_run_id, domain, operation, status, source_count, target_count, started_at, completed_at
      ) VALUES ('conversation-v6-backfill', 'conversation', 'backfill', 'completed', 1, 1, ?, ?)`)
        .run(timestamp, timestamp);
      database.exec("DROP TABLE conversation_request_receipts");
      database.prepare("DELETE FROM schema_migrations WHERE migration_id = 'conversation:0023'").run();
    } finally {
      database.close();
    }

    assert.throws(() => assertRelationalRuntimeStartupGate(), /RELATIONAL_STARTUP_GATE_BLOCKED/u);
    applyRelationalPrimaryStartupMigrations();
    assert.doesNotThrow(() => assertRelationalRuntimeStartupGate());

    const upgraded = openRelationalDatabase(databasePath, { readonlyPath: true });
    try {
      assert.equal(Boolean(upgraded.prepare("SELECT 1 FROM schema_migrations WHERE migration_id = 'conversation:0023'").get()), true);
      assert.equal(Boolean(upgraded.prepare("SELECT 1 FROM conversation_request_receipts").get()), false);
      assert.equal((upgraded.prepare("SELECT title FROM (SELECT json_extract(metadata_json, '$.title') AS title FROM sessions WHERE session_id = 'session-v6')").get() as { title: string }).title, "Preserved task");
      assert.equal((upgraded.prepare("SELECT name FROM provider_connections WHERE connection_id = 'provider-v6'").get() as { name: string }).name, "Preserved provider");
    } finally {
      upgraded.close();
    }
    const claimed = claimConversationRequestReceipt({
      workspaceId: "workspace-v6",
      sessionId: "session-v6",
      requestId: "upgrade-receipt",
      requestDigest: "a".repeat(64),
      leaseId: "lease-upgrade",
    });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.receipt.request_id, "upgrade-receipt");

    const guarded = openRelationalDatabase(databasePath);
    try {
      guarded.prepare("INSERT INTO schema_migrations(migration_id, checksum, applied_at, duration_ms, app_version) VALUES ('future:9999', ?, ?, 0, 'future')")
        .run("f".repeat(64), timestamp);
    } finally {
      guarded.close();
    }
    assert.throws(() => applyRelationalPrimaryStartupMigrations(), /unknown relational migration ledger entries: future:9999/u);
    const drifted = openRelationalDatabase(databasePath);
    try {
      drifted.prepare("DELETE FROM schema_migrations WHERE migration_id = 'future:9999'").run();
      drifted.prepare("UPDATE schema_migrations SET checksum = ? WHERE migration_id = 'conversation:0023'").run("0".repeat(64));
    } finally {
      drifted.close();
    }
    assert.throws(() => applyRelationalPrimaryStartupMigrations(), /Checksum mismatch for registered relational migration conversation:0023/u);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
