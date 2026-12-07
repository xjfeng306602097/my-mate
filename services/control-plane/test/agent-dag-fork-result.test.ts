import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { addAgentDagTask, createAgentDag, getAgentDag, listAgentDags, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { forkAgentDag, planPartialDeliveryRepair, startPartialDeliveryRepair } from "../src/agent-dag-state-edit-store.js";
import { createAgentBindingSnapshot, createAgentRun, getAgentRun, listWorkflowAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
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

test("continuing a partial delivery requires supplied files and forks only the affected dependency chain", () => {
  resetTestRoot();
  const worker = binding();
  const session = createSession({ title: "Partial delivery" });
  const root = path.join(process.env.MY_MATE_DATA_DIR!, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const workspace = registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, rootPath: root,
    desktopInstanceId: "test-desktop", capabilityId: "test-workspace", access: "snapshot-read", scope: "session" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, workspaceBindingId: workspace.binding_id,
    idempotencyKey: "delegate:partial-source", title: "Source", objective: "Combine supplied observations.", orchestratorBinding: worker, createdBy: "test" });
  const add = (name: string, dependsOn: string[] = []) => addAgentDagTask({ dag, name, objective: `Return the ${name} observation.`,
    binding: worker, dependsOn, idempotencyKey: `partial-${name}` });
  const unchanged = add("unchanged");
  const missing = add("missing");
  const combine = add("combine", [unchanged.node.node_id, missing.node.node_id]);
  const final = add("final", [combine.node.node_id]);
  missing.node.metadata.optional_workspace_inputs = ["extra.csv"];
  final.node.metadata.final_aggregate = true;
  for (const { task, node } of [unchanged, missing, combine, final]) {
    node.status = task.status = "running";
    saveAgentTask(task);
  }
  dag.status = "running";
  saveAgentDag(dag);
  for (const { task, node } of [unchanged, missing, combine, final]) {
    const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: worker, workflowRunId: dag.dag_id,
      nodeRunId: node.node_id, attempt: 1 });
    run.status = "completed";
    run.finished_at = new Date().toISOString();
    saveAgentRun(run);
    const partial = node.node_id === missing.node.node_id;
    const result = saveAgentResult({ task_id: task.task_id, agent_run_id: run.agent_run_id, producer_node_id: node.node_id,
      status: partial ? "partial" : "completed", summary: node.name, output: { count: partial ? null : 17 }, artifact_refs: [], evidence_refs: [],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: partial ? {
        partial_acceptance: { reason: "approved_optional_workspace_inputs", missing_workspace_inputs: [{ path: "extra.csv", action_id: "receipt" }] },
      } : {} }, error_code: null, state_revision: 1 });
    node.metadata.completed_result_id = result.result_id;
    node.status = task.status = "completed";
    saveAgentTask(task);
  }
  dag.status = "completed";
  saveAgentDag(dag);
  const original = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "17 available; no full total." } });
  session.status = "running";
  saveSession(session);
  session.status = "completed";
  session.metadata = { ...session.metadata, latest_agent_dag_id: dag.dag_id,
    agent_dag_delivery: { dag_id: dag.dag_id, status: "partial", state_revision: dag.state_revision, message_id: original.message_id } };
  saveSession(session);
  const start = () => startPartialDeliveryRepair({ workspaceId: "default", dagId: dag.dag_id, createdBy: "test" });
  assert.deepEqual(planPartialDeliveryRepair(dag)?.rerun_node_ids, [missing.node.node_id, combine.node.node_id, final.node.node_id]);
  assert.throws(start, /Add these files before continuing: extra.csv/u);
  assert.equal(listAgentDags("default", session.session_id).length, 1);
  fs.writeFileSync(path.join(root, "extra.csv"), "batch,count\nQ230,23\n");
  const replacement = start();
  assert.equal(start().dag_id, replacement.dag_id);
  assert.equal(listAgentDags("default", session.session_id).length, 2);
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_id, replacement.dag_id);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).find(m => m.message_id === original.message_id)?.content.text, original.content.text);
  assert.deepEqual(replacement.nodes.map(node => node.status), ["completed", "queued", "queued", "queued"]);
  const snapshots = listWorkflowAgentRuns("default", replacement.dag_id);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.metadata.provider_invocation, false);
  assert.equal(snapshots[0]?.metadata.budgeted, false);
  assert.equal(snapshots[0]?.metadata.source_result_id, unchanged.node.metadata.completed_result_id);
  const join = replacement.nodes.find(node => node.name === "combine")!;
  assert.deepEqual(Object.keys(join.metadata.dependency_result_bindings as object), [replacement.nodes[0]!.node_id]);
});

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
