import { AgentDagRunner } from "../src/agent-dag-runner.js";
import path from "node:path";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, createAgentRun, getAgentRun, listAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { applyAgentDagStateEdit, createAgentDagStateEdit, getAgentDagStateEdit } from "../src/agent-dag-state-edit-store.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import { resetTestRoot } from "./helpers.js";

function fixture(relational = false) {
  resetTestRoot();
  if (relational) {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  const provider = upsertProviderConnection({ connection_id: "state-edit-provider", name: "State edit", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model", api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {} });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "fixture-model", detail: "fixture", duration_ms: 0 });
  upsertAgentDefinition({ agentId: "state-edit-agent", name: "State edit", createdBy: "test", version: { role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: provider.connection_id, model: "fixture-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] } } });
  const binding = createAgentBindingSnapshot({ agentId: "state-edit-agent" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "state-edit-session", title: "Revision", objective: "Revise one branch", orchestratorBinding: binding, initialState: { input: { value: 3 } }, policy: { max_total_agent_runs: 8 }, idempotencyKey: "state-edit", createdBy: "test" });
  const mutable = addAgentDagTask({ dag, binding, name: "Mutable", objective: "Read value", stateInput: { value: "input.value" }, humanGate: { gate_type: "input", prompt: "Edit", input_schema: {}, auto_resume: false, editable_paths: ["input.value"] }, idempotencyKey: "mutable" });
  const stable = addAgentDagTask({ dag, binding, name: "Stable", objective: "Preserve", idempotencyKey: "stable" });
  const join = addAgentDagTask({ dag, binding, name: "Join", objective: "Recompute", dependsOn: [mutable.node.node_id, stable.node.node_id], idempotencyKey: "join" });
  for (const item of [mutable, stable, join]) { item.task.status = "running"; saveAgentTask(item.task); item.node.status = "running"; }
  dag.status = "running";
  saveAgentDag(dag);
  for (const item of [mutable, stable, join]) { item.node.metadata.completion_attempts = 2; item.node.metadata.tool_budget_consumed_rounds = 2; item.task.status = "completed"; saveAgentTask(item.task); item.node.status = "completed"; }
  join.node.metadata.dependency_result_bindings = { [mutable.node.node_id]: { result_id: "old-mutable" }, [stable.node.node_id]: { result_id: "stable-result" } };
  dag.status = "completed";
  saveAgentDag(dag);
  const edit = createAgentDagStateEdit({ workspaceId: "default", dagId: dag.dag_id, nodeId: mutable.node.node_id, changes: { "input.value": 5 }, reason: "Targeted revision", requestedBy: "user" });
  return { dag, mutable, stable, join, edit };
}

test("approved state revision reopens a completed DAG and only its affected branches", () => {
  const { dag, mutable, stable, join, edit } = fixture();
  assert.equal(applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" }).status, "applied");
  const saved = getAgentDag("default", dag.dag_id)!;
  assert.equal(saved.status, "ready");
  assert.equal(saved.state_revision, edit.expected_state_revision + 1);
  assert.equal((saved.state.input as { value: number }).value, 5);
  for (const item of [mutable, join]) {
    assert.equal(saved.nodes.find(node => node.node_id === item.node.node_id)?.status, "queued");
    assert.equal(saved.nodes.find(node => node.node_id === item.node.node_id)?.metadata.completion_attempts, 0);
    assert.equal(getAgentTask("default", item.task.task_id)?.status, "queued");
  }
  assert.equal(getAgentTask("default", stable.task.task_id)?.status, "completed");
  assert.equal(saved.nodes.find(node => node.node_id === stable.node.node_id)?.status, "completed");
  assert.deepEqual(saved.nodes.find(node => node.node_id === join.node.node_id)?.metadata.dependency_result_bindings, { [stable.node.node_id]: { result_id: "stable-result" } });
  applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" });
  assert.equal(getAgentDag("default", dag.dag_id)?.state_revision, saved.state_revision);
});

test("state revision rolls back task, state and edit writes if the DAG cannot persist", () => {
  const { dag, mutable, edit } = fixture();
  const backend = getJsonStorageBackend();
  const original = backend.writeJson.bind(backend);
  backend.writeJson = ((file: string, value: unknown) => {
    if (file.includes("agent-dags") && file.endsWith(`${dag.dag_id}.json`)) throw new Error("state-edit-disk-failure");
    return original(file, value);
  }) as typeof backend.writeJson;
  try { assert.throws(() => applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" }), /state-edit-disk-failure/); }
  finally { backend.writeJson = original as typeof backend.writeJson; }
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(getAgentTask("default", mutable.task.task_id)?.status, "completed");
  assert.equal(getAgentDagStateEdit("default", edit.edit_id)?.status, "pending");
});

test("state revision refuses another live owner before modifying any task", () => {
  const { dag, mutable, edit } = fixture();
  const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "other-owner" })!;
  try {
    assert.throws(() => applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" }), (error: unknown) => (error as { code: string }).code === "agent_dag_state_edit_lease_unavailable");
    assert.equal(getAgentTask("default", mutable.task.task_id)?.status, "completed");
  } finally { releaseAgentDagLease(lease); }
});


test("blocked revision creates a new root supervision run and preserves terminal history", async () => {
  const { dag, mutable, edit } = fixture();
  const root = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: dag.orchestrator_binding,
    sessionId: dag.session_id, workflowRunId: dag.dag_id, nodeRunId: null, metadata: { root_orchestrator: true } });
  root.status = "completed";
  root.finished_at = new Date().toISOString();
  saveAgentRun(root);
  const original = getAgentRun(root.agent_run_id)!;
  applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" });
  // A human gate blocks this new revision before a provider turn.
  const revised = getAgentDag("default", dag.dag_id)!;
  revised.nodes.find(node => node.node_id === mutable.node.node_id)!.kind = "human_gate";
  saveAgentDag(revised);
  const runner = new AgentDagRunner({ turnHandler: async () => { throw new Error("Human gate must block before dispatch"); } });
  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(result.status, "waiting_human");
  assert.deepEqual(getAgentRun(root.agent_run_id), original);
  const next = listAgentRuns("default").filter(run => run.workflow_run_id === dag.dag_id && !run.node_run_id && run.agent_run_id !== root.agent_run_id);
  assert.equal(next.length, 1);
  assert.equal(next[0]!.status, "waiting_human");
  assert.equal(next[0]!.metadata.supersedes_agent_run_id, root.agent_run_id);
  assert.equal(next[0]!.metadata.provider_invocation, false);
});


test("completed state revision remains atomic under relational primary and survives reopening storage", () => {
  const { dag, mutable, stable, edit } = fixture(true);
  const cutover = runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: process.env.MY_MATE_DATA_DIR!,
    domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "state-edit-test",
    runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true,
      isActive: isWorkflowRuntimeRelationalPrimaryAdapterActive, evidence: "atomic completed state revision" } } });
  assert.equal(cutover.domains[0]?.phase, "relational_primary");
  const backend = getJsonStorageBackend();
  const original = backend.writeJson.bind(backend);
  backend.writeJson = ((file: string, value: unknown) => {
    if (file.includes("agent-dag-state-edits") && (value as { status?: string }).status === "applied") throw new Error("revision-final-write-failure");
    return original(file, value);
  }) as typeof backend.writeJson;
  try { assert.throws(() => applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" }), /revision-final-write-failure/); }
  finally { backend.writeJson = original as typeof backend.writeJson; }
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(getAgentTask("default", mutable.task.task_id)?.status, "completed");
  assert.equal(getAgentDagStateEdit("default", edit.edit_id)?.status, "pending");
  applyAgentDagStateEdit({ workspaceId: "default", editId: edit.edit_id, appliedBy: "user" });
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "ready");
  assert.equal(getAgentTask("default", mutable.task.task_id)?.status, "queued");
  assert.equal(getAgentTask("default", stable.task.task_id)?.status, "completed");
  assert.equal(getAgentDagStateEdit("default", edit.edit_id)?.status, "applied");
});
