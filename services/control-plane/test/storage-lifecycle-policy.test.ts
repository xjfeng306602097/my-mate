import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  assessStorageCapacity,
  compactStorage,
  getStorageLifecycleHealth,
  planStorageCompaction,
  resolveStorageLifecyclePolicy,
} from "../src/storage-lifecycle-policy.js";
import {
  createJsonStorageBackend,
  getJsonStorageBackend,
  getJsonStorageBackendHealth,
} from "../src/storage-backend.js";
import { DATA_DIR } from "../src/config.js";
import { resetTestRoot } from "./helpers.js";

function writeFile(filePath: string, content: string, mtime: Date): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  fs.utimesSync(filePath, mtime, mtime);
}

test("capacity thresholds are configurable and surface warning and critical health", () => {
  resetTestRoot();
  const payload = path.join(DATA_DIR, "sessions", "capacity.json");
  writeFile(payload, "x".repeat(120), new Date("2026-08-15T00:00:00.000Z"));

  const warning = assessStorageCapacity({
    dataDir: DATA_DIR,
    backendKind: "file-json",
    policy: { warning_bytes: 100, critical_bytes: 200 },
  });
  assert.equal(warning.status, "warning");
  assert.equal(warning.alert?.code, "storage_capacity_warning");

  const critical = getStorageLifecycleHealth({
    dataDir: DATA_DIR,
    backendKind: "sqlite",
    policy: { warning_bytes: 50, critical_bytes: 100 },
  });
  assert.equal(critical.capacity.status, "critical");
  assert.equal(critical.capacity.alert?.code, "storage_capacity_critical");
  assert.equal(critical.retention.canonical_records_auto_delete, false);
  assert.ok(critical.capacity.used_bytes >= 120);
});

test("compaction dry-run and execution only remove rebuildable data, stale temp files, and empty directories", () => {
  resetTestRoot();
  const backend = createJsonStorageBackend("file-json");
  const now = new Date("2026-08-16T12:00:00.000Z");
  const canonical = path.join(DATA_DIR, "sessions", "canonical.json");
  const derived = path.join(DATA_DIR, "observability-run-index", "run-1.json");
  const staleTemp = path.join(DATA_DIR, "_storage", "leftover.tmp");
  const emptyDirectory = path.join(DATA_DIR, "orphan-empty", "nested");
  backend.writeJson(canonical, { session_id: "canonical" });
  backend.writeJson(derived, { run_id: "run-1" });
  writeFile(staleTemp, "stale", new Date("2026-08-14T00:00:00.000Z"));
  fs.mkdirSync(emptyDirectory, { recursive: true });

  const options = {
    dataDir: DATA_DIR,
    backendKind: backend.kind,
    storage: backend,
    now,
    policy: { temporary_file_max_age_ms: 24 * 60 * 60 * 1000 },
  };
  const plan = planStorageCompaction(options);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.canonical_records_protected, true);
  assert.deepEqual(plan.candidates.map((candidate) => candidate.kind).sort(), [
    "derived_index",
    "empty_directory",
    "empty_directory",
    "stale_temporary_file",
  ]);
  assert.equal(backend.exists(canonical), true);
  assert.equal(backend.exists(derived), true);
  assert.equal(fs.existsSync(staleTemp), true);

  const result = compactStorage({ ...options, dryRun: false });
  assert.equal(result.dry_run, false);
  assert.equal(result.errors.length, 0);
  assert.equal(result.removed.length, 4);
  assert.equal(backend.exists(canonical), true);
  assert.equal(backend.exists(derived), false);
  assert.equal(fs.existsSync(staleTemp), false);
  assert.equal(fs.existsSync(emptyDirectory), false);
});

test("SQLite logical derived entries are compacted through the backend while canonical records remain", () => {
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  resetTestRoot();
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage", "lifecycle.sqlite3");
  try {
    const backend = createJsonStorageBackend("sqlite");
    const canonical = path.join(DATA_DIR, "sessions", "sqlite-canonical.json");
    const derived = path.join(DATA_DIR, "_indexes", "session-recall", "journal.json");
    backend.writeJson(canonical, { session_id: "sqlite-canonical" });
    backend.writeJson(derived, { records: [] });

    const result = compactStorage({
      dataDir: DATA_DIR,
      backendKind: backend.kind,
      storage: backend,
      dryRun: false,
      now: new Date("2026-08-16T12:00:00.000Z"),
    });
    assert.equal(result.errors.length, 0);
    assert.ok(result.removed.some((candidate) => candidate.path === derived));
    assert.equal(backend.exists(canonical), true);
    assert.equal(backend.exists(derived), false);
  } finally {
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
    if (previousRuntime === undefined) delete process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
    else process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = previousRuntime;
  }
});

test("invalid capacity ordering remains fail-safe and environment configuration is applied", () => {
  const policy = resolveStorageLifecyclePolicy({
    MY_MATE_STORAGE_CAPACITY_WARNING_BYTES: "200",
    MY_MATE_STORAGE_CAPACITY_CRITICAL_BYTES: "100",
    MY_MATE_STORAGE_TEMPORARY_FILE_MAX_AGE_MS: "1234",
  });
  assert.equal(policy.warning_bytes, 200);
  assert.equal(policy.critical_bytes, 201);
  assert.equal(policy.temporary_file_max_age_ms, 1234);
});

test("storage health reads the latest audited capacity sample without rescanning data", () => {
  resetTestRoot();
  const backend = getJsonStorageBackend();
  backend.writeJson(path.join(DATA_DIR, "_storage", "maintenance", "latest.json"), {
    schema_version: 1,
    sampled_at: "2026-08-17T00:00:00.000Z",
    operation: "status",
    capacity: {
      used_bytes: 150,
      warning_bytes: 100,
      critical_bytes: 200,
      status: "warning",
      alert: { code: "storage_capacity_warning" },
      data_directory: "must-not-be-projected",
    },
  });

  const maintenance = getJsonStorageBackendHealth().maintenance;
  assert.equal(maintenance?.sampled_at, "2026-08-17T00:00:00.000Z");
  assert.equal(maintenance?.capacity?.status, "warning");
  assert.equal(maintenance?.capacity?.used_bytes, 150);
  assert.equal("data_directory" in (maintenance?.capacity || {}), false);
});
