import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Set this before loading Control Plane modules so their configuration cannot
// open the developer database while the test module is being initialized.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-agent-result-primary-"));
const databasePath = path.join(testRoot, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_DATA_DIR = testRoot;
process.env.MY_MATE_SQLITE_PATH = databasePath;
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "agent-result-primary-test-secret-key-at-least-32";

const [
  config,
  orchestration,
  runtime,
  providers,
  cutover,
  relational,
  storage,
] = await Promise.all([
  import("../src/config.js"),
  import("../src/agent-orchestration-store.js"),
  import("../src/agent-runtime-store.js"),
  import("../src/provider-connection-store.js"),
  import("../src/relational-cutover.js"),
  import("../src/relational/workflow/primary-store.js"),
  import("../src/storage-backend.js"),
]);

test("relational primary persists Reviewer verification across a fresh read for accepted, rejected, and rework", () => {
  config.overrideDataDir(testRoot);
  storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
  try {
    const connection = providers.upsertProviderConnection({
      connection_id: "agent-result-primary-provider",
      name: "Agent result primary provider",
      agent_runtime: "glm",
      provider: "glm",
      protocol: "openai-compatible",
      base_url: "https://provider.example",
      models: ["test-model"],
      default_model: "test-model",
      api_key: "test-secret",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      status: "active",
      metadata: {},
    });
    providers.recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "test-model",
    });
    runtime.upsertAgentDefinition({
      agentId: "agent-result-primary-agent",
      name: "Agent result primary agent",
      createdBy: "test",
      version: {
        role: "worker",
        model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
    const binding = runtime.createAgentBindingSnapshot({ agentId: "agent-result-primary-agent" });
    const dag = orchestration.createAgentDag({
      workspaceId: "default", sessionId: "agent-result-primary-session", idempotencyKey: "agent-result-primary-dag",
      title: "Agent result primary", objective: "Persist Reviewer verdicts", orchestratorBinding: binding, createdBy: "test",
    });
    const cutoverResult = cutover.runRelationalCutover({
      databasePath,
      dataDir: testRoot,
      domains: ["workflow-runtime"],
      targetPhase: "relational_primary",
      updatedBy: "agent-result-primary-test",
      runtimeCapabilities: {
        "workflow-runtime": {
          reader: true,
          writer: true,
          isActive: ({ database }: { database: Parameters<typeof relational.isWorkflowRuntimeRelationalPrimaryAdapterActive>[0]["database"] }) => relational.isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
          evidence: "Reviewer verification remains authoritative after restart",
        },
      },
    });
    assert.equal(cutoverResult.domains[0]?.phase, "relational_primary");

    const cases = [
      { name: "accepted", accepted: true, status: "verified" as const },
      { name: "rejected", accepted: false, status: "rejected" as const },
      { name: "rework", accepted: false, status: "rejected" as const },
    ];
    const created: { taskId: string; resultId: string; scenario: typeof cases[number] }[] = [];
    for (const scenario of cases) {
      const added = orchestration.addAgentDagTask({ dag, name: scenario.name, objective: scenario.name, binding, idempotencyKey: `agent-result-primary-${scenario.name}` });
      const producerRun = runtime.createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id });
      const result = orchestration.saveAgentResult({
        task_id: added.task.task_id,
        agent_run_id: producerRun.agent_run_id,
        status: "completed",
        summary: scenario.name,
        output: { scenario: scenario.name },
        artifact_refs: [],
        verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { producer: scenario.name } },
        error_code: null,
      });
      const verified = orchestration.verifyAgentTaskResult(
        added.task.task_id,
        `reviewer-primary-${scenario.name}`,
        { review: { verdict: scenario.name }, result_id: `review-${scenario.name}` },
        scenario.accepted,
      );
      assert.equal(verified?.verification.status, scenario.status);
      created.push({ taskId: added.task.task_id, resultId: result.result_id, scenario });
    }

    const partialTask = orchestration.addAgentDagTask({
      dag,
      name: "partial",
      objective: "partial",
      binding,
      idempotencyKey: "agent-result-primary-partial",
    });
    const partialRun = runtime.createAgentRun({
      workspaceId: "default",
      kind: "workflow_node",
      bindingSnapshot: binding,
      workflowRunId: dag.dag_id,
      nodeRunId: partialTask.node.node_id,
      metadata: { partial_handoff: true, provider_invocation: false, budgeted: false },
    });
    const partial = orchestration.saveAgentResult({
      task_id: partialTask.task.task_id,
      agent_run_id: partialRun.agent_run_id,
      producer_node_id: partialTask.node.node_id,
      producer_task_id: partialTask.task.task_id,
      status: "partial",
      summary: "partial handoff",
      output: { partial: true },
      artifact_refs: [],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: { partial_handoff: true } },
      error_code: null,
    });
    assert.equal(partial.status, "partial");

    // Remove every compatibility mirror, then replace the SQLite backend to
    // emulate a process restart before performing the next read.
    const backend = storage.getJsonStorageBackend();
    for (const item of created) backend.removeJson(path.join(config.AGENT_RESULTS_DIR, encodeURIComponent(item.taskId), `${encodeURIComponent(item.resultId)}.json`));
    backend.removeJson(path.join(config.AGENT_RESULTS_DIR, encodeURIComponent(partial.task_id), `${encodeURIComponent(partial.result_id)}.json`));
    backend.dispose?.();
    storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));

    for (const item of created) {
      const fresh = orchestration.listAgentResults(item.taskId);
      assert.equal(fresh.length, 1);
      assert.equal(fresh[0]?.verification.status, item.scenario.status);
      assert.equal(fresh[0]?.verification.reviewer_agent_run_id, `reviewer-primary-${item.scenario.name}`);
      assert.equal(fresh[0]?.verification.evidence.producer, item.scenario.name);
      assert.deepEqual(fresh[0]?.verification.evidence.review, { verdict: item.scenario.name });
      assert.equal(fresh[0]?.verification.evidence.result_id, `review-${item.scenario.name}`);
      assert.equal((fresh[0]?.verification.evidence.dependency_protocol as { schema_version?: number } | undefined)?.schema_version, 1);
    }
    const freshPartial = orchestration.listAgentResults(partial.task_id);
    assert.equal(freshPartial.length, 1);
    assert.equal(freshPartial[0]?.result_id, partial.result_id);
    assert.equal(freshPartial[0]?.status, "partial");
    assert.deepEqual(freshPartial[0]?.output, { partial: true });
  } finally {
    storage.getJsonStorageBackend().dispose?.();
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});
