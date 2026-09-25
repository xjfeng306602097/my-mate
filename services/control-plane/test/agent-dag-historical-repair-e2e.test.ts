import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, createAgentDagGate, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { resetTestRoot } from "./helpers.js";

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
type Backend = "sqlite" | "relational_primary";

function configureBinding() {
  const connection = upsertProviderConnection({
    connection_id: "historical-repair-e2e-provider", name: "Historical repair E2E", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://historical-repair-e2e.invalid", models: ["historical-repair-e2e-model"], default_model: "historical-repair-e2e-model",
    api_key: "historical-repair-e2e-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic E2E fixture", duration_ms: 1, model: "historical-repair-e2e-model" });
  upsertAgentDefinition({ agentId: "historical-repair-e2e-agent", name: "Historical repair E2E Agent", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "historical-repair-e2e-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  return createAgentBindingSnapshot({ agentId: "historical-repair-e2e-agent" });
}

function runCli(dataDir: string, args: string[]) {
  return spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "scripts/repair-aggregation-failures.ts", ...args], {
    cwd: serviceRoot, encoding: "utf8", windowsHide: true, timeout: 30_000,
    env: { ...process.env, MY_MATE_DATA_DIR: dataDir, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_SQLITE_PATH: path.join(dataDir, "_storage", "control-plane.sqlite3") },
  });
}

function parseOutput(result: ReturnType<typeof runCli>): Record<string, unknown> {
  assert.equal(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function cliDiagnostic(result: ReturnType<typeof runCli>) {
  return {
    status: result.status,
    error_code: (result.error as NodeJS.ErrnoException | undefined)?.code || null,
    stderr: result.stderr,
  };
}

for (const backend of ["sqlite", "relational_primary"] as const satisfies readonly Backend[]) {
test(`historical aggregation repair CLI pins four upstream results and resumes only the summary (${backend})`, { concurrency: false }, async () => {
  resetTestRoot();
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
  process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
  if (backend === "relational_primary") {
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "historical-repair-relational-primary-test-secret-key-at-least-32";
  }
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  const reportDirectory = process.env.MY_MATE_E2E_REPORT_DIR || path.join(dataDir, "e2e-report");
  const reportPath = path.join(reportDirectory, `migration-${backend}.json`);
  fs.mkdirSync(reportDirectory, { recursive: true });
  const timeline: Record<string, unknown> = { data_dir: dataDir, started_at: new Date().toISOString() };
  const checkpoint = (stage: string, detail: Record<string, unknown> = {}) => {
    timeline.stage = stage;
    timeline.last_checkpoint_at = new Date().toISOString();
    Object.assign(timeline, detail);
    fs.writeFileSync(reportPath, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");
  };
  try {
    const binding = configureBinding();
    const session = createSession({ title: "Historical repair E2E", provider_connection_id: binding.provider_connection_id, model: binding.model });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "historical-repair-e2e", title: "Historical repair E2E", objective: "Resume only synthesis", orchestratorBinding: binding, createdBy: "test" });
    const sources = ["alpha", "beta", "gamma", "delta"].map((name) => addAgentDagTask({ dag, name, objective: `Research ${name}`, binding, idempotencyKey: `historical-${name}` }));
    const summary = addAgentDagTask({ dag, name: "Summary", objective: "Summarize completed research", binding, dependsOn: sources.map((source) => source.node.node_id), joinPolicy: "all", idempotencyKey: "historical-summary" });
    summary.node.metadata = { ...summary.node.metadata, requires_upstream_evidence: true, completion_contract_issues: ["The task requires web research, but no successful web evidence was recorded."] };
    for (const item of [...sources, summary]) { item.task.status = "running"; saveAgentTask(item.task); item.node.status = "running"; }
    dag.status = "running";
    saveAgentDag(dag);
    const upstreamResultIds = new Map<string, string>();
    for (const source of sources) {
      source.task.status = "completed";
      source.node.status = "completed";
      saveAgentTask(source.task);
      const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: source.node.node_id });
      run.status = "completed";
      run.finished_at = new Date().toISOString();
      saveAgentRun(run);
      const result = saveAgentResult({ task_id: source.task.task_id, agent_run_id: run.agent_run_id, status: "completed", summary: `${source.node.name} complete`, output: { city: source.node.name }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: dag.state_revision });
      upstreamResultIds.set(source.node.node_id, result.result_id);
    }
    summary.task.status = "blocked";
    summary.node.status = "blocked";
    saveAgentTask(summary.task, { recovery: true });
    const legacyGate = createAgentDagGate({ dag, node: summary.node, task: summary.task, config: {
      gate_type: "input", category: "completion_contract", prompt: "Legacy completion contract gate", input_schema: { type: "object", properties: {} }, auto_resume: true,
    } });
    const approvalGate = createAgentDagGate({ dag, node: sources[0]!.node, task: sources[0]!.task, config: {
      gate_type: "approval", category: "release_approval", prompt: "Keep this approval pending", input_schema: { type: "object", properties: {} }, auto_resume: true,
    } });
    summary.node.metadata = { ...summary.node.metadata, completion_limit_gate_id: legacyGate.gate_id };
    const legacyRun = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: dag.dag_id, nodeRunId: summary.node.node_id });
    legacyRun.status = "failed";
    legacyRun.finished_at = new Date().toISOString();
    saveAgentRun(legacyRun);
    saveAgentResult({ task_id: summary.task.task_id, agent_run_id: legacyRun.agent_run_id, status: "failed", summary: "legacy Web gate", output: {}, artifact_refs: [], verification: { status: "rejected", reviewer_agent_run_id: null, evidence: { completion_contract: { issues: ["The task requires web research, but no successful web evidence was recorded."] } } }, error_code: "agent_task_incomplete" });
    dag.status = "failed";
    saveAgentDag(dag);
    if (backend === "relational_primary") {
      const cutover = runRelationalCutover({
        databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir, domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "historical-repair-e2e",
        runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), evidence: "historical repair CLI relational-primary E2E" } },
      });
      assert.equal(cutover.domains[0]?.phase, "relational_primary");
      // Parent and CLI child now use Node's SQLite binding against the same
      // relational-primary configuration persisted by the cutover.
      process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
      setJsonStorageBackend(createJsonStorageBackend("sqlite"));
      checkpoint("relational_cutover_completed");
    }

    const dryRun = runCli(dataDir, ["--workspace", "default"]);
    checkpoint("initial_dry_run_completed", { initial_dry_run: cliDiagnostic(dryRun) });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.equal((parseOutput(dryRun).candidates as unknown[]).length, 0);
    const gatedApply = runCli(dataDir, ["--workspace", "default", "--dag", dag.dag_id, "--apply"]);
    checkpoint("approval_gated_apply_completed", { approval_gated_apply: cliDiagnostic(gatedApply) });
    assert.equal(gatedApply.status, 0, gatedApply.stderr);
    assert.equal((parseOutput(gatedApply).repaired as unknown[]).length, 0);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "failed");
    assert.equal(listAgentDagGates("default", dag.dag_id).find((gate) => gate.gate_id === legacyGate.gate_id)?.status, "pending");
    resolveAgentDagGate({ workspaceId: "default", gateId: approvalGate.gate_id, approved: true, response: { approved: true }, resolvedBy: "test" });
    // Remove the real legacy gate before exercising the mismatch.  The only
    // pending gate below belongs to a different node, so a weak ID/category
    // check would incorrectly classify it as an obsolete completion gate.
    resolveAgentDagGate({ workspaceId: "default", gateId: legacyGate.gate_id, approved: true, response: { dismissed: true }, resolvedBy: "test" });
    const foreignCompletionGate = createAgentDagGate({ dag, node: sources[1]!.node, task: sources[1]!.task, config: {
      gate_type: "input", category: "completion_contract", prompt: "Foreign completion gate", input_schema: { type: "object", properties: {} }, auto_resume: true,
    } });
    const mismatchedDag = getAgentDag("default", dag.dag_id)!;
    const mismatchedSummary = mismatchedDag.nodes.find((node) => node.node_id === summary.node.node_id)!;
    mismatchedSummary.metadata = { ...mismatchedSummary.metadata, completion_limit_gate_id: foreignCompletionGate.gate_id };
    saveAgentDag(mismatchedDag, { recovery: true });
    const mismatchedGateDryRun = runCli(dataDir, ["--workspace", "default"]);
    checkpoint("mismatched_gate_dry_run_completed", { mismatched_gate_dry_run: cliDiagnostic(mismatchedGateDryRun) });
    assert.equal(mismatchedGateDryRun.status, 0, mismatchedGateDryRun.stderr);
    assert.equal((parseOutput(mismatchedGateDryRun).candidates as unknown[]).length, 0);
    const mismatchedGateApply = runCli(dataDir, ["--workspace", "default", "--dag", dag.dag_id, "--apply"]);
    checkpoint("mismatched_gate_apply_completed", { mismatched_gate_apply: cliDiagnostic(mismatchedGateApply) });
    assert.equal(mismatchedGateApply.status, 0, mismatchedGateApply.stderr);
    assert.equal((parseOutput(mismatchedGateApply).repaired as unknown[]).length, 0);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "failed");
    assert.equal(listAgentDagGates("default", dag.dag_id).find((gate) => gate.gate_id === foreignCompletionGate.gate_id)?.status, "pending");
    resolveAgentDagGate({ workspaceId: "default", gateId: foreignCompletionGate.gate_id, approved: true, response: { ignored: true }, resolvedBy: "test" });
    const currentDag = getAgentDag("default", dag.dag_id)!;
    const currentSummary = currentDag.nodes.find((node) => node.node_id === summary.node.node_id)!;
    const repairGate = createAgentDagGate({ dag: currentDag, node: currentSummary, task: getAgentTask("default", currentSummary.task_id)!, config: {
      gate_type: "input", category: "completion_contract", prompt: "Current legacy completion contract gate", input_schema: { type: "object", properties: {} }, auto_resume: true,
    } });
    currentSummary.metadata = { ...currentSummary.metadata, completion_limit_gate_id: repairGate.gate_id };
    saveAgentDag(currentDag, { recovery: true });
    const eligibleDryRun = runCli(dataDir, ["--workspace", "default"]);
    checkpoint("eligible_dry_run_completed", { eligible_dry_run_process: cliDiagnostic(eligibleDryRun) });
    timeline.eligible_dry_run = {
      status: eligibleDryRun.status,
      stdout: eligibleDryRun.stdout,
      stderr: eligibleDryRun.stderr,
      summary_metadata: getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === summary.node.node_id)?.metadata,
      gates: listAgentDagGates("default", dag.dag_id).map((gate) => ({ gate_id: gate.gate_id, node_id: gate.node_id, task_id: gate.task_id, category: gate.category, status: gate.status })),
      planner_inputs: (() => {
        const current = getAgentDag("default", dag.dag_id)!;
        return {
          dag_status: current.status,
          nodes: current.nodes.map((node) => {
            const task = getAgentTask("default", node.task_id);
            const result = listAgentResults(node.task_id).at(-1);
            return { node_id: node.node_id, kind: node.kind, join_policy: node.join_policy, status: node.status, depends_on: node.depends_on, requested_tools: task?.context.requested_allowed_tools || [], result_status: result?.status || null, completion_contract: result?.verification.evidence.completion_contract || null };
          }),
        };
      })(),
    };
    assert.equal(eligibleDryRun.status, 0, eligibleDryRun.stderr);
    assert.equal((parseOutput(eligibleDryRun).candidates as unknown[]).length, 1);

    const lease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "historical-repair-e2e-holder" })!;
    const contended = runCli(dataDir, ["--workspace", "default", "--dag", dag.dag_id, "--apply"]);
    checkpoint("lease_contended_apply_completed", { lease_contended_apply: cliDiagnostic(contended) });
    assert.equal(contended.status, 1, contended.stderr);
    assert.equal((parseOutput(contended).skipped as unknown[]).length, 1);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "failed");
    releaseAgentDagLease(lease);

    const applied = runCli(dataDir, ["--workspace", "default", "--dag", dag.dag_id, "--apply"]);
    checkpoint("repair_apply_completed", { repair_apply: cliDiagnostic(applied) });
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal((parseOutput(applied).repaired as unknown[]).length, 1);
    const repaired = getAgentDag("default", dag.dag_id)!;
    const bindings = repaired.nodes.find((node) => node.node_id === summary.node.node_id)!.metadata.dependency_result_bindings as Record<string, { result_id: string }>;
    for (const source of sources) assert.equal(bindings[source.node.node_id]?.result_id, upstreamResultIds.get(source.node.node_id));

    let summaryCalls = 0;
    const runner = new AgentDagRunner({ turnHandler: async ({ sessionId }) => {
      summaryCalls += 1;
      const child = getSession(sessionId)!;
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"summary":"combined"}' } }) };
    } });
    assert.equal(listAgentDagGates("default", dag.dag_id).find((gate) => gate.gate_id === repairGate.gate_id)?.status, "cancelled");
    checkpoint("runner_started");
    const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    checkpoint("runner_completed", { runner_status: outcome.status });
    assert.equal(outcome.status, "completed");
    assert.equal(summaryCalls, 1);
    for (const source of sources) assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === source.node.node_id).length, 1);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
    assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.resumed"));
    assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"));

    const repeat = runCli(dataDir, ["--workspace", "default", "--dag", dag.dag_id, "--apply"]);
    checkpoint("idempotent_apply_completed", { idempotent_apply: cliDiagnostic(repeat) });
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.equal((parseOutput(repeat).repaired as unknown[]).length, 0);
    timeline.status = "passed";
  } catch (error) {
    timeline.status = "failed";
    timeline.error = error instanceof Error ? error.stack || error.message : String(error);
    throw error;
  } finally {
    timeline.finished_at = new Date().toISOString();
    fs.writeFileSync(reportPath, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");
  }
});
}
