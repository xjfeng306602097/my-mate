import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  getAgentTask,
  listAgentDagGates,
  listAgentResults,
  resolveAgentDagGate,
  saveAgentTask,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";

function configure() {
  const connection = upsertProviderConnection({
    connection_id: "rb-provider", name: "RB Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["rb-model"], default_model: "rb-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "t", duration_ms: 1, model: "rb-model" });
  for (const [agentId, role] of [["rb-main", "orchestrator"], ["rb-worker", "worker"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: {
        role,
        model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "rb-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  return { main: createAgentBindingSnapshot({ agentId: "rb-main" }), worker: createAgentBindingSnapshot({ agentId: "rb-worker" }) };
}

function buildDag(key: string, withDownstream = false) {
  resetTestRoot();
  const { main, worker } = configure();
  const session = createSession({ title: key, provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: `rb-${key}`, title: key, objective: "Budget pause", orchestratorBinding: main, createdBy: "test" });
  const first = addAgentDagTask({ dag, name: "Slow worker", objective: "Research", binding: worker, retryPolicy: { max_attempts: 1, backoff_seconds: 0 }, idempotencyKey: `rb-${key}-1` });
  const task = getAgentTask("default", first.task.task_id)!;
  task.budget.max_runtime_seconds = 1;
  saveAgentTask(task);
  const second = withDownstream
    ? addAgentDagTask({ dag, name: "Downstream", objective: "Use research", binding: worker, dependsOn: [first.node.node_id], idempotencyKey: `rb-${key}-2` })
    : null;
  return { dag, first, second, worker };
}

const satisfied = (model: string) => ({ response_source: "provider" as const, provider: "glm", model, usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "" } }) as never;

function hangingRunner(partial: string | null, seen: Array<{ budgetSeconds?: number; soft?: number; hard?: number }> = []) {
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      calls += 1;
      const b = input.runtimeBudget;
      seen.push({ budgetSeconds: b?.budgetSeconds, soft: b ? b.softDeadlineAtMs : undefined, hard: b ? b.hardDeadlineAtMs : undefined });
      if (partial) await input.onDelta(partial);
      return new Promise<never>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
      });
    },
  });
  return { runner, calls: () => calls };
}

test("hard task budget pauses the node behind a runtime_budget gate instead of failing the DAG", async () => {
  const { dag, first, worker } = buildDag("pause");
  const seen: Array<{ budgetSeconds?: number; soft?: number; hard?: number }> = [];
  const { runner } = hangingRunner("Partial findings so far.", seen);
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  const persisted = getAgentDag("default", dag.dag_id)!;
  assert.equal(persisted.status, "waiting_human");
  assert.equal(persisted.nodes[0]!.status, "blocked");
  assert.equal(persisted.nodes[0]!.metadata.blocked_reason, "runtime_budget");
  assert.equal(getAgentTask("default", first.task.task_id)!.status, "blocked");
  const run = listAgentRuns("default").find((item) => item.node_run_id === first.node.node_id)!;
  assert.equal(run.status, "waiting_human");
  assert.equal(run.error_code, "agent_task_runtime_budget");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === first.node.node_id)!;
  assert.equal(gate.status, "pending");
  assert.equal(gate.category, "runtime_budget");
  const meta = (gate.input_schema as { runtime_budget: { options: string[]; partial_available: boolean; budget_seconds: number } }).runtime_budget;
  assert.deepEqual(meta.options, ["extend", "accept_partial", "retry"]);
  assert.equal(meta.partial_available, true);
  assert.equal(meta.budget_seconds, 1);
  assert.equal(seen[0]!.budgetSeconds, 1);
  assert.ok(seen[0]!.soft! <= seen[0]!.hard!);
  assert.equal(listAgentResults(first.task.task_id).at(-1)?.status, "blocked");
  assert.match(listAgentResults(first.task.task_id).at(-1)!.summary, /Partial findings so far\./u);
  const waiting = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "node.waiting_human").at(-1);
  assert.equal((waiting?.payload as { category?: string }).category, "runtime_budget");
  void worker;
});

test("no partial output means accept_partial is not offered and is rejected", async () => {
  const { dag, first } = buildDag("nopartial");
  await hangingRunner(null).runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === first.node.node_id)!;
  assert.deepEqual((gate.input_schema as { runtime_budget: { options: string[] } }).runtime_budget.options, ["extend", "retry"]);
  assert.throws(
    () => resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "accept_partial" }, resolvedBy: "t" }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_gate_input_invalid",
  );
  assert.throws(
    () => resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "extend", extend_seconds: -5 }, resolvedBy: "t" }),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_gate_input_invalid",
  );
});

test("extend resumes the same node with the extended budget and can complete", async () => {
  const { dag, first, worker } = buildDag("extend");
  const seen: Array<{ budgetSeconds?: number }> = [];
  let second = false;
  const resumable = new AgentDagRunner({
    turnHandler: async (input) => {
      if (second) {
        seen.push({ budgetSeconds: input.runtimeBudget?.budgetSeconds });
        return { session: (await import("../src/session-store.js")).getSession(input.sessionId)!, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: '{"summary":"done"}' } }), providerEvidence: satisfied(worker.model) };
      }
      await input.onDelta("Partial.");
      return new Promise<never>((_r, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
    },
  });
  assert.equal((await resumable.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === first.node.node_id)!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "extend", extend_seconds: 120 }, resolvedBy: "t" });
  second = true;
  const outcome = await resumable.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(seen.at(-1)!.budgetSeconds, 120);
  assert.equal(getAgentTask("default", first.task.task_id)!.budget.max_runtime_seconds, 121);
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes[0]!.status, "completed");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "node.runtime_budget_resolved"), true);
});

test("accept_partial completes the node as partial and unblocks downstream nodes", async () => {
  const { dag, first, second, worker } = buildDag("partial", true);
  let phase = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      if (phase === 1) {
        return { session: (await import("../src/session-store.js")).getSession(input.sessionId)!, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: '{"summary":"downstream done"}' } }), providerEvidence: satisfied(worker.model) };
      }
      await input.onDelta("Half of the research.");
      return new Promise<never>((_r, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
    },
  });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === first.node.node_id)!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "accept_partial" }, resolvedBy: "t" });
  phase = 1;
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const persisted = getAgentDag("default", dag.dag_id)!;
  const node = persisted.nodes.find((candidate) => candidate.node_id === first.node.node_id)!;
  assert.equal(node.status, "completed");
  assert.equal(node.metadata.completion_partial_accepted, true);
  assert.equal(node.metadata.runtime_budget_partial_accepted, true);
  assert.equal(listAgentResults(first.task.task_id).at(-1)?.status, "partial");
  assert.notEqual(persisted.nodes.find((candidate) => candidate.node_id === second!.node.node_id)!.status, "queued");
  assert.equal(persisted.nodes.find((candidate) => candidate.node_id === second!.node.node_id)!.status, "completed");
});

test("retry re-queues the node and runs it again", async () => {
  const { dag, first, worker } = buildDag("retry");
  let phase = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      if (phase === 1) {
        return { session: (await import("../src/session-store.js")).getSession(input.sessionId)!, assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: '{"summary":"done"}' } }), providerEvidence: satisfied(worker.model) };
      }
      return new Promise<never>((_r, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
    },
  });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === first.node.node_id)!;
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "retry" }, resolvedBy: "t" });
  phase = 1;
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
});
