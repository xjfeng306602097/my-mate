import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-review-repair-primary-"));
const databasePath = path.join(testRoot, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_DATA_DIR = testRoot;
process.env.MY_MATE_SQLITE_PATH = databasePath;
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "review-repair-primary-test-secret-key-at-least-32";

const [
  config,
  orchestration,
  repair,
  runtime,
  providers,
  cutover,
  relational,
  storage,
] = await Promise.all([
  import("../src/config.js"),
  import("../src/agent-orchestration-store.js"),
  import("../src/agent-dag-review-repair.js"),
  import("../src/agent-runtime-store.js"),
  import("../src/provider-connection-store.js"),
  import("../src/relational-cutover.js"),
  import("../src/relational/workflow/primary-store.js"),
  import("../src/storage-backend.js"),
]);

test("historical review repair survives a relational-primary restart without JSON mirrors", () => {
  config.overrideDataDir(testRoot);
  storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
  try {
    const connection = providers.upsertProviderConnection({
      connection_id: "review-repair-primary-provider", name: "Review repair primary", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
      base_url: "https://provider.example", models: ["review-model"], default_model: "review-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
    });
    providers.recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "review-model" });
    for (const [agentId, role] of [["review-repair-primary-worker", "worker"], ["review-repair-primary-reviewer", "reviewer"]] as const) {
      runtime.upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "review-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
    }
    const cutoverResult = cutover.runRelationalCutover({
      databasePath, dataDir: testRoot, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "review-repair-primary-test",
      runtimeCapabilities: {
        "workflow-runtime": {
          reader: true, writer: true,
          isActive: ({ database }: { database: Parameters<typeof relational.isWorkflowRuntimeRelationalPrimaryAdapterActive>[0]["database"] }) => relational.isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
          evidence: "Historical Reviewer repair remains authoritative after restart",
        },
      },
    });
    assert.equal(cutoverResult.domains[0]?.phase, "relational_primary");

    const worker = runtime.createAgentBindingSnapshot({ agentId: "review-repair-primary-worker" });
    const reviewerBinding = runtime.createAgentBindingSnapshot({ agentId: "review-repair-primary-reviewer" });
    const dag = orchestration.createAgentDag({ workspaceId: "default", sessionId: "review-repair-primary-session", idempotencyKey: "review-repair-primary", title: "Review repair primary", objective: "Persist repair", orchestratorBinding: worker, policy: { max_total_agent_runs: 4 }, createdBy: "test" });
    const reviewed = orchestration.addAgentDagTask({ dag, name: "Reviewed", objective: "Produce durable result", binding: worker, idempotencyKey: "review-repair-primary-worker" });
    const reviewer = orchestration.addAgentDagTask({ dag, name: "Reviewer", objective: "Review durable result", binding: reviewerBinding, role: "reviewer", dependsOn: [reviewed.node.node_id], context: { review_task_id: reviewed.task.task_id }, idempotencyKey: "review-repair-primary-reviewer" });
    reviewed.node.reviewer_node_id = reviewer.node.node_id;
    for (const task of [reviewed.task, reviewer.task]) {
      task.status = "running";
      orchestration.saveAgentTask(task);
    }
    dag.status = "running";
    for (const node of dag.nodes) node.status = "running";
    orchestration.saveAgentDag(dag);
    for (const task of [reviewed.task, reviewer.task]) {
      task.status = "completed";
      orchestration.saveAgentTask(task);
    }
    for (const node of dag.nodes) node.status = "completed";
    dag.status = "completed";
    orchestration.saveAgentDag(dag);
    const workerRun = runtime.createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: reviewed.node.node_id });
    const result = orchestration.saveAgentResult({ task_id: reviewed.task.task_id, agent_run_id: workerRun.agent_run_id, producer_node_id: reviewed.node.node_id, producer_task_id: reviewed.task.task_id, status: "completed", summary: "durable", output: { value: "durable" }, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 4 });
    const plan = repair.planHistoricalAgentDagReviewRepair({ workspaceId: "default", dagId: dag.dag_id, reviewerNodeId: reviewer.node.node_id, resultIds: [result.result_id] });
    repair.applyHistoricalAgentDagReviewRepair({ plan, actor: "test" });

    const backend = storage.getJsonStorageBackend();
    for (const file of [
      path.join(config.AGENT_DAGS_DIR, "default", `${encodeURIComponent(dag.dag_id)}.json`),
      path.join(config.AGENT_TASKS_DIR, "default", `${encodeURIComponent(reviewed.task.task_id)}.json`),
      path.join(config.AGENT_TASKS_DIR, "default", `${encodeURIComponent(reviewer.task.task_id)}.json`),
      path.join(config.AGENT_RESULTS_DIR, encodeURIComponent(reviewed.task.task_id), `${encodeURIComponent(result.result_id)}.json`),
    ]) backend.removeJson(file);
    backend.dispose?.();
    storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));

    const freshDag = orchestration.getAgentDag("default", dag.dag_id)!;
    const freshReviewer = freshDag.nodes.find((node: { node_id: string }) => node.node_id === reviewer.node.node_id)!;
    const freshWorker = freshDag.nodes.find((node: { node_id: string }) => node.node_id === reviewed.node.node_id)!;
    assert.equal(freshDag.status, "ready");
    assert.equal(freshReviewer.status, "queued");
    assert.equal(freshWorker.status, "completed");
    const bindings = freshReviewer.metadata.review_result_bindings as Record<string, { result_id?: string; result_digest?: string }>;
    assert.equal(bindings[reviewed.task.task_id]?.result_id, result.result_id);
    assert.equal(bindings[reviewed.task.task_id]?.result_digest, plan.targets[0]?.result_digest);
    assert.equal(orchestration.getAgentTask("default", reviewed.task.task_id)?.status, "completed");
    assert.equal(orchestration.getAgentTask("default", reviewer.task.task_id)?.status, "queued");
    const workerResults = orchestration.listAgentResults(reviewed.task.task_id);
    assert.equal(workerResults.length, 1);
    assert.equal(workerResults[0]?.result_id, result.result_id);
    assert.equal(workerResults[0]?.verification.status, "unverified");
  } finally {
    storage.getJsonStorageBackend().dispose?.();
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});
