import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  parseAgentEventCursor,
  registerAgentRunQueryRoutes,
  type AgentRunQueryRouteDependencies,
} from "../src/routes/agent-run-query-routes.js";

type Run = {
  agent_run_id: string;
  workspace_id: string;
  created_at: string;
  session_id: string | null;
  workflow_run_id: string | null;
  node_run_id: string | null;
};
type Message = { message_id: string; reasoning?: string };
type Action = { action_id: string; secret?: string };
type Dag = { nodes: Array<{ node_id: string; task_id: string }> };
type Result = {
  verification: { status: string; evidence: Record<string, unknown> };
  error_code: string | null;
  output: Record<string, unknown>;
  artifact_refs: Array<{ artifact_id: string }>;
};
type Task = {
  expected_output: Record<string, unknown>;
  acceptance_criteria: string[];
  verification_steps: string[];
};
type Event = { sequence: number; type?: string; summary?: string; payload?: Record<string, unknown> };

const run: Run = {
  agent_run_id: "run-1",
  workspace_id: "default",
  created_at: "2026-08-17T00:00:00.000Z",
  session_id: "session-1",
  workflow_run_id: "dag-1",
  node_run_id: "node-1",
};

function dependencies(
  overrides: Partial<AgentRunQueryRouteDependencies<
    Run,
    Message,
    Action,
    Dag,
    Result,
    Task,
    Event
  >> = {},
): AgentRunQueryRouteDependencies<Run, Message, Action, Dag, Result, Task, Event> {
  return {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    listAgentRunsByStatus: (_workspaceId, status) => status === "failed" ? [] : [run],
    paginateAgentRuns: (records, before, limit) => ({
      items: records,
      before: before || null,
      limit,
      has_more: false,
      next_before: null,
    }),
    getAgentRun: (agentRunId) => agentRunId === run.agent_run_id ? run : null,
    listRecentSessionMessages: () => [{ message_id: "message-1", reasoning: "hidden" }],
    stripMessageReasoningContent: ({ reasoning: _reasoning, ...message }) => message,
    listRecentConversationActions: () => [{ action_id: "action-1", secret: "hidden" }],
    publicConversationAction: ({ secret: _secret, ...action }) => action,
    getAgentDag: () => ({ nodes: [{ node_id: "node-1", task_id: "task-1" }] }),
    listAgentResults: () => [{
      verification: { status: "verified", evidence: { check: true } },
      error_code: null,
      output: { answer: 42 },
      artifact_refs: [{ artifact_id: "artifact-1" }],
    }],
    getAgentTask: () => ({
      expected_output: { type: "object" },
      acceptance_criteria: ["verified"],
      verification_steps: ["check"],
    }),
    listAgentRunEvents: ({ limit }) =>
      Array.from({ length: Math.min(3, limit) }, (_, index) => ({ sequence: index + 1 })),
    ...overrides,
  };
}

async function startRouteServer(routeDependencies: ReturnType<typeof dependencies>) {
  const app = express();
  registerAgentRunQueryRoutes(app, routeDependencies);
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

test("AgentRun list keeps status and cursor pagination inputs", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const response = await fetch(
      `${server.baseUrl}/api/agent-runs?status=running&before=run-2&limit=25`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.items[0].agent_run_id, "run-1");
    assert.equal(body.before, "run-2");
    assert.equal(body.limit, 25);
  } finally {
    await server.close();
  }
});

test("AgentRun inspection is workspace scoped and returns bounded public evidence", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const missing = await fetch(`${server.baseUrl}/api/agent-runs/missing/inspection`);
    assert.equal(missing.status, 404);

    const response = await fetch(
      `${server.baseUrl}/api/agent-runs/run-1/inspection?message_limit=1&action_limit=1&event_limit=2`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.messages, [{ message_id: "message-1" }]);
    assert.deepEqual(body.actions, [{ action_id: "action-1" }]);
    assert.deepEqual(body.events, [{ sequence: 1 }, { sequence: 2 }]);
    assert.equal(body.events_has_more, true);
    assert.equal(body.acceptance_result.status, "verified");
    assert.deepEqual(body.output_contract, { type: "object" });
  } finally {
    await server.close();
  }
});

test("AgentRun inspection redacts raw reasoning text at the public boundary", async () => {
  const server = await startRouteServer(dependencies({
    listAgentRunEvents: () => [{
      sequence: 1,
      type: "agent.reasoning.delta",
      summary: "Agent reasoning updated.",
      payload: {
        text: "private chain of thought",
        reasoning_content: "private continuation",
        phase: "analysis",
      },
    }],
  }));
  try {
    const response = await fetch(`${server.baseUrl}/api/agent-runs/run-1/inspection`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.events, [{
      sequence: 1,
      type: "agent.reasoning.delta",
      summary: "Agent reasoning activity recorded.",
      payload: { phase: "analysis" },
    }]);
    assert.equal(JSON.stringify(body).includes("private chain of thought"), false);
    assert.equal(JSON.stringify(body).includes("private continuation"), false);
  } finally {
    await server.close();
  }
});

test("AgentRun events use a bounded non-negative sequence cursor", async () => {
  assert.equal(parseAgentEventCursor("-1"), 0);
  assert.equal(parseAgentEventCursor(["7"]), 7);

  const server = await startRouteServer(dependencies());
  try {
    const response = await fetch(
      `${server.baseUrl}/api/agent-runs/run-1/events?after_sequence=1&limit=2`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.items, [{ sequence: 1 }, { sequence: 2 }]);
    assert.equal(body.after_sequence, 1);
    assert.equal(body.next_after_sequence, 2);
    assert.equal(body.has_more, true);
  } finally {
    await server.close();
  }
});

test("AgentRun event pages redact raw reasoning text", async () => {
  const server = await startRouteServer(dependencies({
    listAgentRunEvents: () => [{
      sequence: 1,
      type: "agent.reasoning.delta",
      payload: { text: "private chain of thought" },
    }],
  }));
  try {
    const response = await fetch(`${server.baseUrl}/api/agent-runs/run-1/events`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.items, [{
      sequence: 1,
      type: "agent.reasoning.delta",
      summary: "Agent reasoning activity recorded.",
      payload: {},
    }]);
    assert.equal(JSON.stringify(body).includes("private chain of thought"), false);
  } finally {
    await server.close();
  }
});
