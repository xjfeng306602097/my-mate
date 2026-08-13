import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagSupervisor } from "../src/agent-dag-supervisor.js";
import {
  createAgentDag,
  listAllAgentDags,
  recoverInterruptedAgentDags,
  saveAgentDag,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import type { AgentDagRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function dag(workspaceId: string, dagId: string, status: AgentDagRecord["status"]): AgentDagRecord {
  return { workspace_id: workspaceId, dag_id: dagId, status } as AgentDagRecord;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function configureSupervisorBinding() {
  const connection = upsertProviderConnection({
    connection_id: "dag-supervisor-provider",
    name: "DAG Supervisor Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["dag-supervisor-model"],
    default_model: "dag-supervisor-model",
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
    model: "dag-supervisor-model",
  });
  upsertAgentDefinition({
    agentId: "dag-supervisor-agent",
    name: "DAG Supervisor Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "dag-supervisor-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "dag-supervisor-agent" });
}

test("supervisor starts ready DAGs in multiple workspaces concurrently without blocking the tick", async () => {
  const first = deferred();
  const second = deferred();
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [dag("workspace-a", "dag-a", "ready"), dag("workspace-b", "dag-b", "running")],
    recoverInterrupted: () => [],
    run: ({ dagId }) => {
      started.push(dagId);
      return dagId === "dag-a" ? first.promise : second.promise;
    },
  });

  const summary = supervisor.superviseOnce();
  await Promise.resolve();
  assert.deepEqual(summary.started, ["dag-a", "dag-b"]);
  assert.deepEqual(started, ["dag-a", "dag-b"]);
  assert.equal(supervisor.activeExecutions(), 2);

  const duplicate = supervisor.superviseOnce();
  assert.deepEqual(duplicate.already_in_flight, ["dag-a", "dag-b"]);
  first.resolve();
  second.resolve();
  await supervisor.waitForIdle();
});

test("supervisor retries a rejected dispatch on a later tick", async () => {
  let attempts = 0;
  const errors: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [dag("workspace-a", "dag-retry", "ready")],
    recoverInterrupted: () => [],
    run: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("runner crashed");
    },
    onError: (error) => errors.push((error as Error).message),
  });

  supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.deepEqual(errors, ["runner crashed"]);
  assert.equal(supervisor.activeExecutions(), 0);

  supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.equal(attempts, 2);
});

test("supervisor never dispatches Human Gates or terminal DAGs", () => {
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    listDags: () => [
      dag("workspace-a", "dag-human", "waiting_human"),
      dag("workspace-a", "dag-complete", "completed"),
      dag("workspace-a", "dag-failed", "failed"),
      dag("workspace-a", "dag-cancelled", "cancelled"),
    ],
    recoverInterrupted: () => [],
    run: async ({ dagId }) => { started.push(dagId); },
  });

  const summary = supervisor.superviseOnce();
  assert.deepEqual(started, []);
  assert.deepEqual(summary.waiting_human, ["dag-human"]);
  assert.equal(summary.eligible, 0);
});

test("supervisor dispatches a stale running DAG after recovery makes it ready", async () => {
  const record = dag("workspace-a", "dag-recovered", "running");
  const started: string[] = [];
  const supervisor = new AgentDagSupervisor({
    recoverInterrupted: () => {
      record.status = "ready";
      return [record];
    },
    listDags: () => [record],
    run: async ({ dagId }) => { started.push(dagId); },
  });

  const summary = supervisor.superviseOnce();
  await supervisor.waitForIdle();
  assert.deepEqual(summary.recovered, ["dag-recovered"]);
  assert.deepEqual(started, ["dag-recovered"]);
});

test("all-workspace discovery and restart recovery traverse workspace subdirectories", () => {
  resetTestRoot();
  const binding = configureSupervisorBinding();
  const first = createAgentDag({
    workspaceId: "workspace-a",
    sessionId: "session-a",
    idempotencyKey: "workspace-a-dag",
    title: "Workspace A",
    objective: "Run in workspace A",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  first.status = "ready";
  saveAgentDag(first);
  first.status = "running";
  saveAgentDag(first);
  const second = createAgentDag({
    workspaceId: "workspace-b",
    sessionId: "session-b",
    idempotencyKey: "workspace-b-dag",
    title: "Workspace B",
    objective: "Run in workspace B",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  second.status = "ready";
  saveAgentDag(second);

  assert.deepEqual(new Set(listAllAgentDags().map((item) => item.workspace_id)), new Set(["workspace-a", "workspace-b"]));
  const recovered = recoverInterruptedAgentDags();
  assert.deepEqual(recovered.map((item) => item.dag_id), [first.dag_id]);
  assert.equal(recovered[0]?.status, "ready");
});
