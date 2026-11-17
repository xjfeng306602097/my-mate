import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

test("desktop compact mission lists retain current DAG acceptance pending over stale failed snapshots", async () => {
  resetTestRoot();
  const previousDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME;
  process.env.MY_MATE_DESKTOP_RUNTIME = "1";
  const connection = upsertProviderConnection({
    connection_id: "desktop-acceptance-provider", name: "Desktop acceptance provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["desktop-acceptance-model"], default_model: "desktop-acceptance-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "desktop-acceptance-model" });
  upsertAgentDefinition({
    agentId: "desktop-acceptance-agent", name: "Desktop acceptance agent", createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "desktop-acceptance-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const binding = createAgentBindingSnapshot({ agentId: "desktop-acceptance-agent" });
  const session = createSession({ title: "Desktop acceptance", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "desktop-acceptance", title: "Desktop acceptance", objective: "Verify the completed DAG.", orchestratorBinding: binding, createdBy: "test" });
  dag.status = "ready";
  saveAgentDag(dag);
  dag.status = "running";
  saveAgentDag(dag);
  dag.status = "completed";
  saveAgentDag(dag);
  const persisted = getSession(session.session_id)!;
  persisted.status = "completed";
  persisted.metadata = {
    ...persisted.metadata,
    latest_agent_dag_id: dag.dag_id,
    latest_aggregated_agent_dag_id: dag.dag_id,
    latest_agent_dag_aggregation_dag_status: "completed",
    latest_agent_dag_acceptance_status: "blocked",
  };
  persisted.mission_snapshot = { missionStatusLabel: "failed", missionStatusTone: "danger" } as never;
  persisted.mission_spec_contract = { status: "completed", executionContract: { status: "satisfied" } } as never;
  saveSession(persisted);
  const server = await startTestServer();
  try {
    const missions = await getJson(`${server.baseUrl}/api/missions`);
    const mission = missions.body.items.find((item: { session_id: string }) => item.session_id === session.session_id);
    assert.equal(mission.status, "waiting_human");
    assert.equal(mission.agent_dag_acceptance_pending, true);
    assert.equal(mission.mission_projection.spec.status, "waiting_human");
    assert.equal(mission.mission_projection.spec.executionContract.status, "awaiting_acceptance");

    const taskTree = await getJson(`${server.baseUrl}/api/sessions?visibility=all&projection=task_tree`);
    const task = taskTree.body.items.find((item: { session_id: string }) => item.session_id === session.session_id);
    assert.equal(task.status, "waiting_human");
    assert.equal(task.agent_dag_acceptance_pending, true);
    assert.equal(task.mission_spec_contract.status, "waiting_human");
    assert.equal(task.mission_spec_contract.executionContract.status, "awaiting_acceptance");

    const failedSession = createSession({ title: "Newer failure", provider_connection_id: binding.provider_connection_id, model: binding.model });
    const failedDag = createAgentDag({ workspaceId: "default", sessionId: failedSession.session_id, idempotencyKey: "desktop-newer-failure", title: "Newer failure", objective: "Fail after the completed DAG.", orchestratorBinding: binding, createdBy: "test" });
    failedDag.status = "ready";
    saveAgentDag(failedDag);
    failedDag.status = "running";
    saveAgentDag(failedDag);
    failedDag.status = "completed";
    saveAgentDag(failedDag);
    const failedPersisted = getSession(failedSession.session_id)!;
    failedPersisted.status = "running";
    saveSession(failedPersisted);
    failedPersisted.status = "failed";
    failedPersisted.metadata = {
      ...failedPersisted.metadata,
      latest_agent_dag_id: failedDag.dag_id,
      latest_aggregated_agent_dag_id: failedDag.dag_id,
      latest_agent_dag_aggregation_dag_status: "completed",
      latest_agent_dag_acceptance_status: "blocked",
    };
    saveSession(failedPersisted);
    const afterFailure = await getJson(`${server.baseUrl}/api/sessions?visibility=all&projection=task_tree`);
    const failedTask = afterFailure.body.items.find((item: { session_id: string }) => item.session_id === failedSession.session_id);
    assert.equal(failedTask.status, "failed");
    assert.equal(failedTask.agent_dag_acceptance_pending, false);

    const pausedSession = createSession({ title: "Paused workflow", provider_connection_id: binding.provider_connection_id, model: binding.model });
    const pausedDag = createAgentDag({ workspaceId: "default", sessionId: pausedSession.session_id, idempotencyKey: "paused-projection", title: "Paused workflow", objective: "Keep saved work", orchestratorBinding: binding, createdBy: "test" });
    for (const status of ["ready", "running", "paused"] as const) { pausedDag.status = status; saveAgentDag(pausedDag); }
    const pausedParent = getSession(pausedSession.session_id)!;
    pausedParent.status = "running";
    pausedParent.metadata = { ...pausedParent.metadata, latest_agent_dag_id: pausedDag.dag_id };
    saveSession(pausedParent);
    for (const projection of ["compact", "task_tree"]) {
      const list = await getJson(`${server.baseUrl}/api/sessions?projection=${projection}`);
      const item = list.body.items.find((entry: { session_id: string }) => entry.session_id === pausedSession.session_id);
      assert.equal(item.status, "waiting_human", `${projection} must not show a paused DAG as running`);
      assert.equal(item.metadata.latest_agent_dag_status, "paused");
    }
    pausedDag.status = "running"; saveAgentDag(pausedDag);
    const resumedList = await getJson(`${server.baseUrl}/api/sessions?projection=task_tree`);
    assert.equal(resumedList.body.items.find((entry: { session_id: string }) => entry.session_id === pausedSession.session_id).metadata.latest_agent_dag_status, "running");
  } finally {
    await server.close();
    if (previousDesktopRuntime === undefined) delete process.env.MY_MATE_DESKTOP_RUNTIME;
    else process.env.MY_MATE_DESKTOP_RUNTIME = previousDesktopRuntime;
  }
});
