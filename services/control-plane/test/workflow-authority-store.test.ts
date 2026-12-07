import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, overrideDataDir } from "../src/config.js";
import {
  acquireWorkflowAuthorityClaim,
  assertWorkflowAuthorityClaimFence,
  getWorkflowAuthorityClaim,
  releaseWorkflowAuthorityClaim,
  renewWorkflowAuthorityClaim,
} from "../src/workflow-authority-store.js";
import { applyAllDomainSchemaMigrations } from "../src/db/all-domain-schema-registrations.js";
import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("file-json workflow authority claims fence competing schedulers and advance generations", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-authority-file-"));
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "file-json";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("file-json"));

    const first = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-a",
      workflowKey: "session:root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-a",
      ownerId: "runner-a",
      ttlMs: 5_000,
    });
    assert.ok(first);
    assert.equal(first.fencing_token, 1);
    assert.equal(acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-a",
      workflowKey: "session:root",
      authority: "runtime-worker-dispatch",
      targetId: "run-a",
      ownerId: "runtime-b",
      ttlMs: 5_000,
    }), null);
    const reentrant = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-a",
      workflowKey: "session:root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-a",
      ownerId: "runner-a",
      ttlMs: 5_000,
    });
    assert.equal(reentrant?.claim_id, first.claim_id);
    assert.equal(acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-a",
      workflowKey: "session:root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-child",
      ownerId: "runner-a",
      ttlMs: 5_000,
    }), null);
    assert.equal(assertWorkflowAuthorityClaimFence(first), true);

    const renewed = renewWorkflowAuthorityClaim(first, 5_000);
    assert.equal(renewed.ok, true);
    assert.equal(assertWorkflowAuthorityClaimFence(first), true);
    assert.equal(releaseWorkflowAuthorityClaim(first, "test_release"), true);
    assert.equal(assertWorkflowAuthorityClaimFence(first), false);

    const second = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-a",
      workflowKey: "session:root",
      authority: "runtime-worker-dispatch",
      targetId: "run-b",
      ownerId: "runtime-b",
      ttlMs: 5_000,
    });
    assert.ok(second);
    assert.equal(second.fencing_token, 2);
    assert.equal(getWorkflowAuthorityClaim("workspace-a", "session:root")?.claim_id, second.claim_id);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restoreEnv("MY_MATE_STORAGE_BACKEND", previousStorageBackend);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("expired workflow authority claims can be reclaimed while stale owners stay fenced", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-authority-expiry-"));
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "file-json";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    const first = acquireWorkflowAuthorityClaim({ workspaceId: "workspace-a", workflowKey: "session:expiry", authority: "agent-dag-orchestrator", targetId: "dag-a", ownerId: "runner-a", ttlMs: 100 });
    assert.ok(first);
    await new Promise((resolve) => setTimeout(resolve, 140));
    const reclaimed = acquireWorkflowAuthorityClaim({ workspaceId: "workspace-a", workflowKey: "session:expiry", authority: "runtime-worker-dispatch", targetId: "run-b", ownerId: "runner-b", ttlMs: 5_000 });
    assert.ok(reclaimed);
    assert.equal(reclaimed.fencing_token, first.fencing_token + 1);
    assert.equal(assertWorkflowAuthorityClaimFence(first), false);
    assert.deepEqual(renewWorkflowAuthorityClaim(first), { ok: false, reason: "mismatch" });
    assert.equal(releaseWorkflowAuthorityClaim(first, "stale_release"), false);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restoreEnv("MY_MATE_STORAGE_BACKEND", previousStorageBackend);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relational primary workflow authority claims use the same fencing semantics", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-authority-relational-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previous = {
    backend: process.env.MY_MATE_STORAGE_BACKEND,
    sqlitePath: process.env.MY_MATE_SQLITE_PATH,
  };
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const database = openRelationalDatabase(databasePath);
    applySchemaMigrations(database, { appVersion: "authority-test" });
    applyAllDomainSchemaMigrations(database, { appVersion: "authority-test" });
    database.prepare(`INSERT INTO domain_cutovers(domain,phase,primary_source,watermark,updated_at,updated_by)
      VALUES ('workflow-runtime','relational_primary','relational','authority-test',datetime('now'),'test')
      ON CONFLICT(domain) DO UPDATE SET phase=excluded.phase,primary_source=excluded.primary_source,watermark=excluded.watermark`).run();
    database.close();

    const first = acquireWorkflowAuthorityClaim({ workspaceId: "workspace-r", workflowKey: "session:root", authority: "agent-dag-orchestrator", targetId: "dag-r", ownerId: "runner-r", ttlMs: 5_000 });
    assert.ok(first);
    assert.equal(acquireWorkflowAuthorityClaim({ workspaceId: "workspace-r", workflowKey: "session:root", authority: "runtime-worker-dispatch", targetId: "run-r", ownerId: "runtime-r", ttlMs: 5_000 }), null);
    assert.equal(assertWorkflowAuthorityClaimFence(first), true);
    assert.equal(releaseWorkflowAuthorityClaim(first, "relational_release"), true);
    const second = acquireWorkflowAuthorityClaim({ workspaceId: "workspace-r", workflowKey: "session:root", authority: "runtime-worker-dispatch", targetId: "run-r", ownerId: "runtime-r", ttlMs: 5_000 });
    assert.ok(second);
    assert.equal(second.fencing_token, 2);
    assert.equal(assertWorkflowAuthorityClaimFence(first), false);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restoreEnv("MY_MATE_STORAGE_BACKEND", previous.backend);
    restoreEnv("MY_MATE_SQLITE_PATH", previous.sqlitePath);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sqlite-kv workflow authority claims increment fencing tokens monotonically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-authority-sqlite-kv-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previous = {
    backend: process.env.MY_MATE_STORAGE_BACKEND,
    sqlitePath: process.env.MY_MATE_SQLITE_PATH,
  };
  try {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));

    const first = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-kv",
      workflowKey: "session:kv-root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-kv",
      ownerId: "runner-kv",
      ttlMs: 5_000,
    });
    assert.ok(first);
    assert.equal(first.fencing_token, 1);
    assert.equal(releaseWorkflowAuthorityClaim(first, "kv_release_1"), true);

    const second = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-kv",
      workflowKey: "session:kv-root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-kv",
      ownerId: "runner-kv",
      ttlMs: 5_000,
    });
    assert.ok(second);
    assert.equal(second.fencing_token, 2);
    assert.equal(assertWorkflowAuthorityClaimFence(first), false);
    assert.equal(assertWorkflowAuthorityClaimFence(second), true);
    assert.equal(releaseWorkflowAuthorityClaim(second, "kv_release_2"), true);

    const third = acquireWorkflowAuthorityClaim({
      workspaceId: "workspace-kv",
      workflowKey: "session:kv-root",
      authority: "agent-dag-orchestrator",
      targetId: "dag-kv",
      ownerId: "runner-kv",
      ttlMs: 5_000,
    });
    assert.ok(third);
    assert.equal(third.fencing_token, 3);
  } finally {
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(previousBackend);
    restoreEnv("MY_MATE_STORAGE_BACKEND", previous.backend);
    restoreEnv("MY_MATE_SQLITE_PATH", previous.sqlitePath);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
