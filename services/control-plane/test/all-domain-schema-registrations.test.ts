import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyRegisteredSchemaMigrations, applySchemaMigrations } from "../src/db/migration-runner.js";
import { applyAllDomainSchemaMigrations, ALL_DOMAIN_SCHEMA_REGISTRATIONS } from "../src/db/all-domain-schema-registrations.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";

test("all domain schemas append to the core ledger in stable order and replay idempotently", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-all-domain-schema-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  try {
    applySchemaMigrations(database, { appVersion: "test" });
    const first = applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    // The callbacks execute in numeric suffix order; the ledger query itself
    // remains lexically sorted for backwards-compatible diagnostics.
    const expectedIds = ["0001", ...ALL_DOMAIN_SCHEMA_REGISTRATIONS.map((migration) => migration.id)].sort();
    assert.deepEqual(first.map((migration) => migration.migration_id), expectedIds);
    const second = applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    assert.deepEqual(second.map((migration) => migration.migration_id), expectedIds);
    assert.equal(ALL_DOMAIN_SCHEMA_REGISTRATIONS.every((migration) => /^[a-f0-9]{64}$/u.test(migration.checksum)), true);
    for (const table of ["sessions", "conversation_action_records", "conversation_event_records", "conversation_turn_lease_records", "relational_agent_dags", "workspaces", "memories", "relational_artifacts"]) {
      assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    }
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation 0017 repairs only legacy orphan session placeholders", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-session-repair-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  try {
    applySchemaMigrations(database, { appVersion: "test" });
    const beforeRepair = ALL_DOMAIN_SCHEMA_REGISTRATIONS.filter((migration) => migration.id !== "conversation:0017");
    applyRegisteredSchemaMigrations(database, beforeRepair, { appVersion: "test" });
    const timestamp = "2026-08-17T08:00:00.000Z";
    const placeholder = JSON.stringify({ legacy_orphan_session: true, source_paths: ["conversation-events/orphan/1.json"] });
    database.prepare(`INSERT INTO sessions(
      session_id, workspace_id, parent_session_id, root_session_id, status, execution_preference,
      metadata_schema_version, metadata_json, created_at, updated_at, row_version
    ) VALUES (?, ?, NULL, NULL, 'archived', 'auto', 1, ?, ?, ?, 1)`)
      .run("orphan", "workspace-1", placeholder, timestamp, timestamp);

    applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    const repaired = database.prepare("SELECT status, metadata_json, row_version FROM sessions WHERE session_id = 'orphan'").get() as { status: string; metadata_json: string; row_version: number };
    const envelope = JSON.parse(repaired.metadata_json) as Record<string, unknown>;
    assert.equal(repaired.status, "completed");
    assert.equal(repaired.row_version, 2);
    assert.equal(envelope.session_id, "orphan");
    assert.equal(envelope.workspace_id, "workspace-1");
    assert.equal(envelope.archived, true);
    assert.equal(envelope.hidden, true);
    assert.equal((envelope.metadata as Record<string, unknown>).legacy_orphan_session, true);

    applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    assert.equal((database.prepare("SELECT row_version FROM sessions WHERE session_id = 'orphan'").get() as { row_version: number }).row_version, 2);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workflow 0018 marks the original retained-event DAG parent shape", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workflow-placeholder-repair-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  try {
    applySchemaMigrations(database, { appVersion: "test" });
    applyRegisteredSchemaMigrations(database, ALL_DOMAIN_SCHEMA_REGISTRATIONS.filter((migration) => migration.id !== "workflow:0018"), { appVersion: "test" });
    const timestamp = "2026-08-17T08:00:00.000Z";
    database.prepare(`INSERT INTO relational_workflow_runs(workflow_run_id,workspace_id,status,revision,created_at,updated_at,metadata_json)
      VALUES ('retained-dag','default','completed',1,?,?,?)`).run(timestamp, timestamp, JSON.stringify({ legacy_placeholder: true }));
    const original = JSON.stringify({ dag_id: "retained-dag", nodes: [{ node_id: "node-1", status: "completed" }], edges: [] });
    database.prepare(`INSERT INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at,finished_at)
      VALUES ('retained-dag','retained-dag','default','completed',1,?,?,?,?)`).run(original, timestamp, timestamp, timestamp);
    database.prepare(`INSERT INTO relational_workflow_runs(workflow_run_id,workspace_id,status,revision,created_at,updated_at,metadata_json)
      VALUES ('unmarked-dag','default','completed',1,?,?,?)`).run(timestamp, timestamp, JSON.stringify({ source: "business" }));
    const unmarkedOriginal = JSON.stringify({ dag_id: "unmarked-dag", nodes: [{ node_id: "node-2", status: "completed" }], edges: [] });
    database.prepare(`INSERT INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at,finished_at)
      VALUES ('unmarked-dag','unmarked-dag','default','completed',1,?,?,?,?)`).run(unmarkedOriginal, timestamp, timestamp, timestamp);

    applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    const repaired = database.prepare("SELECT state_json FROM relational_agent_dags WHERE dag_id='retained-dag'").get() as { state_json: string };
    assert.equal((JSON.parse(repaired.state_json) as Record<string, unknown>).legacy_placeholder, true);
    assert.equal((database.prepare("SELECT state_json FROM relational_agent_dags WHERE dag_id='unmarked-dag'").get() as { state_json: string }).state_json, unmarkedOriginal);
    const first = repaired.state_json;
    applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    assert.equal((database.prepare("SELECT state_json FROM relational_agent_dags WHERE dag_id='retained-dag'").get() as { state_json: string }).state_json, first);
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workflow 0026 upgrades existing Agent results and accepts partial handoffs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-agent-result-partial-schema-"));
  const database = openRelationalDatabase(path.join(root, "control-plane.sqlite3"));
  try {
    applySchemaMigrations(database, { appVersion: "test" });
    const beforePartial = ALL_DOMAIN_SCHEMA_REGISTRATIONS.filter((migration) => migration.id !== "workflow:0026");
    applyRegisteredSchemaMigrations(database, beforePartial, { appVersion: "test" });
    const timestamp = "2026-10-01T00:00:00.000Z";
    database.prepare(`INSERT INTO relational_workflow_runs(workflow_run_id,workspace_id,status,revision,created_at,updated_at,metadata_json)
      VALUES ('legacy-workflow','default','ready',1,?,?, '{}')`).run(timestamp, timestamp);
    database.prepare(`INSERT INTO relational_agent_dags(dag_id,workflow_run_id,workspace_id,status,revision,state_json,created_at,updated_at)
      VALUES ('legacy-dag','legacy-workflow','default','ready',1,'{}',?,?)`).run(timestamp, timestamp);
    database.prepare(`INSERT INTO relational_agent_dag_nodes(dag_id,node_id,ordinal,status,input_json,created_at,updated_at)
      VALUES ('legacy-dag','legacy-node',0,'completed','{}',?,?)`).run(timestamp, timestamp);
    database.prepare(`INSERT INTO relational_agent_tasks(task_id,workspace_id,dag_id,dag_run_id,node_id,parent_task_id,depth,status,title,objective,assigned_agent_run_id,idempotency_key,record_json,created_at,updated_at)
      VALUES ('legacy-task','default','legacy-dag',NULL,'legacy-node',NULL,0,'completed','Legacy','Legacy',NULL,'legacy-task','{}',?,?)`).run(timestamp, timestamp);
    database.prepare(`INSERT INTO relational_agent_runs(agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at)
      VALUES ('legacy-run','legacy-workflow','legacy-dag','legacy-node','default',1,'workflow_node','completed','{}',?)`).run(timestamp);
    database.prepare(`INSERT INTO relational_agent_results(
      result_id, task_id, agent_run_id, status, summary, output_json, artifact_refs_json, verification_json, error_code, created_at
    ) VALUES ('legacy-result', 'legacy-task', 'legacy-run', 'completed', 'legacy', '{}', '[]', '{}', NULL, ?)`).run(timestamp);

    applyAllDomainSchemaMigrations(database, { appVersion: "test" });
    assert.equal((database.prepare("SELECT status FROM relational_agent_results WHERE result_id='legacy-result'").get() as { status: string }).status, "completed");
    database.prepare(`INSERT INTO relational_agent_runs(agent_run_id,workflow_run_id,dag_id,node_id,workspace_id,attempt,kind,status,metadata_json,created_at)
      VALUES ('legacy-run-partial','legacy-workflow','legacy-dag','legacy-node','default',2,'workflow_node','completed','{}',?)`).run("2026-10-01T00:00:01.000Z");
    database.prepare(`INSERT INTO relational_agent_results(
      result_id, task_id, agent_run_id, status, summary, output_json, artifact_refs_json, verification_json, error_code, created_at
    ) VALUES ('partial-result', 'legacy-task', 'legacy-run-partial', 'partial', 'partial', '{}', '[]', '{}', NULL, ?)`).run("2026-10-01T00:00:01.000Z");
    assert.equal((database.prepare("SELECT status FROM relational_agent_results WHERE result_id='partial-result'").get() as { status: string }).status, "partial");
  } finally {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
