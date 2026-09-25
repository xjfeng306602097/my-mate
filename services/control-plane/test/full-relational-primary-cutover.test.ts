import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { getDefaultRelationalRuntimeCapabilities } from "../src/relational-runtime-capabilities.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { getSession } from "../src/session-store.js";

function restore(name: string, value: string | undefined): void { if (value === undefined) delete process.env[name]; else process.env[name] = value; }

test("default runtime capability registry can cut over all five domains", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-full-relational-primary-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previousDataDir = DATA_DIR;
  const previousBackend = getJsonStorageBackend();
  const previous = Object.fromEntries(["MY_MATE_DATA_DIR", "MY_MATE_SQLITE_PATH", "MY_MATE_STORAGE_BACKEND", "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"].map((name) => [name, process.env[name]]));
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const database = openRelationalDatabase(databasePath);
    try {
      database.exec("CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL); CREATE TABLE logical_dirs(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL); INSERT INTO logical_dirs(path,parent_path,name) VALUES('','',''); INSERT INTO logical_dirs(path,parent_path,name) VALUES('sessions','','sessions');");
      database.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run("sessions/full-cutover-session.json", "sessions", "full-cutover-session.json", JSON.stringify({ session_id: "full-cutover-session", workspace_id: "default", title: "full cutover", status: "running", created_by: "full-cutover-test", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z", active_run_ids: [], archived: false, hidden: false, metadata: {} }));
    } finally { database.close(); }

    const result = runRelationalCutover({ databasePath, dataDir: root, targetPhase: "relational_primary", updatedBy: "full-cutover-test", runtimeCapabilities: getDefaultRelationalRuntimeCapabilities() });
    assert.deepEqual(result.domains.map((domain) => [domain.domain, domain.phase, domain.parity.ok, domain.parity.quarantined]), [
      ["conversation", "relational_primary", true, 0], ["workflow-runtime", "relational_primary", true, 0], ["registry", "relational_primary", true, 0], ["memory", "relational_primary", true, 0], ["artifact-governance", "relational_primary", true, 0],
    ]);
    const storage = getJsonStorageBackend();
    storage.removeJson(path.join(root, "sessions", "full-cutover-session.json"));
    assert.equal(getSession("full-cutover-session")?.session_id, "full-cutover-session");
  } finally {
    setJsonStorageBackend(previousBackend);
    restore("MY_MATE_DATA_DIR", previous.MY_MATE_DATA_DIR);
    restore("MY_MATE_SQLITE_PATH", previous.MY_MATE_SQLITE_PATH);
    restore("MY_MATE_STORAGE_BACKEND", previous.MY_MATE_STORAGE_BACKEND);
    restore("MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME", previous.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME);
    overrideDataDir(previousDataDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
