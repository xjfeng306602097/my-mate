import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerAgentDagQueryRoutes,
  type AgentDagQueryRouteDependencies,
} from "../src/routes/agent-dag-query-routes.js";

type Dag = {
  dag_id: string;
  session_id: string;
  workspace_id: string;
  parent_dag_id: string | null;
  updated_at: string;
};
type Run = { run_id: string; workflow_run_id: string | null; node_run_id: string | null };
type Task = { task_id: string };
type Message = { message_id: string };
type Gate = { gate_id: string };
type Event = { sequence: number };
type StateEdit = { edit_id: string };

const root: Dag = {
  dag_id: "dag-root",
  session_id: "session-1",
  workspace_id: "default",
  parent_dag_id: null,
  updated_at: "2026-08-17T01:00:00.000Z",
};
const child: Dag = {
  ...root,
  dag_id: "dag-child",
  parent_dag_id: root.dag_id,
};

function dependencies(
  overrides: Partial<AgentDagQueryRouteDependencies<
    Dag,
    Run,
    Task,
    Message,
    Gate,
    Event,
    StateEdit
  >> = {},
): AgentDagQueryRouteDependencies<
  Dag,
  Run,
  Task,
  Message,
  Gate,
  Event,
  StateEdit
> {
  return {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    listAgentDags: (_workspaceId, sessionId) => sessionId && sessionId !== "session-1"
      ? []
      : [root, child],
    paginateAgentDags: (records, before, limit) => ({
      items: records,
      before: before || null,
      limit,
      has_more: false,
      next_before: null,
    }),
    getAgentDag: (_workspaceId, dagId) => [root, child].find((dag) => dag.dag_id === dagId) || null,
    listWorkflowAgentRuns: (_workspaceId, dagId) => [
      { run_id: `node-${dagId}`, workflow_run_id: dagId, node_run_id: `node-${dagId}` },
      { run_id: `reduce-${dagId}`, workflow_run_id: dagId, node_run_id: null },
    ],
    listAgentTasks: (_workspaceId, dagId) => [{ task_id: `task-${dagId}` }],
    listAgentMessages: (_workspaceId, dagId) => [{ message_id: `message-${dagId}` }],
    listAgentDagGates: (_workspaceId, dagId) => [{ gate_id: `gate-${dagId}` }],
    agentDagAggregationProjection: () => ({ status: "completed" }),
    getAgentDagRunGridView: ({ dagId, maxRuns }) => dagId === root.dag_id
      ? { dag_id: dagId, max_runs: maxRuns }
      : null,
    listAgentDagEvents: ({ limit }) =>
      Array.from({ length: Math.min(3, limit) }, (_, index) => ({ sequence: index + 1 })),
    getNodeExecutionEvidenceView: ({ dagId, nodeId }) => dagId === root.dag_id
      ? { dag_id: dagId, node_id: nodeId }
      : null,
    listAgentDagStateEdits: (_workspaceId, dagId) => [{ edit_id: `edit-${dagId}` }],
    ...overrides,
  };
}

async function startRouteServer(routeDependencies: ReturnType<typeof dependencies>) {
  const app = express();
  registerAgentDagQueryRoutes(app, routeDependencies);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

test("AgentDag list keeps Session and cursor pagination inputs", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const response = await fetch(
      `${server.baseUrl}/api/agent-dags?session_id=session-1&before=dag-next&limit=25`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.items.length, 2);
    assert.equal(body.before, "dag-next");
    assert.equal(body.limit, 25);
  } finally {
    await server.close();
  }
});

test("AgentDag detail expands child DAGs and excludes reduce-only runs", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const missing = await fetch(`${server.baseUrl}/api/agent-dags/missing`);
    assert.equal(missing.status, 404);

    const response = await fetch(`${server.baseUrl}/api/agent-dags/dag-root`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.workflow.dags.map((dag: Dag) => dag.dag_id), ["dag-root", "dag-child"]);
    assert.equal(body.workflow.tasks.length, 2);
    assert.equal(body.workflow.agent_runs.length, 2);
    assert.equal(body.agent_runs.length, 1);
    assert.equal(body.aggregation.status, "completed");
  } finally {
    await server.close();
  }
});

test("timing receives auxiliary execution runs without changing graph inspection attempts", async () => {
  const server = await startRouteServer(dependencies({
    agentDagTimingProjection(dag, runs, gates) {
      return { dag_id: dag.dag_id, run_ids: runs.map((run) => run.run_id), gate_ids: gates.map((gate) => gate.gate_id) };
    },
  }));
  try {
    const body = await fetch(`${server.baseUrl}/api/agent-dags/dag-root`).then((response) => response.json());
    assert.deepEqual(body.timing.run_ids, ["node-dag-root", "reduce-dag-root", "node-dag-child", "reduce-dag-child"]);
    assert.deepEqual(body.timing.gate_ids, ["gate-dag-root"]);
    assert.equal(body.agent_runs.length, 1);
    assert.equal(body.workflow.agent_runs.length, 2);
  } finally {
    await server.close();
  }
});

test("AgentDag grid and node evidence preserve not-found boundaries", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const grid = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-root/grid?max_runs=7`,
    ).then((response) => response.json());
    assert.deepEqual(grid, { dag_id: "dag-root", max_runs: 7 });

    const missingGrid = await fetch(`${server.baseUrl}/api/agent-dags/dag-child/grid`);
    assert.equal(missingGrid.status, 404);

    const evidence = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-root/nodes/node-1/evidence`,
    ).then((response) => response.json());
    assert.deepEqual(evidence, { dag_id: "dag-root", node_id: "node-1" });

    const missingEvidence = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-child/nodes/node-1/evidence`,
    );
    assert.equal(missingEvidence.status, 404);
  } finally {
    await server.close();
  }
});

test("AgentDag events, state edits, and gates remain bounded and scoped", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const events = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-root/events?after_sequence=1&limit=2`,
    ).then((response) => response.json());
    assert.deepEqual(events.items, [{ sequence: 1 }, { sequence: 2 }]);
    assert.equal(events.after_sequence, 1);
    assert.equal(events.next_after_sequence, 2);
    assert.equal(events.has_more, true);

    const stateEdits = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-root/state-edits`,
    ).then((response) => response.json());
    assert.deepEqual(stateEdits.items, [{ edit_id: "edit-dag-root" }]);

    const gates = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-root/gates`,
    ).then((response) => response.json());
    assert.deepEqual(gates.items, [{ gate_id: "gate-dag-root" }]);

    const missingGates = await fetch(`${server.baseUrl}/api/agent-dags/missing/gates`);
    assert.equal(missingGates.status, 404);
  } finally {
    await server.close();
  }
});
