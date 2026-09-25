import { createAgentRun } from "../../src/agent-runtime-store.js";
import { getAgentDag, getAgentTask } from "../../src/agent-orchestration-store.js";
import {
  reclaimExpiredAgentDagBudgetReservations,
  reserveAgentDagBudget,
} from "../../src/agent-dag-budget-store.js";

const mode = process.argv[2];
const dagId = process.argv[3];
const nodeId = process.argv[4];
if (!dagId || !nodeId || !["create-and-hold", "recover-after-ttl"].includes(mode || "")) {
  throw new Error("Usage: agent-dag-budget-gap-worker.ts <create-and-hold|recover-after-ttl> <dag-id> <node-id>");
}

const dag = getAgentDag("default", dagId);
const node = dag?.nodes.find((candidate) => candidate.node_id === nodeId);
const task = node ? getAgentTask("default", node.task_id) : null;
if (!dag || !node || !task) throw new Error("The requested fixture DAG node is unavailable.");

const limits = {
  agent_runs: dag.policy.max_total_agent_runs,
  tool_rounds: dag.policy.max_total_tool_rounds,
  runtime_seconds: dag.policy.max_runtime_seconds,
  tokens: Number.MAX_SAFE_INTEGER,
};
const generation = 1;
const reservationId = `acceptance_budget_${dagId}_${nodeId}_${generation}`;
const idempotencyKey = `acceptance:${nodeId}:generation:${generation}`;

if (mode === "create-and-hold") {
  const reservation = reserveAgentDagBudget({
    workspaceId: dag.workspace_id,
    dagId: dag.dag_id,
    ownerId: "acceptance-gap-owner",
    idempotencyKey,
    reservationId,
    nodeId,
    executionGeneration: generation,
    reserved: { agent_runs: 1, tool_rounds: 0 },
    usage: dag.budget_usage,
    limits,
    ttlMs: 500,
  });
  if (!reservation) throw new Error("Fixture reservation was not admitted.");
  const run = createAgentRun({
    workspaceId: dag.workspace_id,
    kind: "delegation",
    bindingSnapshot: task.binding_snapshot,
    workflowRunId: dag.dag_id,
    nodeRunId: node.node_id,
    attempt: 1,
    metadata: { dag_id: dag.dag_id, agent_dag_id: dag.dag_id, node_id: node.node_id, execution_generation: generation, acceptance_fixture: "before_budget_projection" },
  });
  process.stdout.write(`${JSON.stringify({ phase: "agent_run_written_before_budget_projection", reservation_id: reservation.reservation_id, agent_run_id: run.agent_run_id })}\n`);
  // Keep the fixture process alive until the parent sends SIGKILL. An
  // unresolved Promise alone does not retain Node's event loop.
  await new Promise<void>(() => { setInterval(() => {}, 1_000); });
} else {
  const reclaimed = reclaimExpiredAgentDagBudgetReservations();
  const replacement = reserveAgentDagBudget({
    workspaceId: dag.workspace_id,
    dagId: dag.dag_id,
    ownerId: "acceptance-replacement-owner",
    idempotencyKey: `acceptance:${nodeId}:replacement`,
    reservationId: `acceptance_replacement_${dagId}_${nodeId}`,
    nodeId: `${nodeId}-replacement`,
    executionGeneration: 1,
    reserved: { agent_runs: 1, tool_rounds: 0 },
    usage: dag.budget_usage,
    limits,
    ttlMs: 500,
  });
  process.stdout.write(`${JSON.stringify({ phase: "replacement_admission", reclaimed, replacement_admitted: Boolean(replacement) })}\n`);
}
