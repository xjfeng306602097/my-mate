import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { DATA_DIR } from "../src/config.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { pendingHumanLoopSessions, scheduleHumanLoop, settleHumanLoop } from "../src/human-loop-outbox.js";
import { resetTestRoot } from "./helpers.js";

const databasePath = () => process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage/control-plane.sqlite3");
function seedOldSchema() {
  const database = openRelationalDatabase(databasePath());
  try {
    database.exec("CREATE TABLE human_loop_outbox (workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(workspace_id,session_id)) STRICT");
    database.prepare("INSERT INTO human_loop_outbox VALUES(?,?,?)").run("default", "legacy-wakeup", new Date().toISOString());
  } finally { database.close(); }
}
async function child(input: Record<string, string>) {
  const result = await promisify(execFile)(process.execPath, ["--experimental-sqlite", "--import", "tsx", path.resolve("test/fixtures/human-loop-outbox-worker.ts"), JSON.stringify(input)], {
    windowsHide: true, env: { ...process.env, MY_MATE_DATA_DIR: DATA_DIR, MY_MATE_SQLITE_PATH: databasePath() },
  });
  return JSON.parse(result.stdout) as ReturnType<typeof pendingHumanLoopSessions>;
}

test("old outbox rows migrate without losing pending work or acknowledging new work", () => {
  resetTestRoot(); seedOldSchema();
  const legacy = pendingHumanLoopSessions()[0]!;
  assert.equal(legacy.session_id, "legacy-wakeup");
  scheduleHumanLoop("default", legacy.session_id);
  const current = pendingHumanLoopSessions()[0]!;
  assert.notEqual(current.revision, legacy.revision);
  settleHumanLoop("default", legacy.session_id, legacy.revision);
  assert.equal(pendingHumanLoopSessions()[0]?.revision, current.revision);
  settleHumanLoop("default", legacy.session_id, current.revision);
  assert.deepEqual(pendingHumanLoopSessions(), []);
});

test("a stale acknowledgement from another process preserves updated and reinserted wakeups", async () => {
  resetTestRoot(); scheduleHumanLoop("default", "cross-process");
  const first = pendingHumanLoopSessions()[0]!;
  const second = (await child({ action: "schedule", workspaceId: "default", sessionId: first.session_id }))[0]!;
  settleHumanLoop("default", first.session_id, first.revision);
  assert.equal(pendingHumanLoopSessions()[0]?.revision, second.revision);
  await child({ action: "settle", workspaceId: "default", sessionId: second.session_id, revision: second.revision });
  scheduleHumanLoop("default", first.session_id);
  const latest = pendingHumanLoopSessions()[0]!;
  const retained = await child({ action: "settle", workspaceId: "default", sessionId: first.session_id, revision: first.revision });
  assert.equal(retained[0]?.revision, latest.revision);
  settleHumanLoop("default", latest.session_id, latest.revision);
  assert.deepEqual(pendingHumanLoopSessions(), []);
});

test("concurrent processes safely upgrade the old outbox schema", async () => {
  resetTestRoot(); seedOldSchema();
  await Promise.all(["a", "b"].map(sessionId => child({ action: "schedule", workspaceId: "default", sessionId })));
  const pending = pendingHumanLoopSessions();
  assert.equal(pending.length, 3);
  for (const item of pending) settleHumanLoop(item.workspace_id, item.session_id, item.revision);
  assert.deepEqual(pendingHumanLoopSessions(), []);
});
