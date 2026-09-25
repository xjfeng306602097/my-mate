import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyConversationAndMemorySchemaMigrations, registerConversationAndMemorySchemaMigrations } from "../src/db/domain-schema-registrations.js";
import { listAppliedSchemaMigrations } from "../src/db/migration-runner.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";

function temporaryDatabase() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-domain-schema-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  return { root, database };
}

test("Conversation and Memory descriptors register in planned domain order and apply idempotently", () => {
  const { root, database } = temporaryDatabase();
  try {
    const registrations = registerConversationAndMemorySchemaMigrations();
    assert.deepEqual(registrations.map((migration) => migration.id), ["conversation:0002", "memory:0005"]);
    assert.ok(registrations.every((migration) => /^[a-f0-9]{64}$/u.test(migration.checksum)));
    const first = applyConversationAndMemorySchemaMigrations(database, { appVersion: "test" });
    assert.deepEqual(first.map((migration) => migration.migration_id), ["conversation:0002", "memory:0005"]);
    const second = applyConversationAndMemorySchemaMigrations(database, { appVersion: "test" });
    assert.deepEqual(second.map((migration) => migration.migration_id), ["conversation:0002", "memory:0005"]);
    assert.equal((database.prepare("SELECT count(*) AS count FROM schema_migrations").get() as { count: number }).count, 2);
    assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get() !== undefined, true);
    assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'").get() !== undefined, true);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Registered domain schemas retain FK enforcement across the shared RelationalDatabase connection", () => {
  const { root, database } = temporaryDatabase();
  try {
    applyConversationAndMemorySchemaMigrations(database);
    assert.equal((database.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
    assert.throws(
      () => database.prepare("INSERT INTO session_messages(message_id,session_id,sequence,role,content,created_at) VALUES('orphan','missing',1,'user','{}','2026-08-18T00:00:00.000Z')").run(),
      /FOREIGN KEY constraint failed/,
    );
    assert.throws(
      () => database.prepare("INSERT INTO memory_sources(memory_id,memory_version,source_ordinal,origin,message_ids_json) VALUES('missing',1,0,'imported','[]')").run(),
      /FOREIGN KEY constraint failed/,
    );
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Applied registration checksum is stable and descriptors are non-empty", () => {
  const { root, database } = temporaryDatabase();
  try {
    const registrations = registerConversationAndMemorySchemaMigrations();
    assert.ok(registrations.every((migration) => (migration.canonicalSql ?? migration.descriptor ?? "").trim().length > 100));
    applyConversationAndMemorySchemaMigrations(database);
    const applied = listAppliedSchemaMigrations(database);
    for (const migration of registrations) assert.equal(applied.find((item) => item.migration_id === migration.id)?.checksum, migration.checksum);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
