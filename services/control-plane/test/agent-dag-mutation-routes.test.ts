import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerAgentDagGateRoutes,
  type AgentDagGateRouteDependencies,
} from "../src/routes/agent-dag-gate-routes.js";
import {
  registerAgentDagStateEditRoutes,
  type AgentDagStateEditRouteDependencies,
} from "../src/routes/agent-dag-state-edit-routes.js";

type StateEdit = {
  edit_id: string;
  dag_id: string;
  before_digest: string;
  after_digest: string;
  changed_paths: string[];
  affected_nodes: string[];
  resume_strategy: "resume" | "fork" | "none";
  reason: string;
  status: string;
};
type Gate = {
  gate_id: string;
  dag_id: string;
  category?: string | null;
  auto_resume: boolean;
};
type Dag = { dag_id: string; session_id: string };
type Session = { metadata?: unknown };
type Binding = { status: string; access: string };

const edit: StateEdit = {
  edit_id: "edit-1",
  dag_id: "dag-1",
  before_digest: "before",
  after_digest: "after",
  changed_paths: ["request.priority"],
  affected_nodes: ["node-1"],
  resume_strategy: "resume",
  reason: "Prioritize release.",
  status: "pending",
};
const gate: Gate = {
  gate_id: "gate-1",
  dag_id: "dag-1",
  category: "workspace_authorization",
  auto_resume: true,
};
const dag: Dag = { dag_id: "dag-1", session_id: "session-owner" };

async function startRouteServer(
  stateDependencies: AgentDagStateEditRouteDependencies<StateEdit>,
  gateDependencies: AgentDagGateRouteDependencies<Gate, Dag, Session, Binding>,
) {
  const app = express();
  app.use(express.json());
  registerAgentDagStateEditRoutes(app, stateDependencies);
  registerAgentDagGateRoutes(app, gateDependencies);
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

async function postJson(baseUrl: string, path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

function stateDependencies(overrides: Partial<AgentDagStateEditRouteDependencies<StateEdit>> = {}) {
  const audits: Array<{ action?: string; principalId?: string }> = [];
  const runs: Array<{ workspaceId: string; dagId: string }> = [];
  const state: AgentDagStateEditRouteDependencies<StateEdit> = {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    requestActor: () => "route-user",
    createAgentDagStateEdit: () => edit,
    getAgentDagStateEdit: (_workspaceId, editId) => editId === edit.edit_id ? edit : null,
    applyAgentDagStateEdit: () => ({ ...edit, status: "applied" }),
    rejectAgentDagStateEdit: ({ reason }) => ({ ...edit, status: "rejected", reason: reason || edit.reason }),
    appendAuditEvent: (input) => { audits.push(input); return input; },
    runAgentDag: async (input) => { runs.push(input); },
    sendDomainError: (res, error, fallback) => res.status(fallback.httpStatus).json({
      code: fallback.code,
      message: error instanceof Error ? error.message : fallback.message,
    }),
    ...overrides,
  };
  return { state, audits, runs };
}

function gateDependencies(overrides: Partial<AgentDagGateRouteDependencies<Gate, Dag, Session, Binding>> = {}) {
  const resolved: Array<Record<string, unknown>> = [];
  const runs: string[] = [];
  const summaries: string[] = [];
  const dependencies: AgentDagGateRouteDependencies<Gate, Dag, Session, Binding> = {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    requestActor: () => "gate-user",
    getAgentDagGate: (_workspaceId, gateId) => gateId === gate.gate_id ? gate : null,
    getAgentDag: (_workspaceId, dagId) => dagId === dag.dag_id ? dag : null,
    getSession: () => ({ metadata: {} }),
    getActiveSessionWorkspaceBinding: () => ({ status: "inactive", access: "sandbox-read" }),
    resolveAgentDagGate: (input) => {
      resolved.push(input);
      return { ...gate, auto_resume: true };
    },
    runAgentDag: async ({ dagId }) => { runs.push(dagId); },
    synthesizeAgentDagOutcome: async (_workspaceId, dagId) => { summaries.push(dagId); },
    sendDomainError: (res, error, fallback) => res.status(fallback.httpStatus).json({
      code: fallback.code,
      message: error instanceof Error ? error.message : fallback.message,
    }),
    ...overrides,
  };
  return { dependencies, resolved, runs, summaries };
}

test("state edit routes preserve payload defaults, audit metadata, and auto-resume", async () => {
  const stateFixture = stateDependencies();
  const gateFixture = gateDependencies();
  const server = await startRouteServer(stateFixture.state, gateFixture.dependencies);
  try {
    const created = await postJson(server.baseUrl, "/api/agent-dags/dag-1/state-edits", {
      node_id: "node-1",
      changes: { "request.priority": "urgent" },
    });
    assert.equal(created.status, 201);
    assert.equal(stateFixture.audits[0]?.action, "agent_dag.state_edit.proposed");
    assert.equal(stateFixture.audits[0]?.principalId, "route-user");
    assert.equal((created.body.edit as StateEdit).edit_id, edit.edit_id);

    const applied = await postJson(server.baseUrl, "/api/agent-dags/dag-1/state-edits/edit-1/apply", {});
    assert.equal(applied.status, 200);
    assert.equal(applied.body.resume_started, true);
    assert.deepEqual(stateFixture.runs, [{ workspaceId: "default", dagId: "dag-1" }]);
    assert.equal(stateFixture.audits[1]?.action, "agent_dag.state_edit.applied");

    const rejected = await postJson(server.baseUrl, "/api/agent-dags/dag-1/state-edits/edit-1/reject", { reason: "No longer needed." });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.edit.status, "rejected");
    assert.equal(stateFixture.audits[2]?.action, "agent_dag.state_edit.rejected");

    const missing = await postJson(server.baseUrl, "/api/agent-dags/other/state-edits/edit-1/apply", {});
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test("workspace authorization Gate approval fails closed and auto-resumes only after sandbox-write binding", async () => {
  const stateFixture = stateDependencies();
  const gateFixture = gateDependencies();
  const server = await startRouteServer(stateFixture.state, gateFixture.dependencies);
  try {
    const unauthorized = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/gate-1/resolve", {
      approved: true,
      resume: true,
      response: { approved: true },
    });
    assert.equal(unauthorized.status, 409);
    assert.equal(unauthorized.body.code, "workspace_write_not_authorized");
    assert.equal(gateFixture.resolved.length, 0);

    gateFixture.dependencies.getActiveSessionWorkspaceBinding = () => ({ status: "active", access: "sandbox-write" });
    const authorized = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/gate-1/resolve", {
      approved: true,
      response: { approved: true },
    });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.body.auto_resume_started, true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(gateFixture.runs, ["dag-1"]);
    assert.deepEqual(gateFixture.summaries, ["dag-1"]);

    const missing = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/missing/resolve", { approved: false });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test("manual Human Gate resolution dispatches only an explicitly requested continuation", async () => {
  const manualGate = { ...gate, category: null, auto_resume: false };
  const fixture = gateDependencies({
    getAgentDagGate: () => manualGate,
    resolveAgentDagGate: () => manualGate,
  });
  const server = await startRouteServer(stateDependencies().state, fixture.dependencies);
  try {
    for (const resume of [undefined, false, "true"]) {
      const response = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/gate-1/resolve", { approved: true, resume });
      assert.equal(response.status, 200);
      assert.equal(response.body.auto_resume_started, false);
    }
    assert.deepEqual(fixture.runs, []);
    const continued = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/gate-1/resolve", { approved: true, resume: true });
    assert.equal(continued.status, 200);
    assert.equal(continued.body.auto_resume_started, true);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    assert.deepEqual(fixture.runs, ["dag-1"]);
    assert.deepEqual(fixture.summaries, ["dag-1"]);
    fixture.dependencies.resolveAgentDagGate = () => { throw new Error("Gate is no longer pending"); };
    const invalid = await postJson(server.baseUrl, "/api/agent-dags/dag-1/gates/gate-1/resolve", { approved: true, resume: true });
    assert.equal(invalid.status, 409);
    assert.deepEqual(fixture.runs, ["dag-1"]);
  } finally {
    await server.close();
  }
});
