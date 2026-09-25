import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function setup() {
  resetTestRoot();
  const dataDir = process.env.MY_MATE_DATA_DIR!;
  process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
  process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  process.env.MY_MATE_PROVIDER_SECRET_KEY = "terminal-diagnostics-relational-primary-test-secret-key";
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  const connection = upsertProviderConnection({
    connection_id: "terminal-diagnostics-provider", name: "Terminal diagnostics provider", agent_runtime: "glm", provider: "fixture",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
    api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture-model" });
  upsertAgentDefinition({
    agentId: "terminal-diagnostics-agent", name: "Terminal diagnostics agent", createdBy: "test", version: {
      role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const binding = createAgentBindingSnapshot({ agentId: "terminal-diagnostics-agent" });
  const session = createSession({ title: "Terminal diagnostics", provider_connection_id: binding.provider_connection_id, model: binding.model });
  return { dataDir, binding, session };
}

function enablePrimary(dataDir: string): void {
  const cutover = runRelationalCutover({
    databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "terminal-diagnostics-test",
    runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "DAG terminal diagnostic event storage" } },
  });
  assert.equal(cutover.domains[0]?.phase, "relational_primary");
}

test("relational-primary records budget exhaustion and empty-DAG failure as DAG events", async () => {
  const { dataDir, binding, session } = setup();
  const budgetDag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "terminal-diagnostics-budget", title: "Budget diagnostic", objective: "Exhaust one run.", orchestratorBinding: binding, policy: { max_total_agent_runs: 2 }, createdBy: "test" });
  addAgentDagTask({ dag: budgetDag, name: "First", objective: "Complete once.", binding, idempotencyKey: "terminal-diagnostics-first" });
  addAgentDagTask({ dag: budgetDag, name: "Second", objective: "Remain pending after budget exhaustion.", binding, idempotencyKey: "terminal-diagnostics-second" });
  budgetDag.policy.max_total_agent_runs = 1;
  budgetDag.status = "ready";
  saveAgentDag(budgetDag);
  enablePrimary(dataDir);
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "completed" } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: budgetDag.dag_id })).status, "waiting_human");
  assert.equal(getAgentDag("default", budgetDag.dag_id)?.status, "waiting_human");
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: budgetDag.dag_id }).some((event) => event.type === "node.waiting_human" && (event.payload as { code?: string; scope?: string }).code === "agent_dag_budget_exhausted" && (event.payload as { scope?: string }).scope === "dag"));

  const emptyDag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "terminal-diagnostics-empty", title: "Empty diagnostic", objective: "Fail cleanly.", orchestratorBinding: binding, createdBy: "test" });
  emptyDag.status = "ready";
  saveAgentDag(emptyDag);
  assert.equal((await runner.run({ workspaceId: "default", dagId: emptyDag.dag_id })).status, "failed");
  assert.equal(getAgentDag("default", emptyDag.dag_id)?.status, "failed");
  assert.deepEqual(getAgentDag("default", emptyDag.dag_id)?.state._control, {
    execution_failure: { code: "agent_dag_empty", message: "The DAG has no executable nodes. Add tasks before starting execution." },
  });
});
