import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AgentDagRunner, repairAgentDagTerminalEvent } from "../src/agent-dag-runner.js";
import { createAgentDag, addAgentDagTask, getAgentDag, listAgentResults, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { acquireAgentDagLease, getAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { resetTestRoot } from "./helpers.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";

function configureFixture() {
  const connection = upsertProviderConnection({
    connection_id: "restart-fixture-provider",
    name: "Restart fixture provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://restart-fixture.invalid",
    models: ["restart-fixture-model"],
    default_model: "restart-fixture-model",
    api_key: "restart-fixture-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "restart-fixture-model",
  });
  upsertAgentDefinition({
    agentId: "restart-fixture-agent",
    name: "Restart fixture agent",
    createdBy: "restart-fixture",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "restart-fixture-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "restart-fixture-agent" });
}

function runFixture(mode: string, dagId: string, dataDir: string): { child: ChildProcess; done: Promise<{ code: number | null; output: string }> } {
  const runtime = process.execPath;
  const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = path.join(serviceRoot, "test", "fixtures", "agent-dag-restart-worker.ts");
  const child = spawn(runtime, ["--experimental-sqlite", "--import", "tsx", fixture, mode, dagId], {
    cwd: serviceRoot,
    env: { ...process.env, MY_MATE_DATA_DIR: dataDir, MY_MATE_ALLOW_DEV_IDENTITY: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const done = new Promise<{ code: number | null; output: string }>((resolve) => child.on("exit", (code) => resolve({ code, output })));
  return { child, done };
}

function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("Timed out waiting for persisted DAG state."));
      setTimeout(poll, 20);
    };
    poll();
  });
}

function restartDiagnostic(dagId: string) {
  const dag = getAgentDag("default", dagId);
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dagId);
  return JSON.stringify({
    dag: { status: dag?.status, revision: dag?.revision, nodes: dag?.nodes.map((node) => ({ id: node.node_id, name: node.name, status: node.status, error_code: node.metadata.error_code, generation: node.metadata.execution_generation })) },
    runs: runs.map((run) => ({ id: run.agent_run_id, node_id: run.node_run_id, status: run.status, session_id: run.session_id, error_code: run.error_code, dispatch_binding: run.metadata.dispatch_binding || null, checkpoint: run.session_id ? getLatestTaskCheckpoint(run.session_id)?.status || null : null })),
    events: listAgentDagEvents({ workspaceId: "default", dagId }).map((event) => ({ sequence: event.sequence, type: event.type, node_id: event.node_id })),
  });
}

for (const backend of ["file-json", "sqlite", "relational_primary"] as const) {
test(`real Agent DAG process restart recovers a partial parallel join (${backend})`, { timeout: 90_000 }, async (t) => {
  resetTestRoot();
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  fs.mkdirSync(dataDir, { recursive: true });
  const relationalPrimary = backend === "relational_primary";
  process.env.MY_MATE_STORAGE_BACKEND = relationalPrimary ? "sqlite" : backend;
  process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
  if (relationalPrimary) {
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "restart-relational-primary-test-secret-key-at-least-32";
  }
  setJsonStorageBackend(createJsonStorageBackend(relationalPrimary ? "sqlite" : backend));
  const binding = configureFixture();
  const session = createSession({ title: "Process restart fixture", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "restart-process", title: "Process restart fixture", objective: "Recover a partial parallel join", orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 5 }, createdBy: "restart-fixture" });
  const fast = addAgentDagTask({ dag, name: "Fast branch", objective: "Complete immediately.", binding, idempotencyKey: "restart-fast" });
  const slow = addAgentDagTask({ dag, name: "Slow branch", objective: "Remain running until the process is killed.", binding, idempotencyKey: "restart-slow" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Compare the completed upstream results.", binding, dependsOn: [fast.node.node_id, slow.node.node_id], joinPolicy: "all", idempotencyKey: "restart-summary" });
  if (relationalPrimary) {
    const cutover = runRelationalCutover({
      databasePath: process.env.MY_MATE_SQLITE_PATH,
      dataDir,
      domains: ["workflow-runtime"],
      targetPhase: "relational_primary",
      updatedBy: "restart-process-e2e",
      runtimeCapabilities: {
        "workflow-runtime": {
          reader: true,
          writer: true,
          isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }),
          evidence: "restart process recovery through relational workflow runtime primary",
        },
      },
    });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    // The cutover itself uses the Python helper configuration from the
    // relational-primary suite. Child runners use Node's SQLite binding so
    // their JSON mirror reads do not contend with the migrator helper.
    process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  }

  const primary = runFixture(relationalPrimary ? "run-complete-and-hold" : "run-and-hold", dag.dag_id, dataDir);
  t.after(async () => {
    if (primary.child.exitCode === null && primary.child.signalCode === null) primary.child.kill("SIGKILL");
    await primary.done;
  });
  try {
    await waitFor(() => {
      const current = getAgentDag("default", dag.dag_id);
      return current?.nodes.find((node) => node.node_id === fast.node.node_id)?.status === "completed" &&
        current.nodes.find((node) => node.node_id === slow.node.node_id)?.status === "running" &&
        listAgentRuns("default").some((run) => run.node_run_id === slow.node.node_id && run.session_id &&
          getLatestTaskCheckpoint(run.session_id)?.status === (relationalPrimary ? "completed" : "in_progress"));
    });
  } catch (error) {
    primary.child.kill("SIGKILL");
    const diagnostic = await primary.done;
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nfixture exit=${diagnostic.code}\n${diagnostic.output}\n${restartDiagnostic(dag.dag_id)}`);
  }
  const staleDag = structuredClone(getAgentDag("default", dag.dag_id)!);
  const staleLease = getAgentDagLease("default", dag.dag_id);
  assert.ok(staleLease && staleLease.status === "active");
  const contenderProcess = runFixture("contend", dag.dag_id, dataDir);
  t.after(async () => {
    if (contenderProcess.child.exitCode === null && contenderProcess.child.signalCode === null) contenderProcess.child.kill("SIGKILL");
    await contenderProcess.done;
  });
  const contender = await contenderProcess.done;
  if (!contender.output.includes('"already_running":true')) {
    const primaryWasRunning = primary.child.exitCode === null && primary.child.signalCode === null;
    if (primaryWasRunning) primary.child.kill("SIGKILL");
    const diagnostic = await primary.done;
    throw new Error(`Contender did not observe the active lease (primary_was_running=${primaryWasRunning}, primary_exit=${diagnostic.code}, contender_exit=${contender.code}):\ncontender=${contender.output}\nprimary=${diagnostic.output}`);
  }
  assert.equal(contender.code, 0, contender.output);
  assert.match(contender.output, /"already_running":true/);
  assert.doesNotMatch(contender.output, /UNEXPECTED_TURN/);
  // The primary is intentionally terminated while one branch is in-flight.
  // The promise remains pending until the child is killed below.
  primary.child.kill("SIGKILL");
  const primaryResult = await primary.done;
  assert.notEqual(primaryResult.code, 0);

  // SQLite writes take longer than in-memory/file fixtures; let the killed
  // owner's lease expire without manufacturing heartbeat starvation.
  await new Promise((resolve) => setTimeout(resolve, 3_150));
  const recovery = runFixture("recover-and-finish", dag.dag_id, dataDir);
  t.after(async () => {
    if (recovery.child.exitCode === null && recovery.child.signalCode === null) recovery.child.kill("SIGKILL");
    await recovery.done;
  });
  const recoveryResult = await recovery.done;
  assert.equal(recoveryResult.code, 0, recoveryResult.output);
  assert.match(recoveryResult.output, /RECOVERED:true/);

  const finalDag = getAgentDag("default", dag.dag_id)!;
  assert.equal(finalDag.status, "completed", `${recoveryResult.output}\n${restartDiagnostic(dag.dag_id)}`);
  assert.equal(finalDag.nodes.find((node) => node.node_id === fast.node.node_id)?.status, "completed");
  assert.equal(finalDag.nodes.find((node) => node.node_id === slow.node.node_id)?.status, "completed");
  const summaryNode = finalDag.nodes.find((node) => node.node_id === summary.node.node_id)!;
  assert.equal(summaryNode.status, "completed");
  const bindings = summaryNode.metadata.dependency_result_bindings as Record<string, { result_id: string }>;
  assert.equal(bindings[fast.node.node_id]?.result_id, listAgentResults(fast.task.task_id).at(-1)?.result_id);
  assert.equal(bindings[slow.node.node_id]?.result_id, listAgentResults(slow.task.task_id).at(-1)?.result_id);
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id);
  assert.equal(runs.filter((run) => run.node_run_id === fast.node.node_id).length, 1);
  const slowRuns = runs.filter((run) => run.node_run_id === slow.node.node_id);
  assert.equal(slowRuns.length, relationalPrimary ? 1 : 2, "Completed checkpoints are finalized from their original AgentRun.");
  assert.equal(new Set(slowRuns.map((run) => run.session_id)).size, 1, "Restart must resume the same child Session.");
  assert.equal(getLatestTaskCheckpoint(slowRuns[0]!.session_id!)?.status, "completed");
  if (relationalPrimary) assert.doesNotMatch(recoveryResult.output, /UNEXPECTED_TURN/);
  if (relationalPrimary) {
    const slowUsage = slowRuns.map((run) => run.metadata.usage_summary as { total_tokens?: number; tool_rounds?: number });
    assert.deepEqual(slowUsage.map((usage) => usage.total_tokens), [100]);
    const otherUsage = runs
      .filter((run) => run.node_run_id !== slow.node.node_id)
      .reduce((total, run) => total + Number((run.metadata.usage_summary as { total_tokens?: number } | undefined)?.total_tokens || 0), 0);
    const otherToolRounds = runs
      .filter((run) => run.node_run_id !== slow.node.node_id)
      .reduce((total, run) => total + Number((run.metadata.usage_summary as { tool_rounds?: number } | undefined)?.tool_rounds || 0), 0);
    assert.equal(finalDag.budget_usage.tokens, 100 + otherUsage, "Reused Session checkpoint tokens must be charged once.");
    assert.equal(finalDag.budget_usage.tool_rounds, 4 + otherToolRounds, "Reused Session actions must be charged once.");
  }
  assert.equal(runs.filter((run) => run.node_run_id === summary.node.node_id).length, 1);
  assert.equal(relationalPrimary ? getAgentDagLease("default", dag.dag_id) : getAgentDagLease("default", dag.dag_id)?.status, relationalPrimary ? null : "released");
  assert.ok(
    listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"),
    `Missing terminal DAG event. ${restartDiagnostic(dag.dag_id)}`,
  );
  assert.ok(
    listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.resumed" && (event.payload as { recovery?: unknown }).recovery === "durable_in_process_checkpoint"),
    `Missing in-process checkpoint recovery audit event. ${restartDiagnostic(dag.dag_id)}`,
  );
  assert.throws(
    () => saveAgentDag(staleDag, { fence: { lease_id: staleLease.lease_id, fencing_token: staleLease.fencing_token } }),
    (error: unknown) => (error as { code?: string })?.code === "agent_dag_lease_fenced",
  );
});
}

test("terminal restart repairs a crash window before the terminal DAG event", async () => {
  resetTestRoot();
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  fs.mkdirSync(dataDir, { recursive: true });
  const binding = configureFixture();
  const session = createSession({ title: "Terminal event repair", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "terminal-event-repair", title: "Terminal event repair", objective: "Repair terminal event", orchestratorBinding: binding, createdBy: "restart-fixture" });
  const task = addAgentDagTask({ dag, name: "Completed branch", objective: "Complete", binding, idempotencyKey: "terminal-event-task" });
  dag.status = "running";
  task.node.status = "running";
  task.task.status = "running";
  saveAgentTask(task.task);
  saveAgentDag(dag);
  const nonterminal = repairAgentDagTerminalEvent({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(nonterminal.terminal, false);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"), false);
  dag.status = "completed";
  task.node.status = "completed";
  task.task.status = "completed";
  // Simulate the durable terminal snapshot having committed immediately
  // before the process crashed while appending run.completed.
  saveAgentTask(task.task);
  saveAgentDag(dag);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"), false);
  const concurrentLease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "concurrent-terminal-repair", ttlMs: 10_000 });
  assert.ok(concurrentLease);
  const held = repairAgentDagTerminalEvent({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(held.lease_held, true);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.completed"), false);
  assert.equal(releaseAgentDagLease(concurrentLease), true);
  const outcome = repairAgentDagTerminalEvent({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.terminal, true);
  const events = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(events.filter((event) => event.type === "run.completed").length, 1);
  await new AgentDagRunner({ turnHandler: async () => { throw new Error("terminal DAG must not execute"); } }).run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "run.completed").length, 1);
});
