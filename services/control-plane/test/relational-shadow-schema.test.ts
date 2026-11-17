import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { installAllRelationalShadowSchemas } from "../src/relational/install-shadow-schemas.js";

test("all relational domains install together in shadow mode", () => {
  const database = new DatabaseSync(":memory:");
  installAllRelationalShadowSchemas(database);
  const names = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String((row as { name: string }).name)));
  for (const table of [
    "sessions", "relational_agent_dags", "workspaces", "memories", "relational_artifacts", "relational_audit_events", "relational_schedules",
  ]) assert.ok(names.has(table), `missing relational table ${table}`);
  assert.equal((database.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
  assert.equal((database.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  database.close();
});
