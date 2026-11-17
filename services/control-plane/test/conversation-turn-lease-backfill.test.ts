import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  assertConversationTurnLeaseMigrationSafe,
  backfillConversationTurnLeases,
  readConversationTurnLeaseSources,
} from "../src/data-migrations/domain-backfills/conversation-backfill.js";
import { applyConversationRelationalSchema } from "../src/relational/conversation/schema.js";
import { applyConversationPrimarySchema } from "../src/relational/conversation/primary-schema.js";

const ISO = "2026-08-18T00:00:00.000Z";

function setup() {
  const database = new DatabaseSync(":memory:");
  applyConversationRelationalSchema(database);
  applyConversationPrimarySchema(database);
  database.prepare(`INSERT INTO sessions(session_id, workspace_id, status, execution_preference, metadata_json, created_at, updated_at)
    VALUES ('session-1', 'workspace-1', 'draft', 'auto', '{}', ?, ?)`).run(ISO, ISO);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-turn-lease-backfill-"));
  const directory = path.join(root, encodeURIComponent("workspace-1"));
  fs.mkdirSync(directory, { recursive: true });
  return { database, root, directory };
}

function writeJson(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
}

test("filesystem lease backfill preserves active generation/fencing and carries a higher legacy fence forward", () => {
  const { database, root, directory } = setup();
  try {
    const leasePath = path.join(directory, `${encodeURIComponent("session-1")}.json`);
    writeJson(leasePath, {
      schema_version: 2, lease_id: "lease-legacy", lease_generation: 4, fencing_token: 7,
      workspace_id: "workspace-1", session_id: "session-1", owner_id: "owner-1", owner_host: "host-a", owner_pid: 99,
      instance_epoch: "epoch-a", request_id: "request-a", acquired_at: ISO, heartbeat_at: "2026-08-18T00:01:00.000Z",
      heartbeat_sequence: 9, ttl_ms: 30_000, expires_at: "2026-08-18T00:31:00.000Z", status: "active",
      cancel_requested_at: null, cancel_reason: null,
    });
    writeJson(path.join(directory, `${encodeURIComponent("session-1")}.fence.json`), { schema_version: 1, fencing_token: 11, updated_at: ISO });
    const result = backfillConversationTurnLeases(database, { root });
    assert.equal(result.counts.imported, 2);
    assert.equal(result.counts.active, 1);
    assert.equal(result.parityOk, true);
    assert.deepEqual({ ...(database.prepare("SELECT lease_generation, fencing_token, status FROM conversation_turn_leases WHERE lease_id='lease-legacy'").get() as object) }, {
      lease_generation: 4, fencing_token: 7, status: "active",
    });
    assert.deepEqual({ ...(database.prepare("SELECT lease_generation, fencing_token, status FROM conversation_turn_leases WHERE fencing_token=11").get() as object) }, {
      lease_generation: 11, fencing_token: 11, status: "expired",
    });
    assert.equal((database.prepare("SELECT record_json FROM conversation_turn_lease_records WHERE lease_id='lease-legacy'").get() as { record_json: string }).record_json.includes('"heartbeat_sequence":9'), true);
    assert.equal(readConversationTurnLeaseSources(root).items.length, 2);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("primary cutover lease safety fails closed for active or malformed filesystem state", () => {
  const { database, root, directory } = setup();
  try {
    writeJson(path.join(directory, `${encodeURIComponent("session-1")}.json`), {
      schema_version: 2, lease_id: "lease-active", fencing_token: 3, workspace_id: "workspace-1", session_id: "session-1",
      owner_id: "owner", acquired_at: ISO, heartbeat_at: ISO, expires_at: "2026-08-18T00:30:00.000Z", status: "active",
    });
    assert.throws(() => assertConversationTurnLeaseMigrationSafe(root), /CONVERSATION_TURN_LEASE_CUTOVER_BLOCKED_ACTIVE/);
    fs.writeFileSync(path.join(directory, "bad.json"), "not-json", "utf8");
    assert.throws(() => assertConversationTurnLeaseMigrationSafe(root), /CONVERSATION_TURN_LEASE_BACKFILL_INVALID/);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lease backfill reconciles the same active fence to a terminal filesystem release", () => {
  const { database, root, directory } = setup();
  const leasePath = path.join(directory, `${encodeURIComponent("session-1")}.json`);
  const active = {
    schema_version: 2, lease_id: "lease-release", lease_generation: 4, fencing_token: 7,
    workspace_id: "workspace-1", session_id: "session-1", owner_id: "owner-1",
    acquired_at: ISO, heartbeat_at: ISO, expires_at: "2026-08-18T00:30:00.000Z", status: "active",
  };
  try {
    writeJson(leasePath, active);
    assert.equal(backfillConversationTurnLeases(database, { root }).parityOk, true);
    writeJson(leasePath, { ...active, status: "released", heartbeat_at: "2026-08-18T00:10:00.000Z", expires_at: "2026-08-18T00:10:00.000Z" });
    const reconciled = backfillConversationTurnLeases(database, { root });
    assert.equal(reconciled.parityOk, true);
    assert.equal(reconciled.quarantine.length, 0);
    assert.equal((database.prepare("SELECT status FROM conversation_turn_leases WHERE lease_id='lease-release'").get() as { status: string }).status, "released");
    assert.equal((database.prepare("SELECT count(*) AS count FROM conversation_turn_lease_events WHERE lease_id='lease-release' AND event_type='released'").get() as { count: number }).count, 1);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
