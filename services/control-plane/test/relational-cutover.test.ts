import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  getRelationalCutoverStatus,
  rollbackRelationalCutoverToJson,
  runRelationalCutover,
} from "../src/relational-cutover.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { shouldSuppressCompatibilityMutation } from "../src/relational/compatibility-write-gate.js";

function setupKvDatabase(name: string): { root: string; databasePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `my-mate-cutover-${name}-`));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const database = openRelationalDatabase(databasePath);
  try {
    database.exec(`
      CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL);
      CREATE TABLE logical_dirs(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL);
      INSERT INTO logical_dirs(path, parent_path, name) VALUES('', '', '');
    `);
    const session = {
      session_id: "session-cutover", workspace_id: "default", status: "active",
      created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", metadata: {},
    };
    database.prepare("INSERT INTO logical_dirs(path,parent_path,name) VALUES(?,?,?)").run("sessions", "", "sessions");
    database.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)")
      .run("sessions/session-cutover.json", "sessions", "session-cutover.json", JSON.stringify(session));
  } finally { database.close(); }
  return { root, databasePath };
}

test("cutover coordinator backs SQLite KV conversation data into shadow and records durable phase", () => {
  const { root, databasePath } = setupKvDatabase("shadow");
  try {
    const result = runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" });
    assert.equal(result.schemasApplied, true);
    assert.equal(result.domains[0]?.phase, "shadow");
    assert.equal(result.domains[0]?.parity.ok, true);
    const status = getRelationalCutoverStatus(databasePath);
    assert.equal(status.source, "sqlite-kv");
    assert.deepEqual(status.domains, [{
      domain: "conversation", phase: "shadow", primarySource: "json_records", watermark: "1",
      updatedAt: status.domains[0]?.updatedAt, updatedBy: "test",
    }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("relational primary is refused without an active runtime reader/writer and rollback is explicit", () => {
  const { root, databasePath } = setupKvDatabase("primary-gate");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" });
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test" }), /no active registered runtime adapter/u);
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.phase, "shadow");

    const primary = runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, evidence: "test adapter", isActive: () => true },
    } });
    assert.equal(primary.domains[0]?.phase, "relational_primary");
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.primarySource, "relational");

    rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" });
    const status = getRelationalCutoverStatus(databasePath).domains[0];
    assert.equal(status?.phase, "json_primary");
    assert.equal(status?.primarySource, "json_records");
    assert.equal(status?.updatedBy, "rollback-test");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("relational_only is fail-closed outside the completed conversation domain", () => {
  const { root, databasePath } = setupKvDatabase("relational-only-boundary");
  try {
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["memory"], targetPhase: "relational_only", updatedBy: "test" }), /currently implemented only for the conversation domain/u);
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_only", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } }), /must already be relational_primary/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("relational_only never backfills a stale compatibility session over relational authority", () => {
  const { root, databasePath } = setupKvDatabase("relational-only-stale-mirror");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try {
      const original = database.prepare("SELECT metadata_json FROM sessions WHERE session_id='session-cutover'").get() as { metadata_json: string };
      const relationalEnvelope = JSON.parse(original.metadata_json) as Record<string, unknown>;
      relationalEnvelope.status = "completed";
      relationalEnvelope.relation_only_field = "must-survive";
      database.prepare("UPDATE sessions SET status='completed', metadata_json=?, updated_at=? WHERE session_id='session-cutover'")
        .run(JSON.stringify(relationalEnvelope), "2026-09-18T00:00:00.000Z");
    } finally { database.close(); }

    const only = runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_only", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    assert.equal(only.domains[0]?.backfill.performed, false);
    assert.equal(only.domains[0]?.parity.fresh, false);
    assert.equal(only.domains[0]?.parity.basis, "relational_primary_evidence");
    assert.ok(only.domains[0]?.parity.evidenceMigrationRunId);
    const verify = openRelationalDatabase(databasePath, { readonlyPath: true });
    try {
      const row = verify.prepare("SELECT status,metadata_json FROM sessions WHERE session_id='session-cutover'").get() as { status: string; metadata_json: string };
      assert.equal(row.status, "completed");
      assert.equal((JSON.parse(row.metadata_json) as { relation_only_field?: string }).relation_only_field, "must-survive");
    } finally { verify.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("relational_only requires completed relational-primary backfill parity evidence", () => {
  const { root, databasePath } = setupKvDatabase("relational-only-evidence");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try { database.prepare("DELETE FROM data_migration_runs WHERE domain='conversation' AND operation='backfill'").run(); }
    finally { database.close(); }
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_only", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } }), /no completed conversation backfill parity evidence/u);
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.phase, "relational_primary");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("relational-only CLI requires the explicit conversation domain and operates on an isolated fixture", () => {
  const { root, databasePath } = setupKvDatabase("relational-only-cli");
  const env = {
    ...process.env,
    MY_MATE_DATA_DIR: root,
    MY_MATE_SQLITE_PATH: databasePath,
    MY_MATE_STORAGE_BACKEND: "sqlite",
    MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "python",
  };
  const cli = (arguments_: string[]) => spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "src/relational-cutover-cli.ts", ...arguments_], {
    cwd: process.cwd(), env, encoding: "utf8",
  });
  try {
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });

    const result = cli(["relational-only", "--domains", "conversation"]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal((JSON.parse(result.stdout) as { domains: Array<{ phase: string }> }).domains[0]?.phase, "relational_only");

    const missing = cli(["relational-only"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /requires exactly --domains conversation/u);
    const otherDomain = cli(["relational-only", "--domains", "memory"]);
    assert.notEqual(otherDomain.status, 0);
    assert.match(otherDomain.stderr, /requires exactly --domains conversation/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("compatibility writes fail visibly when an existing SQLite authority cannot be inspected", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-cutover-phase-error-"));
  const databasePath = path.join(root, "broken.sqlite3");
  const previousDataDir = DATA_DIR;
  const previousDatabasePath = process.env.MY_MATE_SQLITE_PATH;
  try {
    fs.writeFileSync(databasePath, "not a sqlite database", "utf8");
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    overrideDataDir(root);
    assert.throws(() => shouldSuppressCompatibilityMutation(path.join(root, "sessions", "session.json")), /CONVERSATION_COMPATIBILITY_PHASE_UNAVAILABLE/u);
  } finally {
    if (previousDatabasePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousDatabasePath;
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rollback refuses a torn conversation mirror before changing the cutover phase", () => {
  const { root, databasePath } = setupKvDatabase("rollback-parity");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" });
    runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try {
      database.prepare("UPDATE sessions SET status='completed' WHERE session_id='session-cutover'").run();
    } finally { database.close(); }

    assert.throws(() => rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" }), /RELATIONAL_ROLLBACK_PARITY_FAILED/u);
    const status = getRelationalCutoverStatus(databasePath).domains[0];
    assert.equal(status?.phase, "relational_primary");
    assert.equal(status?.updatedBy, "test");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("multi-domain rollback validates every selected domain before flipping any phase", () => {
  const { root, databasePath } = setupKvDatabase("rollback-atomic");
  try {
    const capabilities = {
      conversation: { reader: true, writer: true, isActive: () => true },
      memory: { reader: true, writer: true, isActive: () => true },
    };
    runRelationalCutover({ databasePath, domains: ["conversation", "memory"], updatedBy: "test" });
    runRelationalCutover({ databasePath, domains: ["conversation", "memory"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: capabilities });
    const database = openRelationalDatabase(databasePath);
    try {
      database.prepare("UPDATE sessions SET status='completed' WHERE session_id='session-cutover'").run();
    } finally { database.close(); }

    assert.throws(() => rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation", "memory"], updatedBy: "rollback-test" }), /RELATIONAL_ROLLBACK_PARITY_FAILED/u);
    const status = getRelationalCutoverStatus(databasePath);
    assert.deepEqual(status.domains.map((domain) => [domain.domain, domain.phase]), [
      ["conversation", "relational_primary"],
      ["memory", "relational_primary"],
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rollback refuses an active relational conversation lease", () => {
  const { root, databasePath } = setupKvDatabase("rollback-active-lease");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" });
    runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try {
      database.prepare(`INSERT INTO conversation_turn_leases(
        lease_id, session_id, lease_generation, fencing_token, owner_id, status, acquired_at, expires_at
      ) VALUES ('rollback-lease', 'session-cutover', 1, 1, 'owner', 'active', ?, ?)`)
        .run("2026-08-18T00:00:00.000Z", "2026-08-18T00:30:00.000Z");
    } finally { database.close(); }

    assert.throws(() => rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" }), /active relational turn lease/u);
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.phase, "relational_primary");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rollback writer lock rejects a concurrent relational lease writer", () => {
  const { root, databasePath } = setupKvDatabase("rollback-lease-writer-lock");
  try {
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], updatedBy: "test" });
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try {
      database.transaction(() => {
        const writer = spawnSync(process.execPath, ["--experimental-sqlite", "-e", `
          const { DatabaseSync } = require("node:sqlite");
          const db = new DatabaseSync(process.argv[1]);
          db.exec("PRAGMA busy_timeout = 100");
          db.prepare("INSERT INTO conversation_turn_leases(lease_id,session_id,lease_generation,fencing_token,owner_id,status,acquired_at,expires_at) VALUES(?,?,?,?,?,?,?,?)").run("concurrent-lease", "session-cutover", 1, 1, "writer", "active", "2026-08-18T00:00:00.000Z", "2026-08-18T00:30:00.000Z");
        `, databasePath], { encoding: "utf8" });
        assert.notEqual(writer.status, 0);
        assert.match(`${writer.stderr}${writer.stdout}`, /database is locked|SQLITE_BUSY/u);
      });
    } finally { database.close(); }
    rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" });
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.phase, "json_primary");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rollback keeps relational authority and restores the old lease tree when the staged lease swap fails", () => {
  const { root, databasePath } = setupKvDatabase("rollback-lease-swap-failure");
  const leaseRoot = path.join(root, "conversation-turn-leases");
  const originalRename = fs.renameSync;
  try {
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], updatedBy: "test" });
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    const database = openRelationalDatabase(databasePath);
    try {
      database.prepare(`INSERT INTO conversation_turn_leases(
        lease_id, session_id, lease_generation, fencing_token, owner_id, status, acquired_at, expires_at
      ) VALUES ('released-lease', 'session-cutover', 1, 1, 'owner', 'released', ?, ?)`)
        .run("2026-08-18T00:00:00.000Z", "2026-08-18T00:00:00.000Z");
      database.prepare(`INSERT INTO conversation_turn_lease_records(lease_id, record_schema_version, record_json, updated_at)
        VALUES ('released-lease', 1, ?, ?)`)
        .run(JSON.stringify({ lease_id: "released-lease", session_id: "session-cutover", workspace_id: "default", fencing_token: 1, owner_id: "owner", acquired_at: "2026-08-18T00:00:00.000Z", heartbeat_at: "2026-08-18T00:00:00.000Z", expires_at: "2026-08-18T00:00:00.000Z", status: "released" }), "2026-08-18T00:00:00.000Z");
    } finally { database.close(); }
    fs.mkdirSync(leaseRoot, { recursive: true });
    fs.writeFileSync(path.join(leaseRoot, "old-tree-marker"), "preserve", "utf8");
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((source, target) => {
      if (String(source).includes(".conversation-turn-leases.rollback-stage-")) throw new Error("injected lease swap failure");
      return originalRename(source, target);
    }) as typeof fs.renameSync;

    assert.throws(() => rollbackRelationalCutoverToJson({ databasePath, domains: ["conversation"], updatedBy: "rollback-test" }), /injected lease swap failure/u);
    assert.equal(getRelationalCutoverStatus(databasePath).domains[0]?.phase, "relational_primary");
    assert.equal(fs.readFileSync(path.join(leaseRoot, "old-tree-marker"), "utf8"), "preserve");
  } finally {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation relational primary refuses an active relational turn lease", () => {
  const { root, databasePath } = setupKvDatabase("active-lease-gate");
  try {
    runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" });
    const database = openRelationalDatabase(databasePath);
    try {
      database.prepare(`INSERT INTO conversation_turn_leases(
        lease_id, session_id, lease_generation, fencing_token, owner_id, status, acquired_at, expires_at
      ) VALUES ('lease-active', 'session-cutover', 4, 9, 'owner', 'active', ?, ?)`)
        .run("2026-08-18T00:00:00.000Z", "2026-08-18T00:30:00.000Z");
      database.prepare(`INSERT INTO conversation_turn_lease_records(lease_id, record_schema_version, record_json, updated_at)
        VALUES ('lease-active', 1, ?, ?)`)
        .run(JSON.stringify({ lease_id: "lease-active", session_id: "session-cutover", workspace_id: "default", fencing_token: 9, owner_id: "owner", acquired_at: "2026-08-18T00:00:00.000Z", heartbeat_at: "2026-08-18T00:00:00.000Z", expires_at: "2026-08-18T00:30:00.000Z", status: "active" }), "2026-08-18T00:00:00.000Z");
    } finally { database.close(); }
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } }), /CONVERSATION_TURN_LEASE_CUTOVER_BLOCKED_RELATIONAL_ACTIVE/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("conversation primary reconciles an identical shadow lease after filesystem release", () => {
  const { root, databasePath } = setupKvDatabase("released-lease-reconcile");
  const leaseDirectory = path.join(root, "conversation-turn-leases", "default");
  const leasePath = path.join(leaseDirectory, "session-cutover.json");
  const active = {
    schema_version: 2, lease_id: "lease-reconciled", lease_generation: 4, fencing_token: 9,
    workspace_id: "default", session_id: "session-cutover", owner_id: "owner",
    acquired_at: "2026-08-18T00:00:00.000Z", heartbeat_at: "2026-08-18T00:00:00.000Z",
    expires_at: "2026-08-18T00:30:00.000Z", status: "active",
  };
  try {
    fs.mkdirSync(leaseDirectory, { recursive: true });
    fs.writeFileSync(leasePath, JSON.stringify(active), "utf8");
    runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], updatedBy: "test" });
    fs.writeFileSync(leasePath, JSON.stringify({ ...active, status: "released", heartbeat_at: "2026-08-18T00:10:00.000Z", expires_at: "2026-08-18T00:10:00.000Z" }), "utf8");
    const primary = runRelationalCutover({ databasePath, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "test", runtimeCapabilities: {
      conversation: { reader: true, writer: true, isActive: () => true },
    } });
    assert.equal(primary.domains[0]?.phase, "relational_primary");
    const database = openRelationalDatabase(databasePath, { readonlyPath: true });
    try {
      assert.equal((database.prepare("SELECT status FROM conversation_turn_leases WHERE lease_id='lease-reconciled'").get() as { status: string }).status, "released");
    } finally { database.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("cutover rejects a non-SQLite-KV source before it creates relational tables", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-cutover-no-kv-"));
  const databasePath = path.join(root, "control-plane.sqlite3");
  try {
    assert.throws(() => runRelationalCutover({ databasePath, domains: ["conversation"], updatedBy: "test" }), /requires the current SQLite KV source/u);
    const database = openRelationalDatabase(databasePath);
    try { assert.equal(Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name='sessions'").get()), false); }
    finally { database.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("dry-run executes against a clone and leaves the live KV database untouched", () => {
  const { root, databasePath } = setupKvDatabase("dry-run");
  try {
    const result = runRelationalCutover({ databasePath, domains: ["conversation"], dryRun: true, updatedBy: "test" });
    assert.equal(result.dryRun, true);
    assert.equal(result.schemasApplied, false);
    assert.equal(result.domains[0]?.phase, "shadow");
    const status = getRelationalCutoverStatus(databasePath);
    assert.deepEqual(status.schemaMigrations, []);
    assert.deepEqual(status.domains, []);
    const database = openRelationalDatabase(databasePath, { readonlyPath: true });
    try { assert.equal(Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name='sessions'").get()), false); }
    finally { database.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
