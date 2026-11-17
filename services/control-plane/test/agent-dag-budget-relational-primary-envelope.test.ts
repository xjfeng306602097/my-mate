import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { reserveAgentDagBudget } from "../src/agent-dag-budget-store.js";
import { addAgentDagTask, createAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";

function restore(value: string | undefined, key: string): void {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("relational-primary budget recovery reads the real AgentRun metadata envelope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-budget-envelope-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previousBackend = getJsonStorageBackend();
  const previousDataDir = process.env.MY_MATE_DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const previousProviderSecret = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    // Keep this test's storage adapter out-of-process so Windows can remove
    // the isolated database after the primary-store calls have completed.
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "budget-envelope-test-secret-key-at-least-32";
    overrideDataDir(root);
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));

    const connection = upsertProviderConnection({
      connection_id: "budget-envelope-provider", name: "Budget envelope provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["test-model"], default_model: "test-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "isolated test", duration_ms: 1, model: "test-model" });
    upsertAgentDefinition({
      agentId: "budget-envelope-agent", name: "Budget envelope agent", createdBy: "test", version: {
        role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
    const binding = createAgentBindingSnapshot({ agentId: "budget-envelope-agent" });
    const session = createSession({ title: "Budget envelope", provider_connection_id: binding.provider_connection_id, model: binding.model });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "budget-envelope", title: "Budget envelope", objective: "Exercise real AgentRun envelope recovery", orchestratorBinding: binding, policy: { max_total_agent_runs: 1, max_total_tool_rounds: 1, max_runtime_seconds: 60 }, createdBy: "test" });
    const node = addAgentDagTask({ dag, name: "Envelope node", objective: "Persist a run before its budget projection", binding, idempotencyKey: "budget-envelope-node" });
    const cutover = runRelationalCutover({
      databasePath, dataDir: root, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "budget-envelope-test",
      runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "budget envelope regression" } },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");

    const limits = { agent_runs: 1, tool_rounds: 1, runtime_seconds: 60, tokens: Number.MAX_SAFE_INTEGER };
    const reservation = reserveAgentDagBudget({
      workspaceId: "default", dagId: dag.dag_id, ownerId: "budget-envelope-owner", idempotencyKey: "budget-envelope:1", reservationId: "budget-envelope-reservation", nodeId: node.node.node_id, executionGeneration: 1, reserved: { agent_runs: 1, tool_rounds: 0 }, usage: dag.budget_usage, limits, ttlMs: 1_000, now: "2026-01-01T00:00:00.000Z",
    });
    assert.ok(reservation);
    const run = createAgentRun({
      workspaceId: "default", kind: "delegation", bindingSnapshot: node.task.binding_snapshot, workflowRunId: dag.dag_id, nodeRunId: node.node.node_id, attempt: 1,
      metadata: { dag_id: dag.dag_id, agent_dag_id: dag.dag_id, node_id: node.node.node_id, execution_generation: 1 },
    });
    const database = openRelationalDatabase(databasePath);
    try {
      const row = database.prepare("SELECT metadata_json FROM relational_agent_runs WHERE agent_run_id=?").get(run.agent_run_id) as { metadata_json: string };
      const envelope = JSON.parse(row.metadata_json) as { metadata?: { execution_generation?: number } };
      assert.equal(envelope.metadata?.execution_generation, 1, "createAgentRun persists runtime metadata under the public envelope");
    } finally {
      database.close();
    }

    const replacement = reserveAgentDagBudget({
      workspaceId: "default", dagId: dag.dag_id, ownerId: "budget-envelope-replacement", idempotencyKey: "budget-envelope:replacement", reservationId: "budget-envelope-replacement-reservation", nodeId: "replacement-node", executionGeneration: 1, reserved: { agent_runs: 1, tool_rounds: 0 }, usage: dag.budget_usage, limits, ttlMs: 1_000, now: "2026-01-01T00:00:02.000Z",
    });
    assert.equal(replacement, null, "TTL recovery must retain capacity when a real AgentRun exists before the DAG budget projection");
  } finally {
    setJsonStorageBackend(previousBackend);
    overrideDataDir(DATA_DIR);
    restore(previousDataDir, "MY_MATE_DATA_DIR");
    restore(previousSqlitePath, "MY_MATE_SQLITE_PATH");
    restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND");
    restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME");
    restore(previousProviderSecret, "MY_MATE_PROVIDER_SECRET_KEY");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
