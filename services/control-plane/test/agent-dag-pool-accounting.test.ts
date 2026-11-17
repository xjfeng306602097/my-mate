import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-pool-accounting-"));
process.env.MY_MATE_DATA_DIR = root;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "pool-accounting-test-secret-at-least-32-characters";

const { AgentDagRunner } = await import("../src/agent-dag-runner.js");
const { addAgentDagTask, createAgentDag, getAgentDag, saveAgentDag, saveAgentTask } = await import("../src/agent-orchestration-store.js");
const { createAgentBindingSnapshot, createAgentRun, listAgentRuns, saveAgentRun, upsertAgentDefinition } = await import("../src/agent-runtime-store.js");
const { recordProviderConnectionVerification, upsertProviderConnection } = await import("../src/provider-connection-store.js");
const { createSession, getSession, saveSession } = await import("../src/session-store.js");
const { createSessionMessage } = await import("../src/session-message-store.js");
const { beginTaskCheckpoint, transitionTaskCheckpoint, updateTaskCheckpointLongTaskRuntime } = await import("../src/task-checkpoint-store.js");
const { createJsonStorageBackend, setJsonStorageBackend } = await import("../src/storage-backend.js");
const { overrideDataDir } = await import("../src/config.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { isWorkflowRuntimeRelationalPrimaryAdapterActive } = await import("../src/relational/workflow/primary-store.js");
const { openRelationalDatabase } = await import("../src/db/sqlite-database.js");
const { estimateAgentTaskCost, estimateAgentTaskTokenBudget } = await import("../src/agent-execution-cost.js");

function fixture(backend: "file-json" | "relational_primary", priorRounds = 0) {
  const dataDir = fs.mkdtempSync(path.join(root, "case-"));
  process.env.MY_MATE_DATA_DIR = dataDir;
  process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "control-plane.sqlite3");
  process.env.MY_MATE_STORAGE_BACKEND = backend === "file-json" ? "file-json" : "sqlite";
  process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
  overrideDataDir(dataDir);
  setJsonStorageBackend(createJsonStorageBackend(process.env.MY_MATE_STORAGE_BACKEND));
  const catalog = path.join(dataDir, "pricing.json");
  process.env.MY_MATE_PRICING_CATALOG_PATH = catalog;
  const provider = upsertProviderConnection({ connection_id: "pool-provider", name: "Pool Provider", agent_runtime: "glm",
    provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["pool-model"],
    default_model: "pool-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    detail: "fixture", duration_ms: 1, model: "pool-model" });
  upsertAgentDefinition({ agentId: "pool-worker", name: "Pool Worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: provider.connection_id, model: "pool-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "pool-worker" });
  fs.writeFileSync(catalog, JSON.stringify({ catalog_id: "fixture", catalog_version: "1", entries: [{ provider: binding.provider_id, model: "pool-model",
    currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2" }] }));
  const session = createSession({ title: "Pool accounting", provider_connection_id: provider.connection_id, model: "pool-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pool-accounting",
    title: "Pool accounting", objective: "Complete the supplied notes.", orchestratorBinding: binding, createdBy: "test",
    policy: { max_concurrency: 2, max_total_tool_rounds: priorRounds + 8 } });
  const fast = addAgentDagTask({ dag, name: "Fast", objective: "Return the first supplied note.", binding, maxToolRounds: 4, idempotencyKey: "fast" });
  const slow = addAgentDagTask({ dag, name: "Slow", objective: "Return the other supplied note.", binding, maxToolRounds: 4, idempotencyKey: "slow" });
  const child = addAgentDagTask({ dag, name: "Child", objective: "Use the first supplied note.", binding, maxToolRounds: 4,
    dependsOn: [fast.node.node_id], idempotencyKey: "child" });
  let previousSessionId: string | null = null;
  if (priorRounds) {
    const previous = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding,
      workflowRunId: dag.dag_id, nodeRunId: fast.node.node_id, metadata: { execution_generation: 1 } });
    const child = createSession({ title: "Prior child", provider_connection_id: provider.connection_id, model: "pool-model" });
    child.metadata = { ...child.metadata, agent_task_id: fast.task.task_id, execution_boundary: "control-plane-in-process" };
    saveSession(child);
    previousSessionId = child.session_id;
    recordCheckpoint(child, priorRounds, 100, 10);
    previous.session_id = child.session_id;
    previous.status = "completed";
    previous.finished_at = new Date().toISOString();
    saveAgentRun(previous);
    fast.task.assigned_agent_run_id = previous.agent_run_id;
    saveAgentTask(fast.task);
    fast.node.metadata = { ...fast.node.metadata, execution_generation: 1, completion_resume_run_id: previous.agent_run_id,
      tool_budget_consumed_rounds: priorRounds, next_execution_origin: "revision" };
  }
  saveAgentDag(dag);
  if (backend === "relational_primary") runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir,
    domains: ["workflow-runtime"], targetPhase: "relational_primary", updatedBy: "test",
    runtimeCapabilities: { "workflow-runtime": { reader: true, writer: true, isActive: isWorkflowRuntimeRelationalPrimaryAdapterActive,
      evidence: "pool accounting regression" } } });
  return { dag, fast, slow, child, previousSessionId };
}

function recordCheckpoint(session: NonNullable<ReturnType<typeof getSession>>, rounds: number, inputTokens: number, outputTokens: number) {
  const user = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Supplied note." } });
  const assistant = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Note complete." } });
  const checkpoint = beginTaskCheckpoint({ session, sourceUserMessageId: user.message_id });
  const updated = updateTaskCheckpointLongTaskRuntime(checkpoint, { ...checkpoint.long_task_runtime,
    cumulative_input_tokens: inputTokens, cumulative_reported_input_tokens: inputTokens, input_token_accounting: "reported",
    cumulative_output_tokens: outputTokens, cumulative_total_tokens: inputTokens + outputTokens, cumulative_tool_rounds: rounds });
  transitionTaskCheckpoint(updated, { status: "completed", reason: "turn_completed", sourceAssistantMessageId: assistant.message_id });
  return assistant;
}

for (const backend of ["file-json", "relational_primary"] as const) {
  for (const priorRounds of [0, 3]) {
    test(`unused tool capacity starts a fast descendant before a slow sibling (${backend}, prior=${priorRounds})`, { timeout: 20_000 }, async () => {
      const { dag, fast, previousSessionId } = fixture(backend, priorRounds);
      let releaseSlow!: () => void;
      const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
      let slowFinished = false;
      let childBeforeSlow = false;
      const allocations: Record<string, number> = {};
      const fallback = setTimeout(releaseSlow, 10_000);
      const runner = new AgentDagRunner({ turnHandler: async input => {
        const child = getSession(input.sessionId)!;
        const run = listAgentRuns("default").find(candidate => candidate.session_id === child.session_id && candidate.status === "running")!;
        const title = dag.nodes.find(node => node.node_id === run.node_run_id)!.name;
        allocations[title] = input.maxToolRounds! - (input.accumulatedToolRounds || 0);
        if (title === "Fast" && previousSessionId) assert.equal(child.session_id, previousSessionId);
        if (title === "Slow") { await slow; slowFinished = true; }
        if (title === "Child") { childBeforeSlow = !slowFinished; releaseSlow(); }
        assert.ok(allocations[title] > 0, title);
        return { session: child, assistantMessage: recordCheckpoint(child, title === "Slow" ? 4 : 1, 40, 5),
          toolRoundsUsed: (input.accumulatedToolRounds || 0) + (title === "Slow" ? 4 : 1) };
      } });
      try {
        assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
        assert.equal(childBeforeSlow, true);
        assert.equal(allocations.Child, 3);
        assert.equal(getAgentDag("default", dag.dag_id)!.budget_usage.tool_rounds, priorRounds + 6);
        if (backend === "relational_primary") {
          const database = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
          try {
            const receipt = database.prepare("SELECT actual_tool_rounds,actual_tokens,actual_cost_usd FROM relational_agent_dag_budget_reservations WHERE node_id=?").get(fast.node.node_id) as Record<string, number>;
            assert.equal(receipt.actual_tool_rounds, 1);
            assert.equal(receipt.actual_tokens, 45);
            assert.ok(Math.abs(receipt.actual_cost_usd - 0.00005) < 1e-12, JSON.stringify(receipt));
          } finally { database.close(); }
        }
      } finally { clearTimeout(fallback); releaseSlow(); }
    });
  }

  for (const limit of ["tools", "tokens", "cost", "missing_usage", "invalid_usage"] as const) {
    test(`pool refunds preserve ${limit} admission (${backend})`, { timeout: 20_000 }, async () => {
      const { dag, fast, slow, child } = fixture(backend);
      for (const entry of [fast, slow, child]) {
        entry.task.budget.max_output_tokens = entry === child ? 1 : 100;
        saveAgentTask(entry.task);
      }
      const fastTokens = estimateAgentTaskTokenBudget(fast.task);
      const fastCost = estimateAgentTaskCost(fast.task);
      if (limit === "tokens") dag.policy.max_total_tokens = fastTokens + estimateAgentTaskTokenBudget(slow.task);
      if (limit === "cost") dag.policy.max_cost_usd = fastCost.estimated_cost_usd! + estimateAgentTaskCost(slow.task).estimated_cost_usd! + 1e-12;
      saveAgentDag(dag);
      let releaseSlow!: () => void;
      const slowReady = new Promise<void>(resolve => { releaseSlow = resolve; });
      let slowFinished = false;
      let childBeforeSlow = false;
      let childCalls = 0;
      const fallback = setTimeout(releaseSlow, 10_000);
      const runner = new AgentDagRunner({ turnHandler: async input => {
        const session = getSession(input.sessionId)!;
        const taskId = String(session.metadata.agent_task_id);
        if (taskId === slow.task.task_id) { await slowReady; slowFinished = true; }
        if (taskId === child.task.task_id) { childCalls += 1; childBeforeSlow = !slowFinished; }
        const rounds = taskId === slow.task.task_id || (taskId === fast.task.task_id && limit === "tools") ? 4 : 1;
        const inputTokens = taskId === fast.task.task_id && limit === "tokens" ? fastTokens - 1
          : taskId === fast.task.task_id && limit === "cost" ? fastCost.input_tokens : 1;
        const outputTokens = taskId === fast.task.task_id && limit === "tokens" ? 1
          : taskId === fast.task.task_id && limit === "cost" ? fastCost.output_tokens : 0;
        return { session, assistantMessage: limit.endsWith("usage") && taskId === fast.task.task_id
          ? createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Note complete." } })
          : recordCheckpoint(session, rounds, inputTokens, outputTokens), toolRoundsUsed: rounds };
      } });
      const internal = runner as unknown as { executeNode: (...args: unknown[]) => Promise<void> };
      const executeNode = internal.executeNode.bind(runner);
      internal.executeNode = async (...args) => {
        await executeNode(...args);
        if ((args[1] as { task_id: string }).task_id !== fast.task.task_id) return;
        if (limit.endsWith("usage")) {
          const run = listAgentRuns("default").find(candidate => candidate.node_run_id === fast.node.node_id)!;
          run.metadata = { ...run.metadata, usage_summary: limit === "missing_usage" ? {}
            : { tool_rounds: -1, total_tokens: "unknown", estimated_cost_usd: null } };
          saveAgentRun(run, { recovery: true });
        }
        void nextTick().then(() => nextTick()).then(releaseSlow);
      };
      try {
        const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
        assert.equal(childBeforeSlow, false);
        assert.equal(outcome.status, limit === "tools" ? "waiting_human" : "completed");
        assert.equal(childCalls, limit === "tools" ? 0 : 1);
        const persisted = getAgentDag("default", dag.dag_id)!;
        assert.ok(persisted.budget_usage.tool_rounds <= persisted.policy.max_total_tool_rounds);
        if (limit.endsWith("usage")) {
          if (backend === "relational_primary") {
            const database = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
            try {
              const receipt = database.prepare("SELECT reserved_tool_rounds,actual_tool_rounds,reserved_tokens,actual_tokens,reserved_cost_usd,actual_cost_usd FROM relational_agent_dag_budget_reservations WHERE node_id=?").get(fast.node.node_id) as Record<string, number>;
              assert.equal(receipt.actual_tool_rounds, receipt.reserved_tool_rounds);
              assert.equal(receipt.actual_tokens, receipt.reserved_tokens);
              assert.equal(receipt.actual_cost_usd, receipt.reserved_cost_usd);
            } finally { database.close(); }
          }
        }
        if (limit === "tokens") assert.ok(persisted.budget_usage.tokens <= persisted.policy.max_total_tokens!);
        if (limit === "cost") assert.ok(persisted.budget_usage.estimated_cost_usd <= persisted.policy.max_cost_usd!);
      } finally { clearTimeout(fallback); releaseSlow(); }
    });
  }
}
