import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { DATA_DIR } from "../src/config.js";
import { resetTestRoot } from "./helpers.js";

function runStorageChild(
  dataDir: string,
  script: string,
  overrides: Record<string, string | null> = {},
  allowFailure = false,
): Record<string, any> {
  const env: Record<string, string> = {
    ...process.env,
    MY_MATE_DATA_DIR: dataDir,
    MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "node",
    MY_MATE_ALLOW_DEV_IDENTITY: "1",
    MY_MATE_PROVIDER_SECRET_KEY: "fresh-install-e2e-provider-secret",
  } as Record<string, string>;
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  const child = spawnSync(process.execPath, [
    "--experimental-sqlite",
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    script,
  ], {
    cwd: path.resolve("."),
    env,
    encoding: "utf8",
  });
  if (allowFailure) {
    return { status: child.status, output: child.stderr || child.stdout };
  }
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout) as Record<string, any>;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("fresh install health reports in-process SQLite without a migration", () => {
  resetTestRoot();
  const dataDir = path.join(DATA_DIR, "fresh-install-e2e");
  fs.mkdirSync(dataDir, { recursive: true });
  const result = runStorageChild(dataDir, `
    import http from "node:http";
    import { createApp } from "./src/app.ts";
    const server = http.createServer(createApp({ productIntelligenceWatchdog: false }));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const response = await fetch("http://127.0.0.1:" + address.port + "/health");
    const health = await response.json();
    await new Promise((resolve) => server.close(resolve));
    process.stdout.write(JSON.stringify({ status: response.status, storage: health.storage }));
  `, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  });

  assert.equal(result.status, 200);
  assert.equal(result.storage.backend_kind, "sqlite");
  assert.equal(result.storage.selection_reason, "fresh_install");
  assert.equal(result.storage.helper.helper_runtime, "node");
  assert.equal(result.storage.helper.helper_mode, "in-process");
  assert.equal(result.storage.migration, null);
  assert.equal(fs.existsSync(path.join(dataDir, "_storage", "control-plane.sqlite3")), true);
});

test("fresh SQLite keeps registry and memory settings across restart despite compatibility mirrors", () => {
  resetTestRoot();
  const dataDir = path.join(DATA_DIR, "fresh-settings-restart-e2e");
  const write = runStorageChild(dataDir, `
    import { upsertProviderConnection } from "./src/provider-connection-store.ts";
    import { updateMemorySettings } from "./src/memory-settings-store.ts";
    const provider = upsertProviderConnection({
      connection_id: "restart-provider",
      name: "Restart Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      base_url: "https://example.invalid/anthropic",
      default_model: "glm-5.2",
      credential_env: "GLM_API_KEY",
    });
    const memory = updateMemorySettings({ automatic_recall: { max_results: 9 } });
    process.stdout.write(JSON.stringify({ provider: provider.connection_id, memory: memory.automatic_recall.max_results }));
  `, {
    MY_MATE_STORAGE_BACKEND: "sqlite",
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
    GLM_API_KEY: "fresh-settings-e2e-key",
  });
  assert.deepEqual(write, { provider: "restart-provider", memory: 9 });

  const restarted = runStorageChild(dataDir, `
    import { getProviderConnection } from "./src/provider-connection-store.ts";
    import { getMemorySettings } from "./src/memory-settings-store.ts";
    process.stdout.write(JSON.stringify({
      provider: getProviderConnection("restart-provider")?.connection_id || null,
      memory: getMemorySettings().automatic_recall.max_results,
    }));
  `, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
    GLM_API_KEY: "fresh-settings-e2e-key",
  });
  assert.deepEqual(restarted, { provider: "restart-provider", memory: 9 });
});

test("legacy install auto-migrates, survives restart, and can roll back to file-json", () => {
  resetTestRoot();
  const dataDir = path.join(DATA_DIR, "legacy-migration-e2e");
  const sessionPath = path.join(dataDir, "sessions", "legacy-session.json");
  writeJson(sessionPath, { session_id: "legacy-session", title: "Legacy session" });
  const readScript = `
    import path from "node:path";
    import { getJsonStorageBackend, getJsonStorageBackendHealth } from "./src/storage-backend.ts";
    const target = path.join(process.env.MY_MATE_DATA_DIR, "sessions", "legacy-session.json");
    process.stdout.write(JSON.stringify({
      record: getJsonStorageBackend().readJson(target),
      health: getJsonStorageBackendHealth(),
    }));
  `;

  const migrated = runStorageChild(dataDir, readScript, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: "true",
    MY_MATE_SQLITE_PATH: null,
  });
  assert.deepEqual(migrated.record, { session_id: "legacy-session", title: "Legacy session" });
  assert.equal(migrated.health.backend_kind, "sqlite");
  assert.equal(migrated.health.selection_reason, "migration_complete");
  assert.equal(migrated.health.auto_migration, "complete");
  assert.equal(migrated.health.migration.status, "complete");
  assert.equal(migrated.health.migration.rollback_available, true);

  const restarted = runStorageChild(dataDir, readScript, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  });
  assert.deepEqual(restarted.record, migrated.record);
  assert.equal(restarted.health.backend_kind, "sqlite");
  assert.equal(restarted.health.selection_reason, "migration_complete");

  const rolledBack = runStorageChild(dataDir, `
    import path from "node:path";
    import { createJsonStorageBackend, rollbackFileJsonMigration } from "./src/storage-backend.ts";
    const storage = createJsonStorageBackend("sqlite");
    const manifest = rollbackFileJsonMigration({ storage });
    const target = path.join(process.env.MY_MATE_DATA_DIR, "sessions", "legacy-session.json");
    process.stdout.write(JSON.stringify({ status: manifest.status, sqlite_record_exists: storage.exists(target) }));
  `, {
    MY_MATE_STORAGE_BACKEND: "sqlite",
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  });
  assert.equal(rolledBack.status, "rolled_back");
  assert.equal(rolledBack.sqlite_record_exists, false);

  const afterRollback = runStorageChild(dataDir, readScript, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  });
  assert.deepEqual(afterRollback.record, migrated.record);
  assert.equal(afterRollback.health.backend_kind, "file-json");
  assert.equal(afterRollback.health.selection_reason, "migration_rolled_back");
});

test("automatic migration failure fails closed until file-json recovery is explicit", () => {
  resetTestRoot();
  const dataDir = path.join(DATA_DIR, "failed-auto-migration-e2e");
  const corruptPath = path.join(dataDir, "sessions", "corrupt.json");
  fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
  fs.writeFileSync(corruptPath, "{not-valid-json", "utf8");
  const result = runStorageChild(dataDir, `
    import { getJsonStorageBackendHealth } from "./src/storage-backend.ts";
    getJsonStorageBackendHealth();
  `, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: "true",
    MY_MATE_SQLITE_PATH: null,
  }, true);
  assert.equal(result.status, 1);
  assert.match(result.output, /storage_migration_incomplete/u);
  assert.match(result.output, /Refusing to fall back to file-json/u);
  assert.equal(fs.readFileSync(corruptPath, "utf8"), "{not-valid-json");

  writeJson(path.join(dataDir, "_storage", "file-json-migration.json"), {
    schema_version: 2,
    status: "failed",
    records: [],
  });

  const restart = runStorageChild(dataDir, `
    import { getJsonStorageBackendHealth } from "./src/storage-backend.ts";
    getJsonStorageBackendHealth();
  `, {
    MY_MATE_STORAGE_BACKEND: null,
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  }, true);
  assert.equal(restart.status, 1);
  assert.match(restart.output, /storage_migration_incomplete/u);

  const recovery = runStorageChild(dataDir, `
    import { getJsonStorageBackendHealth } from "./src/storage-backend.ts";
    process.stdout.write(JSON.stringify(getJsonStorageBackendHealth()));
  `, {
    MY_MATE_STORAGE_BACKEND: "file-json",
    MY_MATE_STORAGE_AUTO_MIGRATE: null,
    MY_MATE_SQLITE_PATH: null,
  });
  assert.equal(recovery.backend_kind, "file-json");
  assert.equal(recovery.selection_reason, "explicit");
});
