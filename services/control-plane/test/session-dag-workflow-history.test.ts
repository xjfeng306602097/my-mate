import assert from "node:assert/strict";
import test from "node:test";

import { addAgentDagTask, createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

function configureBinding() {
  const connection = upsertProviderConnection({
    connection_id: "workflow-history-provider",
    name: "Workflow History Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["workflow-history-model"],
    default_model: "workflow-history-model",
    api_key: "test-secret",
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
    model: "workflow-history-model",
  });
  upsertAgentDefinition({
    agentId: "workflow-history-agent",
    name: "Workflow History Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "workflow-history-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return { connection, binding: createAgentBindingSnapshot({ agentId: "workflow-history-agent" }) };
}

test("Session summary preserves every same-name root DAG and prioritizes the active workflow", async () => {
  resetTestRoot();
  const { connection, binding } = configureBinding();
  const session = createSession({
    title: "Repeated release",
    provider_connection_id: connection.connection_id,
    model: "workflow-history-model",
    agent_id: "workflow-history-agent",
  });
  const createRun = (key: string) => createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: key,
    title: "Release workflow",
    objective: "Ship the release safely.",
    orchestratorBinding: binding,
    createdBy: "test",
  });

  const completed = createRun("release-round-1");
  addAgentDagTask({
    dag: completed,
    name: "Completed release task",
    objective: "Record the historical release result.",
    binding,
    idempotencyKey: "release-round-1-task",
  });
  completed.status = "ready";
  saveAgentDag(completed);
  completed.status = "running";
  saveAgentDag(completed);
  completed.status = "completed";
  completed.updated_at = "2026-08-16T08:00:00.000Z";
  saveAgentDag(completed);

  const waiting = createRun("release-round-2");
  addAgentDagTask({
    dag: waiting,
    name: "Current release task",
    objective: "Continue the active release.",
    binding,
    idempotencyKey: "release-round-2-task",
  });
  waiting.status = "ready";
  saveAgentDag(waiting);
  waiting.status = "running";
  saveAgentDag(waiting);
  waiting.status = "waiting_human";
  waiting.updated_at = "2026-08-16T09:00:00.000Z";
  saveAgentDag(waiting);
  const child = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "release-round-2-child",
    title: "Specialist child",
    objective: "Complete a specialist part of the release.",
    orchestratorBinding: binding,
    parentDagId: waiting.dag_id,
    delegationDepth: 1,
    createdBy: "test",
  });
  session.metadata = {
    ...session.metadata,
    latest_agent_dag_id: waiting.dag_id,
    active_agent_dag_ids: [waiting.dag_id],
  };
  saveSession(session);

  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}?include=summary`);
    assert.equal(response.status, 200);
    const body = response.body as Record<string, any>;
    const roots = body.agent_dags.filter((dag: Record<string, unknown>) => !dag.parent_dag_id);
    assert.deepEqual(roots.map((dag: Record<string, unknown>) => dag.dag_id), [waiting.dag_id, completed.dag_id]);
    assert.equal(roots.filter((dag: Record<string, unknown>) => dag.title === "Release workflow").length, 2);
    assert.equal(body.agent_dag.dag_id, waiting.dag_id);
    assert.deepEqual(body.agent_dag.state, {});
    assert.deepEqual(
      new Set(body.agent_delegations.map((delegation: Record<string, unknown>) => delegation.dag_id)),
      new Set([waiting.dag_id]),
    );
    assert.equal(
      body.agent_delegations.some((delegation: Record<string, unknown>) => delegation.dag_id === completed.dag_id),
      false,
    );
    assert.deepEqual(
      body.workflow_runs.map((run: Record<string, unknown>) => run.workflow_run_id),
      [waiting.dag_id, completed.dag_id],
    );
    assert.equal(body.workflow_runs[0].status, "waiting_human");
    assert.equal(body.workflow_runs[1].status, "completed");
    assert.equal(body.workflow_runs_summary.has_more, false);

    const batchedListResponse = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/workflow-runs?limit=20`);
    assert.equal(batchedListResponse.status, 200);
    const storageMetrics = batchedListResponse.headers.get("x-my-mate-storage-query") || "";
    assert.match(storageMetrics, /paged_lists=1(?:;|$)/u);

    const listResponse = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/workflow-runs?limit=1`);
    assert.equal(listResponse.status, 200);
    const listBody = listResponse.body as Record<string, any>;
    assert.deepEqual(listBody.items.map((run: Record<string, unknown>) => run.workflow_run_id), [waiting.dag_id]);
    assert.equal(listBody.has_more, true);
    assert.ok(listBody.next_before);
    const secondPage = await getJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/workflow-runs?limit=1&before=${encodeURIComponent(listBody.next_before)}`,
    );
    assert.equal(secondPage.status, 200);
    assert.deepEqual((secondPage.body as Record<string, any>).items.map((run: Record<string, unknown>) => run.workflow_run_id), [completed.dag_id]);

    const workflowResponse = await getJson(`${server.baseUrl}/api/agent-dags/${waiting.dag_id}`);
    assert.equal(workflowResponse.status, 200);
    const workflowBody = workflowResponse.body as Record<string, any>;
    assert.deepEqual(workflowBody.workflow.dags.map((dag: Record<string, unknown>) => dag.dag_id), [waiting.dag_id, child.dag_id]);

    const detailResponse = await getJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/workflow-runs/${waiting.dag_id}`,
    );
    assert.equal(detailResponse.status, 200);
    const detailBody = detailResponse.body as Record<string, any>;
    assert.equal(detailBody.workflow_run.workflow_run_id, waiting.dag_id);
    assert.deepEqual(detailBody.detail.dags.map((dag: Record<string, unknown>) => dag.dag_id), [waiting.dag_id, child.dag_id]);
    assert.equal(detailBody.workflow_run.node_summaries.length, 1);
    assert.equal(detailBody.workflow_run.endpoints.attempts.endsWith("/attempts"), true);

    const eventsResponse = await getJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/workflow-runs/${waiting.dag_id}/events?limit=100`,
    );
    assert.equal(eventsResponse.status, 200);
    const eventItems = (eventsResponse.body as Record<string, any>).items;
    assert.ok(eventItems.length >= 2);
    assert.deepEqual(eventItems.map((event: Record<string, unknown>) => event.sequence), eventItems.map((_event: unknown, index: number) => index + 1));
    assert.equal(eventItems.some((event: Record<string, unknown>) => event.lifecycle_key === `workflow:${waiting.dag_id}`), true);
  } finally {
    await server.close();
  }
});
