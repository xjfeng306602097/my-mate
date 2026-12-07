import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerAgentDagRecoveryRoutes,
  type AgentDagRecoveryRouteDependencies,
} from "../src/routes/agent-dag-recovery-routes.js";
import {
  registerAgentDagRunControlRoutes,
  type AgentDagRunControlRouteDependencies,
} from "../src/routes/agent-dag-run-control-routes.js";

type Dag = { dag_id: string; session_id: string; status: string };
type Session = Record<string, never>;
type Proposal = { proposal_id: string };
type Aggregation = { status: string; error_message?: string | null };

const dag: Dag = { dag_id: "dag-1", session_id: "session-1", status: "ready" };
const proposal: Proposal = { proposal_id: "proposal-1" };
const fork: Dag = { dag_id: "fork-1", session_id: "session-1", status: "ready" };

async function startRouteServer(
  recovery: AgentDagRecoveryRouteDependencies<Dag, Session, Proposal, Aggregation, Dag>,
  controls: AgentDagRunControlRouteDependencies<Dag, Proposal>,
) {
  const app = express();
  app.use(express.json());
  registerAgentDagRecoveryRoutes(app, recovery);
  registerAgentDagRunControlRoutes(app, controls);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function requestJson(baseUrl: string, path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function createFixtures() {
  const audits: Array<{ action?: string; metadata?: Record<string, string | null> }> = [];
  const forkInputs: Array<Record<string, unknown>> = [];
  const orchestrationChecks: string[] = [];
  const runCalls: string[] = [];
  const summaryCalls: string[] = [];
  const controlCalls: Array<{ operation: string; reason: string; budget?: Record<string, unknown> }> = [];
  let runDagStatus = "ready";
  let gateStatus = "pending";
  let aggregationMode: "not_terminal" | "running" | "completed" | "failed_then_completed" = "failed_then_completed";
  let aggregationCalls = 0;
  let terminalRepair: { terminal?: boolean; lease_held?: boolean } = { terminal: true };
  const terminalRepairCalls: string[] = [];

  const recovery: AgentDagRecoveryRouteDependencies<Dag, Session, Proposal, Aggregation, Dag> = {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    requestActor: () => "recovery-user",
    getAgentDag: (_workspaceId, dagId) => dagId === dag.dag_id ? dag : null,
    getSession: () => ({}),
    assertTaskExecutionRouteAllowsOrchestration: (_session, reason) => { orchestrationChecks.push(reason); },
    forkAgentDag: (input) => {
      if (input.dagId !== dag.dag_id) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
      forkInputs.push(input);
      return fork;
    },
    startPartialDeliveryRepair: () => fork,
    runPartialDeliveryRepair: async (_workspaceId, dagId) => { runCalls.push(dagId); },
    appendAuditEvent: (input) => { audits.push(input); return input; },
    resolveAuthorizedAgentDag: () => ({
      dag: { ...dag, status: aggregationMode === "not_terminal" ? "running" : "failed" },
      proposal,
    }),
    repairAgentDagTerminalEvent: ({ dagId }) => {
      terminalRepairCalls.push(dagId);
      return terminalRepair;
    },
    agentDagAggregationProjection: () => {
      aggregationCalls += 1;
      if (aggregationMode === "not_terminal") return { status: "running" };
      if (aggregationMode === "running") return { status: "running" };
      if (aggregationMode === "completed") return { status: "completed" };
      return aggregationCalls === 1
        ? { status: "failed", error_message: "Provider unavailable." }
        : { status: "completed" };
    },
    synthesizeAgentDagOutcome: async (_workspaceId, dagId) => { summaryCalls.push(dagId); return { message_id: "summary-1" }; },
    sendDomainError: (res, error, fallback) => res.status(fallback.httpStatus).json({
      code: fallback.code,
      message: error instanceof Error ? error.message : fallback.message,
    }),
  };

  const controls: AgentDagRunControlRouteDependencies<Dag, Proposal> = {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    resolveAuthorizedAgentDag: (_workspaceId, requestedId) => {
      if (requestedId !== dag.dag_id) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
      return { dag: { ...dag, status: runDagStatus }, proposal };
    },
    listAgentDagGates: () => [{ status: gateStatus }],
    runAgentDag: async ({ dagId }) => { runCalls.push(dagId); },
    cancelAgentDag: ({ reason }) => { controlCalls.push({ operation: "cancel", reason }); return { ...dag, status: "cancelled" }; },
    pauseAgentDag: ({ reason }) => { controlCalls.push({ operation: "pause", reason }); return { ...dag, status: "paused" }; },
    resumeAgentDag: ({ reason, budgetExtension }) => { controlCalls.push({ operation: "resume", reason, ...(budgetExtension ? { budget: budgetExtension as Record<string, unknown> } : {}) }); return { ...dag, status: "running" }; },
    retryAgentDag: ({ reason }) => { controlCalls.push({ operation: "retry", reason }); return { ...dag, status: "ready" }; },
    synthesizeAgentDagOutcome: async (_workspaceId, dagId) => { summaryCalls.push(dagId); },
    sendDomainError: (res, error, fallback) => res.status(fallback.httpStatus).json({
      code: fallback.code,
      message: error instanceof Error ? error.message : fallback.message,
    }),
  };

  return {
    recovery,
    controls,
    state: () => ({ audits, forkInputs, orchestrationChecks, runCalls, summaryCalls, controlCalls, terminalRepairCalls, aggregationCalls }),
    setRunDagStatus: (status: string) => { runDagStatus = status; },
    setGateStatus: (status: string) => { gateStatus = status; },
    setAggregationMode: (mode: "not_terminal" | "running" | "completed" | "failed_then_completed") => {
      aggregationMode = mode;
      aggregationCalls = 0;
    },
    setTerminalRepair: (result: { terminal?: boolean; lease_held?: boolean }) => { terminalRepair = result; },
  };
}

test("fork and aggregate routes preserve idempotency, terminal guards, and recovery outcomes", async () => {
  const fixture = createFixtures();
  const server = await startRouteServer(fixture.recovery, fixture.controls);
  try {
    const forkResponse = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/fork", {
      checkpoint_id: "checkpoint-1",
      state: { request: { priority: "urgent" } },
      idempotency_key: "client-1",
    });
    assert.equal(forkResponse.status, 201);
    assert.equal(fixture.state().forkInputs[0]?.idempotencyKey, "fork:client-1");
    assert.deepEqual(fixture.state().orchestrationChecks, ["forking this Agent DAG"]);
    assert.equal(fixture.state().audits[0]?.action, "agent_dag.fork");

    fixture.setAggregationMode("not_terminal");
    const notTerminal = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/aggregate", {});
    assert.equal(notTerminal.status, 409);
    assert.equal(notTerminal.body.code, "agent_dag_not_terminal");

    fixture.setAggregationMode("running");
    const running = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/aggregate", {});
    assert.equal(running.status, 409);
    assert.equal(running.body.code, "agent_dag_aggregation_running");

    fixture.setAggregationMode("failed_then_completed");
    const recovered = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/aggregate", {});
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.ok, true);
    assert.deepEqual(fixture.state().summaryCalls, ["dag-1"]);
    assert.deepEqual(fixture.state().terminalRepairCalls, ["dag-1", "dag-1"]);

    fixture.setAggregationMode("completed");
    const alreadyCompleted = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/aggregate", {});
    assert.equal(alreadyCompleted.status, 200);
    assert.equal(alreadyCompleted.body.already_completed, true);
    assert.deepEqual(fixture.state().summaryCalls, ["dag-1"]);
    assert.deepEqual(fixture.state().terminalRepairCalls, ["dag-1", "dag-1", "dag-1"]);

    fixture.setTerminalRepair({ terminal: true, lease_held: true });
    const aggregationCallsBeforePendingRepair = fixture.state().aggregationCalls;
    const repairPending = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/aggregate", {});
    assert.equal(repairPending.status, 409);
    assert.equal(repairPending.body.code, "agent_dag_terminal_repair_pending");
    assert.equal(fixture.state().aggregationCalls, aggregationCallsBeforePendingRepair);
    assert.deepEqual(fixture.state().summaryCalls, ["dag-1"]);

    const missing = await requestJson(server.baseUrl, "/api/agent-dags/missing/fork", {});
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, "agent_dag_fork_failed");
  } finally {
    await server.close();
  }
});

test("run-control routes keep terminal and Human Gate boundaries while preserving control reasons", async () => {
  const fixture = createFixtures();
  const server = await startRouteServer(fixture.recovery, fixture.controls);
  try {
    fixture.setRunDagStatus("completed");
    const terminal = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {});
    assert.equal(terminal.status, 200);
    assert.equal(terminal.body.terminal, true);
    assert.deepEqual(fixture.state().runCalls, []);

    fixture.setRunDagStatus("waiting_human");
    const waiting = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {});
    assert.equal(waiting.status, 409);
    assert.equal(waiting.body.code, "agent_dag_waiting_human");

    fixture.setRunDagStatus("ready");
    const queued = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {});
    assert.equal(queued.status, 202);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(fixture.state().runCalls, ["dag-1"]);
    assert.deepEqual(fixture.state().summaryCalls, ["dag-1"]);

    assert.equal((await requestJson(server.baseUrl, "/api/agent-dags/dag-1/cancel", {})).status, 200);
    assert.equal((await requestJson(server.baseUrl, "/api/agent-dags/dag-1/pause", {})).status, 200);
    assert.equal((await requestJson(server.baseUrl, "/api/agent-dags/dag-1/resume", {})).status, 202);
    assert.equal((await requestJson(server.baseUrl, "/api/agent-dags/dag-1/retry", {})).status, 200);
    assert.deepEqual(fixture.state().controlCalls, [
      { operation: "cancel", reason: "Cancelled by user." },
      { operation: "pause", reason: "Paused by user." },
      { operation: "resume", reason: "Resume requested by user." },
      { operation: "retry", reason: "Retry requested by user." },
    ]);

    const extended = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/resume", {
      reason: "继续执行",
      budget: { max_total_tokens: 400_000, max_total_tool_rounds: 400 },
    });
    assert.equal(extended.status, 202);
    assert.deepEqual(fixture.state().controlCalls.at(-1), {
      operation: "resume",
      reason: "继续执行",
      budget: { max_total_tokens: 400_000, max_total_tool_rounds: 400 },
    });

    const missing = await requestJson(server.baseUrl, "/api/agent-dags/missing/run", {});
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, "agent_dag_run_failed");

    const unauthorizedCancel = await requestJson(server.baseUrl, "/api/agent-dags/missing/cancel", {});
    assert.equal(unauthorizedCancel.status, 404);
    assert.equal(unauthorizedCancel.body.code, "agent_dag_not_found");
  } finally {
    await server.close();
  }
});

test("manual run continues a resolved Human Gate without bypassing a pending decision", async () => {
  const fixture = createFixtures();
  fixture.setRunDagStatus("waiting_human");
  const server = await startRouteServer(fixture.recovery, fixture.controls);
  try {
    const waiting = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {});
    assert.equal(waiting.status, 409);
    assert.deepEqual(fixture.state().runCalls, []);
    fixture.setGateStatus("approved");
    const continued = await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {});
    assert.equal(continued.status, 202);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    assert.deepEqual(fixture.state().runCalls, ["dag-1"]);
    assert.deepEqual(fixture.state().summaryCalls, ["dag-1"]);
    fixture.setGateStatus("pending");
    assert.equal((await requestJson(server.baseUrl, "/api/agent-dags/dag-1/run", {})).status, 409);
    assert.deepEqual(fixture.state().runCalls, ["dag-1"]);
  } finally {
    await server.close();
  }
});
