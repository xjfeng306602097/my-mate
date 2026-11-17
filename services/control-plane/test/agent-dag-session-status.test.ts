import assert from "node:assert/strict";
import test from "node:test";
import { addAgentDagTask, createAgentDag, getAgentDag, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, saveAgentRun } from "../src/agent-runtime-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createConversationWebTurnState, restoreConversationWebTurnState } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { projectSessionAgentDagStatus, sessionHasUnfinishedAgentDag } from "../src/agent-dag-session-status.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

function configureProvider() {
  const connection = upsertProviderConnection({
    connection_id: "session-status-provider",
    name: "Session Status Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["orchestration-model"],
    default_model: "orchestration-model",
    api_key: "session-status-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "orchestration-model",
  });
  return connection;
}

function makeDag(session: ReturnType<typeof createSession>, binding: ReturnType<typeof createAgentBindingSnapshot>, key: string, status: string) {
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: key,
    title: `Delegated ${key}`,
    objective: "Research the topic",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  dag.status = "ready";
  saveAgentDag(dag);
  if (status === "completed" || status === "waiting_human") {
    dag.status = "running";
    saveAgentDag(dag);
  }
  dag.status = status as (typeof dag)["status"];
  saveAgentDag(dag);
  return dag;
}

test("a current delegated task projects live status over a stale provider Session without mutating it", async () => {
  resetTestRoot();
  configureProvider();
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const parent = createSession({ title: "Parent", provider_connection_id: "session-status-provider", model: "orchestration-model" });
  const dag = makeDag(parent, binding, "child-live", "ready");
  const { task } = addAgentDagTask({ dag, name: "Research", objective: "Read public sources", binding, idempotencyKey: "child-live" });
  const child = createSession({ title: "Child", provider_connection_id: "session-status-provider", model: "orchestration-model" });
  const run = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: binding, sessionId: child.session_id });
  task.status = "running";
  task.assigned_agent_run_id = run.agent_run_id;
  saveAgentTask(task);
  child.metadata = { ...child.metadata, subagent: true, agent_task_id: task.task_id, parent_agent_run_id: run.agent_run_id };
  for (const status of ["draft", "completed", "waiting_human"] as const) {
    child.status = status;
    assert.equal(projectSessionAgentDagStatus(child).status, "running");
    assert.equal(child.status, status);
  }
  child.status = "draft";
  saveSession(child);
  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions?visibility=all&projection=task_tree`);
    assert.equal(response.body.items.find((item: { session_id: string }) => item.session_id === child.session_id)?.status, "running");
  } finally { await server.close(); }
  task.status = "blocked";
  saveAgentTask(task);
  assert.equal(projectSessionAgentDagStatus(child).status, "waiting_human");
  child.metadata.parent_agent_run_id = "unrelated-run";
  child.status = "draft";
  assert.equal(projectSessionAgentDagStatus(child), child);
});

test("sessionHasUnfinishedAgentDag blocks only a non-completed delegated Agent DAG", () => {
  resetTestRoot();
  configureProvider();
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Direct delegation", provider_connection_id: "session-status-provider", model: "orchestration-model" });

  // No DAG reference at all: the session is a plain direct task.
  assert.equal(sessionHasUnfinishedAgentDag(session), false);

  // A completed delegated DAG must not block auto-completion.
  const completedDag = makeDag(session, binding, "completed-delegation", "completed");
  session.metadata = { ...session.metadata, latest_delegated_agent_dag_id: completedDag.dag_id };
  saveSession(session);
  assert.equal(sessionHasUnfinishedAgentDag(session), false);

  // A delegated DAG in any unfinished status must block the direct-completion
  // path from stamping the session "completed".
  for (const unfinishedStatus of ["failed", "cancelled", "waiting_human", "running", "ready", "paused"]) {
    const dag = makeDag(session, binding, `unfinished-${unfinishedStatus}`, unfinishedStatus);
    session.metadata = { ...session.metadata, latest_delegated_agent_dag_id: dag.dag_id };
    saveSession(session);
    assert.equal(sessionHasUnfinishedAgentDag(session), true, `status ${unfinishedStatus} should block completion`);
  }

  // The canonical latest_agent_dag_id pointer is respected too.
  const failedDag = makeDag(session, binding, "canonical-failed", "failed");
  session.metadata = {
    ...session.metadata,
    latest_delegated_agent_dag_id: undefined,
    latest_agent_dag_id: failedDag.dag_id,
  };
  saveSession(session);
  assert.equal(sessionHasUnfinishedAgentDag(session), true);

  // A failed DAG referenced only through active_agent_dag_ids is also caught.
  session.metadata = {
    ...session.metadata,
    latest_agent_dag_id: undefined,
    active_agent_dag_ids: [failedDag.dag_id],
  };
  saveSession(session);
  assert.equal(sessionHasUnfinishedAgentDag(session), true);

  // A dangling reference to a DAG that no longer exists degrades gracefully.
  session.metadata = { ...session.metadata, active_agent_dag_ids: ["agent_dag_missing"], latest_agent_dag_id: "agent_dag_missing" };
  saveSession(session);
  assert.equal(sessionHasUnfinishedAgentDag(session), false);
});

test("an explicit new retry rechecks a source whose browser was disconnected, preserving real source failures", () => {
  resetTestRoot();
  configureProvider();
  const session = createSession({ title: "Retry research" });
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const dag = makeDag(session, binding, "browser-retry", "ready");
  const { task } = addAgentDagTask({ dag, name: "Research", objective: "Read sources", binding, idempotencyKey: "browser-retry" });
  session.metadata = { ...session.metadata, subagent: true, agent_task_id: task.task_id };
  for (const [url, result] of [
    ["https://public.example/job/1", { code: "web_fetch_empty_content", browser_fallback: { status: "failed", code: "desktop_client_required" } }],
    ["https://public.example/job/2", { code: "web_fetch_empty_content", browser_fallback: { status: "failed", code: "web_fetch_empty_content" } }],
  ] as const) {
    const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: url, toolName: "web_fetch", riskLevel: "T1", arguments: { url } });
    completeConversationAction({ action, errorCode: result.code, result: { ok: false, ...result } });
  }
  const run = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: binding, sessionId: session.session_id, executionOrigin: "retry" });
  run.started_at = new Date(Date.now() + 1).toISOString();
  saveAgentRun(run);
  dag.nodes[0]!.metadata.retried_at = run.started_at;
  saveAgentDag(dag);
  session.metadata.parent_agent_run_id = run.agent_run_id;
  const restored = createConversationWebTurnState();
  restoreConversationWebTurnState(session, [], restored);
  assert.equal(restored.unavailable_pages.has("https://public.example/job/1"), false);
  assert.equal(restored.unavailable_pages.has("https://public.example/job/2"), true);
  run.execution_origin = "initial";
  saveAgentRun(run);
  const sameAttempt = createConversationWebTurnState();
  restoreConversationWebTurnState(session, [], sameAttempt);
  assert.equal(sameAttempt.unavailable_pages.has("https://public.example/job/1"), true);
  run.execution_origin = "retry";
  saveAgentRun(run);
  delete dag.nodes[0]!.metadata.retried_at;
  saveAgentDag(dag);
  const automaticSlice = createConversationWebTurnState();
  restoreConversationWebTurnState(session, [], automaticSlice);
  assert.equal(automaticSlice.unavailable_pages.has("https://public.example/job/1"), true);
});

test("sessionHasUnfinishedAgentDag detects any unfinished DAG among multiple active delegations", () => {
  resetTestRoot();
  configureProvider();
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Parallel delegation", provider_connection_id: "session-status-provider", model: "orchestration-model" });
  const first = makeDag(session, binding, "parallel-first", "completed");
  const second = makeDag(session, binding, "parallel-second", "failed");

  session.metadata = { ...session.metadata, active_agent_dag_ids: [first.dag_id, second.dag_id] };
  saveSession(session);
  assert.equal(getAgentDag("default", first.dag_id)?.status, "completed");
  assert.equal(getAgentDag("default", second.dag_id)?.status, "failed");
  assert.equal(sessionHasUnfinishedAgentDag(session), true);
});

test("completed nodes cannot settle the current Task before its Main delivery is published", () => {
  resetTestRoot();
  configureProvider();
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Await Main delivery", provider_connection_id: "session-status-provider", model: "orchestration-model" });
  const dag = makeDag(session, binding, "await-main", "completed");
  session.metadata = { ...session.metadata, latest_agent_dag_id: dag.dag_id };
  assert.equal(sessionHasUnfinishedAgentDag(session), true);
  session.metadata = { ...session.metadata, latest_aggregated_agent_dag_id: dag.dag_id,
    latest_agent_dag_aggregation_status: "completed", latest_agent_dag_aggregation_state_revision: dag.state_revision };
  assert.equal(sessionHasUnfinishedAgentDag(session), false);
  session.metadata.latest_agent_dag_aggregation_state_revision = dag.state_revision - 1;
  assert.equal(sessionHasUnfinishedAgentDag(session), true);
});
