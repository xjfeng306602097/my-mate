import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerWorkflowRunQueryRoutes,
  type WorkflowRunQueryRouteDependencies,
} from "../src/routes/workflow-run-query-routes.js";

type Session = { session_id: string; workspace_id: string };
type Dag = {
  dag_id: string;
  session_id: string;
  workspace_id: string;
  parent_dag_id: string | null;
  source_message_id: string | null;
};
type Task = { task_id: string };
type Gate = { gate_id: string };
type Run = { agent_run_id: string };
type ChangeSet = { change_set_id: string };
type Summary = {
  workflow_run_id: string;
  attempt_count: number;
  output_summary: { result_count: number; change_set_count: number };
  endpoints: { attempts: string; outputs: string };
};
type Event = { event_id: string };
type Checkpoint = { source_user_message_id: string };
type Activity = { sequence: number };
type Output = { output_id: string };

const root: Dag = {
  dag_id: "run-1",
  session_id: "session-1",
  workspace_id: "default",
  parent_dag_id: null,
  source_message_id: "message-1",
};
const child: Dag = {
  ...root,
  dag_id: "child-1",
  parent_dag_id: root.dag_id,
};
const summary: Summary = {
  workflow_run_id: root.dag_id,
  attempt_count: 1,
  output_summary: { result_count: 1, change_set_count: 1 },
  endpoints: { attempts: "/attempts", outputs: "/outputs" },
};

function dependencies(
  overrides: Partial<WorkflowRunQueryRouteDependencies<
    Session,
    Dag,
    Task,
    Gate,
    Run,
    ChangeSet,
    ChangeSet,
    Summary,
    Event,
    Checkpoint,
    Activity,
    Output
  >> = {},
): WorkflowRunQueryRouteDependencies<
  Session,
  Dag,
  Task,
  Gate,
  Run,
  ChangeSet,
  ChangeSet,
  Summary,
  Event,
  Checkpoint,
  Activity,
  Output
> {
  return {
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    getSession: (sessionId) => sessionId === "session-1"
      ? { session_id: sessionId, workspace_id: "default" }
      : null,
    listAgentDags: () => [root, child],
    paginateWorkflowRunRoots: ({ roots }) => ({
      items: roots,
      has_more: true,
      next_before: "cursor-1",
    }),
    listSessionChangeSets: () => [{ change_set_id: "change-1" }],
    normalizeActivityChangeSets: (changeSets) => changeSets,
    workflowRunListSummaries: () => [summary],
    workflowRunRoot: (sessionId, workflowRunId) =>
      sessionId === "session-1" && workflowRunId === "run-1" ? root : null,
    workflowRunFacts: () => ({
      summary,
      dags: [root, child],
      gates: [{ gate_id: "gate-1" }],
      agentRuns: [{ agent_run_id: "attempt-1" }],
      changeSets: [{ change_set_id: "change-1" }],
      aggregation: { status: "completed" },
    }),
    listAgentTasks: (_workspaceId, dagId) => [{ task_id: `task-${dagId}` }],
    workflowRunAttemptsPage: (_runs, before) => {
      if (before === "bad") {
        throw Object.assign(new Error("Bad attempt cursor."), {
          code: "workflow_attempt_cursor_invalid",
        });
      }
      return {
        items: [{ agent_run_id: "attempt-1" }],
        has_more: false,
        next_before: null,
      };
    },
    workflowRunOutputsPage: (_facts, before) => {
      if (before === "bad") {
        throw Object.assign(new Error("Bad output cursor."), {
          code: "workflow_output_cursor_invalid",
        });
      }
      return {
        items: [{ output_id: "output-1" }],
        has_more: false,
        next_before: null,
      };
    },
    auditPersistedWorkflowLifecycle: () => ({ valid: true }),
    listAgentDagEvents: () => [{ event_id: "event-1" }],
    listTaskCheckpoints: () => [
      { source_user_message_id: "message-1" },
      { source_user_message_id: "other-message" },
    ],
    projectTaskActivityEvents: ({ checkpoints }) => {
      assert.deepEqual(checkpoints, [{ source_user_message_id: "message-1" }]);
      return [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }];
    },
    ...overrides,
  };
}

async function startRouteServer(
  routeDependencies: ReturnType<typeof dependencies>,
) {
  const app = express();
  registerWorkflowRunQueryRoutes(app, routeDependencies);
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

test("Workflow Run list preserves Session scoping and cursor envelope", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const missing = await fetch(`${server.baseUrl}/api/sessions/missing/workflow-runs`);
    assert.equal(missing.status, 404);

    const response = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs?limit=1`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.items, [summary]);
    assert.equal(body.has_more, true);
    assert.equal(body.next_before, "cursor-1");
  } finally {
    await server.close();
  }
});

test("Workflow Run detail retains compatibility fields and lazy endpoints", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const missing = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/missing`,
    );
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, "workflow_run_not_found");

    const response = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.workflow_run.workflow_run_id, "run-1");
    assert.equal(body.detail.tasks.length, 2);
    assert.equal(body.detail.output_count, 2);
    assert.equal(body.dag.dag_id, "run-1");
    assert.equal(body.lifecycle_audit.valid, true);
    assert.equal(body.attempts.items[0].events_endpoint, "/api/agent-runs/attempt-1/events");
    assert.equal(body.outputs.endpoint, "/outputs");
  } finally {
    await server.close();
  }
});

test("Workflow Run events apply bounded sequence pagination", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const response = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1/events?after=1&limit=1`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.items, [{ sequence: 2 }]);
    assert.equal(body.after, 1);
    assert.equal(body.next_after, 2);
    assert.equal(body.has_more, true);
    assert.equal(body.source_truncated, false);
  } finally {
    await server.close();
  }
});

test("Workflow Run attempts and outputs preserve cursor errors", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const attempts = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1/attempts`,
    ).then((response) => response.json());
    assert.equal(attempts.items[0].events_endpoint, "/api/agent-runs/attempt-1/events");

    const invalidAttempt = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1/attempts?before=bad`,
    );
    assert.equal(invalidAttempt.status, 400);
    assert.equal((await invalidAttempt.json()).code, "workflow_attempt_cursor_invalid");

    const outputs = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1/outputs`,
    ).then((response) => response.json());
    assert.deepEqual(outputs.items, [{ output_id: "output-1" }]);

    const invalidOutput = await fetch(
      `${server.baseUrl}/api/sessions/session-1/workflow-runs/run-1/outputs?before=bad`,
    );
    assert.equal(invalidOutput.status, 400);
    assert.equal((await invalidOutput.json()).code, "workflow_output_cursor_invalid");
  } finally {
    await server.close();
  }
});
