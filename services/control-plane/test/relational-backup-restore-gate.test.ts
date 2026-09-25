import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applySchemaMigrations } from "../src/db/migration-runner.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { runRelationalBackupRestoreGate } from "../src/relational-backup-restore-gate.js";

test("relational backup/restore gate rehearses swap and rollback without changing source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-"));
  const databasePath = path.join(root, "source.sqlite3");
  const rehearsalDirectory = path.join(root, "rehearsal");
  const database = openRelationalDatabase(databasePath);
  try {
    applySchemaMigrations(database);
    database.exec("CREATE TABLE rehearsal_probe (value TEXT NOT NULL)");
    database.prepare("INSERT INTO rehearsal_probe(value) VALUES (?)").run("before");
  } finally { database.close(); }
  const before = fs.readFileSync(databasePath);
  const result = runRelationalBackupRestoreGate({ databasePath, rehearsalDirectory });
  assert.equal(result.ok, true);
  assert.equal(result.source_digest, result.backup_digest);
  assert.equal(result.source_digest, result.restored_digest);
  assert.equal(result.source_health?.integrityStatus, "ok");
  assert.equal(result.restored_health?.integrityStatus, "ok");
  assert.deepEqual(fs.readFileSync(databasePath), before);
  assert.equal(fs.existsSync(rehearsalDirectory), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("relational backup/restore gate blocks missing or reused rehearsal inputs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-invalid-"));
  const missing = runRelationalBackupRestoreGate({
    databasePath: path.join(root, "missing.sqlite3"),
    rehearsalDirectory: path.join(root, "rehearsal"),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.failure, "RELATIONAL_SOURCE_NOT_FOUND");
  const sourceDatabase = openRelationalDatabase(path.join(root, "source.sqlite3"));
  try { applySchemaMigrations(sourceDatabase); }
  finally { sourceDatabase.close(); }
  const rehearsal = path.join(root, "existing");
  fs.mkdirSync(rehearsal);
  const reused = runRelationalBackupRestoreGate({ databasePath: path.join(root, "source.sqlite3"), rehearsalDirectory: rehearsal });
  assert.equal(reused.ok, false);
  assert.equal(reused.failure, "RELATIONAL_REHEARSAL_DIRECTORY_EXISTS");
  fs.rmSync(root, { recursive: true, force: true });
});

test("relational backup/restore gate fails closed with an active WAL snapshot", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-relational-gate-wal-"));
  const databasePath = path.join(root, "source.sqlite3");
  const rehearsalDirectory = path.join(root, "rehearsal");
  const database = openRelationalDatabase(databasePath);
  try {
    database.exec("CREATE TABLE rehearsal_probe (value TEXT NOT NULL)");
    database.prepare("INSERT INTO rehearsal_probe(value) VALUES (?)").run("active-wal");
    assert.ok(fs.existsSync(`${databasePath}-wal`));
    assert.ok(fs.statSync(`${databasePath}-wal`).size > 0);
    const result = runRelationalBackupRestoreGate({ databasePath, rehearsalDirectory });
    assert.equal(result.ok, false);
    assert.equal(result.failure, "RELATIONAL_SOURCE_WAL_ACTIVE");
    assert.equal(fs.existsSync(rehearsalDirectory), false);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
