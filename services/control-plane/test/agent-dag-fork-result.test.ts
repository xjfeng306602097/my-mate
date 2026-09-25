import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { addAgentDagTask, createAgentDag, getAgentDag, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { forkAgentDag } from "../src/agent-dag-state-edit-store.js";
import { createAgentBindingSnapshot, createAgentRun, getAgentRun, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

type Backend = "file-json" | "sqlite" | "relational_primary";

function binding() {
  const connection = upsertProviderConnection({
    connection_id: "fork-result-provider", name: "Fork result provider", agent_runtime: "glm", provider: "fixture",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
    api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture-model",
  });
  upsertAgentDefinition({
    agentId: "fork-result-agent", name: "Fork result agent", createdBy: "test", version: {
      role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "fork-result-agent" });
}

function enableRelationalPrimary(dataDir: string): void {
  const cutover = runRelationalCutover({
    databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "fork-result-test",
    runtimeCapabilities: {
      "workflow-runtime": {
        reader: true, writer: true,
        isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
        evidence: "fork snapshot AgentResult foreign-key coverage",
      },
    },
  });
  assert.equal(cutover.domains[0]?.phase, "relational_primary");
}

for (const backend of ["file-json", "sqlite", "relational_primary"] as const satisfies readonly Backend[]) {
  test(`fork snapshots have a local durable run and resist late source results (${backend})`, () => {
    resetTestRoot();
    const dataDir = process.env.MY_MATE_DATA_DIR!;
    process.env.MY_MATE_STORAGE_BACKEND = backend === "file-json" ? "file-json" : "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
    if (backend === "relational_primary") {
      process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
      process.env.MY_MATE_PROVIDER_SECRET_KEY = "fork-result-relational-primary-test-secret-key";
    }
    setJsonStorageBackend(createJsonStorageBackend(backend === "file-json" ? "file-json" : "sqlite"));
    const worker = binding();
    const session = createSession({ title: "Fork result", provider_connection_id: worker.provider_connection_id, model: worker.model });
    const source = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: `fork-result-source:${backend}`, title: "Fork result source", objective: "Preserve a completed result.", orchestratorBinding: worker, createdBy: "test" });
    const added = addAgentDagTask({ dag: source, name: "Source", objective: "Return the original snapshot.", binding: worker, idempotencyKey: `fork-result-task:${backend}` });
    const sourceRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: source.dag_id, nodeRunId: added.node.node_id, attempt: 1 });
    sourceRun.status = "completed";
    sourceRun.finished_at = new Date().toISOString();
    saveAgentRun(sourceRun);
    const original = saveAgentResult({
      task_id: added.task.task_id, agent_run_id: sourceRun.agent_run_id, producer_node_id: added.node.node_id, producer_task_id: added.task.task_id,
      status: "completed", summary: "original", output: { version: "original" }, artifact_refs: [], evidence_refs: [],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1,
    });
    added.node.status = "running";
    added.task.status = "running";
    saveAgentTask(added.task);
    source.status = "running";
    saveAgentDag(source);
    added.node.status = "completed";
    added.node.metadata = { ...added.node.metadata, completed_result_id: original.result_id };
    added.task.status = "completed";
    saveAgentTask(added.task);
    source.status = "completed";
    saveAgentDag(source);
    if (backend === "relational_primary") enableRelationalPrimary(dataDir);

    const lateRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: source.dag_id, nodeRunId: added.node.node_id, attempt: 2 });
    lateRun.status = "completed";
    lateRun.finished_at = new Date().toISOString();
    saveAgentRun(lateRun);
    saveAgentResult({
      task_id: added.task.task_id, agent_run_id: lateRun.agent_run_id, producer_node_id: added.node.node_id, producer_task_id: added.task.task_id,
      status: "completed", summary: "late", output: { version: "late" }, artifact_refs: [], evidence_refs: [],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 2,
    });

    const fork = forkAgentDag({ workspaceId: "default", dagId: source.dag_id, idempotencyKey: `fork-result:first:${backend}`, createdBy: "test" });
    const forkNode = fork.nodes[0]!;
    const forkResult = listAgentResults(forkNode.task_id).at(-1)!;
    const snapshotRun = getAgentRun(forkResult.agent_run_id)!;
    assert.deepEqual(forkResult.output, { version: "original" });
    assert.equal(forkNode.metadata.completed_result_id, forkResult.result_id);
    assert.equal(snapshotRun.status, "completed");
    assert.equal(snapshotRun.metadata.fork_snapshot, true);
    assert.equal(snapshotRun.metadata.provider_invocation, false);
    assert.equal(snapshotRun.metadata.budgeted, false);
    assert.equal(snapshotRun.metadata.source_result_id, original.result_id);
    assert.equal(snapshotRun.metadata.source_agent_run_id, sourceRun.agent_run_id);

    const secondFork = forkAgentDag({ workspaceId: "default", dagId: fork.dag_id, idempotencyKey: `fork-result:second:${backend}`, createdBy: "test" });
    const secondNode = secondFork.nodes[0]!;
    const secondResult = listAgentResults(secondNode.task_id).at(-1)!;
    const secondRun = getAgentRun(secondResult.agent_run_id)!;
    assert.deepEqual(secondResult.output, { version: "original" });
    assert.equal(secondNode.metadata.completed_result_id, secondResult.result_id);
    assert.equal(secondRun.metadata.source_result_id, forkResult.result_id);
  });
}
