import assert from "node:assert/strict";
import test from "node:test";
import { appendAgentDagEvent } from "../src/agent-dag-event-store.js";
import { acquireAgentDagLease, releaseAgentDagLease } from "../src/agent-dag-lease-store.js";
import { createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function fenceFor(lease: { lease_id: string; fencing_token: number }) {
  return { lease_id: lease.lease_id, fencing_token: lease.fencing_token };
}

function setupBinding() {
  const connection = upsertProviderConnection({
    connection_id: "lease-fence-provider",
    name: "Lease Fence Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["lease-fence-model"],
    default_model: "lease-fence-model",
    api_key: "lease-fence-secret",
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
    model: "lease-fence-model",
  });
  upsertAgentDefinition({
    agentId: "lease-fence-orchestrator",
    name: "Lease Fence Orchestrator",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "lease-fence-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: "lease-fence-orchestrator" });
}

test("a newer DAG lease fences stale state and event writes", async () => {
  resetTestRoot();
  const binding = setupBinding();
  const session = createSession({ title: "Lease fencing", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "lease-fencing",
    title: "Lease fencing",
    objective: "Reject a late runner write",
    orchestratorBinding: binding,
    createdBy: "test",
  });
  const first = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "first", ttlMs: 100 });
  assert.ok(first);
  saveAgentDag({ ...dag, state: { owner: "first" } }, { fence: fenceFor(first) });
  appendAgentDagEvent({
    workspaceId: "default",
    dagId: dag.dag_id,
    nodeId: dag.dag_id,
    stateRevision: 0,
    type: "node.started",
    payload: { owner: "first" },
    idempotencyKey: "fence:first",
    fence: fenceFor(first),
  });

  await new Promise((resolve) => setTimeout(resolve, 125));
  const second = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "second", ttlMs: 1_000 });
  assert.ok(second);
  assert.ok(second.fencing_token > first.fencing_token);
  saveAgentDag({ ...dag, state: { owner: "second" } }, { fence: fenceFor(second) });
  assert.throws(
    () => saveAgentDag({ ...dag, state: { owner: "stale-first" } }, { fence: fenceFor(first) }),
    /fenced/u,
  );
  assert.throws(
    () => appendAgentDagEvent({
      workspaceId: "default",
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: 0,
      type: "node.failed",
      payload: { owner: "stale-first" },
      idempotencyKey: "fence:stale-first",
      fence: fenceFor(first),
    }),
    /fenced/u,
  );
  assert.equal(releaseAgentDagLease(second), true);
});
