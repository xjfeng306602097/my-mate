import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AGENT_RUNS_DIR, AGENT_TASKS_DIR, SESSIONS_DIR } from "../src/config.js";
import { getAgentTask } from "../src/agent-orchestration-store.js";
import { getAgentRun } from "../src/agent-runtime-store.js";
import { DomainError } from "../src/domain-error.js";
import { listAuditEvents } from "../src/audit-store.js";
import { createSession, getSession, saveSession, saveSessionFromAsyncProjection } from "../src/session-store.js";
import { getTaskWorkspace, saveTaskWorkspace } from "../src/task-workspace-store.js";
import { createStubExecutionAdapter, getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

function writeJson(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value)}\n`, "utf8");
}

test("persistence readers reject unknown Session, AgentTask, and AgentRun statuses", () => {
  resetTestRoot();
  const session = createSession({ title: "Invalid persisted status" });
  writeJson(path.join(SESSIONS_DIR, `${session.session_id}.json`), { ...session, status: "mystery" });
  assert.throws(() => getSession(session.session_id), (error: unknown) => (error as { code?: string }).code === "invalid_lifecycle_status");

  writeJson(path.join(AGENT_TASKS_DIR, "default", "task-invalid.json"), { status: "mystery" });
  assert.throws(() => getAgentTask("default", "task-invalid"), (error: unknown) => (error as { code?: string }).code === "invalid_lifecycle_status");

  writeJson(path.join(AGENT_RUNS_DIR, "run-invalid.json"), { status: "mystery" });
  assert.throws(() => getAgentRun("run-invalid"), (error: unknown) => (error as { code?: string }).code === "invalid_lifecycle_status");
});

test("Session completion requires explicit recovery to reopen while invalid schema writes fail closed", () => {
  resetTestRoot();
  const session = createSession({ title: "Multi-turn Session" });
  session.status = "completed";
  saveSession(session);
  session.status = "running";
  assert.throws(
    () => saveSession(session),
    (error: unknown) => (error as { code?: string }).code === "invalid_lifecycle_transition",
  );
  session.status = "draft";
  assert.equal(saveSession(session, { recovery: true }).status, "draft");
  session.status = "running";
  assert.equal(saveSession(session).status, "running");

  assert.throws(
    () => saveSession({ ...session, title: 42 as unknown as string }),
    (error: unknown) => error instanceof DomainError && error.code === "schema_validation_failed" && error.httpStatus === 422,
  );
});

test("late async Session projections preserve the winning terminal state and leave an audit record", () => {
  resetTestRoot();
  const session = createSession({ title: "Late projection" });
  session.status = "completed";
  saveSession(session);

  const lateProjection = {
    ...session,
    status: "waiting_human" as const,
    updated_at: new Date(Date.now() + 1_000).toISOString(),
    metadata: { ...session.metadata, pending_decision: "stale callback" },
  };
  const returned = saveSessionFromAsyncProjection(lateProjection, "test_late_callback");

  assert.equal(returned.status, "completed");
  assert.equal(getSession(session.session_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.metadata.pending_decision, session.metadata.pending_decision);
  assert.equal(
    listAuditEvents({ workspaceId: "default", action: "session.async_projection_ignored" })
      .some((event) => event.resource_id === session.session_id && event.metadata.source === "test_late_callback"),
    true,
  );
});

test("late Session snapshots cannot overwrite the authoritative Task Workspace metadata", () => {
  resetTestRoot();
  const session = createSession({ title: "Workspace binding persistence" });
  const staleSnapshot = { ...session, metadata: { ...session.metadata, pending_decision: "stale" } };

  const first = saveTaskWorkspace({
    task_workspace_id: "taskws_first",
    workspace_id: session.workspace_id || "default",
    session_id: session.session_id,
    project_id: "project_first",
    binding_id: "binding_first",
    output_relative_path: "outputs/first",
    status: "active",
    created_at: session.created_at,
    updated_at: session.created_at,
    archived_at: null,
    metadata: {},
  });
  saveSession(staleSnapshot);
  assert.deepEqual(
    ((getSession(session.session_id)?.metadata) as Record<string, unknown>),
    { ...staleSnapshot.metadata, local_project_id: first.project_id, task_workspace_id: first.task_workspace_id, task_output_relative_path: first.output_relative_path },
  );

  const rebound = saveTaskWorkspace({
    ...first,
    task_workspace_id: "taskws_second",
    project_id: "project_second",
    binding_id: "binding_second",
    output_relative_path: "outputs/second",
    updated_at: new Date(Date.now() + 1_000).toISOString(),
  });
  saveSession(staleSnapshot);
  const persisted = getSession(session.session_id)!;
  assert.equal(getTaskWorkspace(session.session_id)?.project_id, rebound.project_id);
  assert.equal(persisted.metadata.local_project_id, rebound.project_id);
  assert.equal(persisted.metadata.task_workspace_id, rebound.task_workspace_id);
  assert.equal(persisted.metadata.task_output_relative_path, rebound.output_relative_path);
});

test("HTTP follow-up explicitly recovers a terminal Session before processing", async () => {
  resetTestRoot();
  const session = createSession({ title: "Terminal follow-up" });
  session.status = "completed";
  saveSession(session);

  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  try {
    const response = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/messages`, {
      content: "Continue with a short status update.",
    });
    assert.equal(response.status, 201);
    assert.ok(getSession(session.session_id));
  } finally {
    await server.close();
  }
});

test("Agent DAG HTTP errors expose the stable DomainError contract", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const response = await postJson(`${server.baseUrl}/api/agent-dags/missing/retry`, {});
    assert.equal(response.status, 404);
    assert.equal(response.body.code, "agent_dag_not_found");
    assert.equal(response.body.retryable, false);
    assert.equal(response.body.severity, "error");
    assert.equal(response.body.domain, "orchestration");
    assert.match(String(response.body.remediation), /Refresh/u);

    const detail = await getJson(`${server.baseUrl}/api/agent-dags/missing`);
    assert.equal(detail.status, 404);
  } finally {
    await server.close();
  }
});
