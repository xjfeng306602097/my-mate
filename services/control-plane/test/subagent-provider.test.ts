import assert from "node:assert/strict";
import test from "node:test";
import {
  getAgentDag,
  getAgentTask,
  listAgentDags,
  listAgentMessages,
  pauseAgentDag,
  resumeAgentDag,
  cancelAgentDag,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { AgentDagSubagentProvider } from "../src/subagent-provider.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { resetTestRoot } from "./helpers.js";

function configureAgents() {
  const connection = upsertProviderConnection({
    connection_id: "provider",
    name: "Test Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["test-model"],
    default_model: "test-model",
    api_key: "secret-that-must-not-leak",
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
    model: "test-model",
  });
  upsertAgentDefinition({
    agentId: "main-agent",
    name: "Main Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "worker-agent",
    name: "Worker Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
}

function makeProvider() {
  const runs: string[] = [];
  const runner = {
    run: async (input: { workspaceId: string; dagId: string }) => {
      runs.push(input.dagId);
      return { ok: true, dag_id: input.dagId };
    },
    pause: (input: { workspaceId: string; dagId: string; reason: string }) => pauseAgentDag(input.workspaceId, input.dagId, input.reason),
    resume: (input: { workspaceId: string; dagId: string; reason: string }) => resumeAgentDag(input.workspaceId, input.dagId, input.reason),
    cancel: (input: { workspaceId: string; dagId: string; reason: string }) => cancelAgentDag(input.workspaceId, input.dagId, input.reason),
  };
  return { provider: new AgentDagSubagentProvider(runner), runs };
}

test("Native Subagent Provider spawns durable DAG/task handles and lists the same facts", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();

  const handle = await provider.spawn({
    workspaceId: "default",
    sessionId: "owner-session",
    idempotencyKey: "spawn-one",
    title: "Research",
    objective: "Collect evidence",
    orchestratorBinding: main,
    task: { name: "Research", objective: "Collect evidence", binding: worker },
    createdBy: "test",
  });

  assert.equal(handle.provider_id, "native-agent-dag");
  assert.equal(handle.status, "queued");
  assert.equal(getAgentDag("default", handle.dag_id)?.nodes[0]?.task_id, handle.task_id);
  assert.equal(getAgentTask("default", handle.task_id)?.node_id, handle.node_id);
  assert.equal((await provider.list({ workspaceId: "default", dagId: handle.dag_id })).length, 1);
});

test("batch spawn creates one DAG with sibling task handles and an all-join synthesis handle", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();
  const input = {
    workspaceId: "default",
    sessionId: "owner",
    idempotencyKey: "batch-one",
    title: "Parallel research",
    objective: "Collect and synthesize independent notes.",
    orchestratorBinding: main,
    batch: {
      tasks: [
        { name: "Domestic", objective: "Research domestic products.", binding: worker },
        { name: "International", objective: "Research international products.", binding: worker },
      ],
      synthesis: { name: "Synthesis", objective: "Compare every upstream result.", binding: worker },
    },
    createdBy: "test",
  };

  const first = await provider.spawn(input);
  const repeated = await provider.spawn(input);
  const dag = getAgentDag("default", first.dag_id)!;
  const synthesis = dag.nodes.find((node) => node.task_id === first.synthesis_handle?.task_id)!;

  assert.equal(first.task_handles.length, 2);
  assert.equal(first.synthesis_handle?.dag_id, first.dag_id);
  assert.equal(first.task_id, first.synthesis_handle?.task_id);
  assert.deepEqual(repeated.task_handles.map((handle) => handle.task_id), first.task_handles.map((handle) => handle.task_id));
  assert.equal(getAgentDag("default", repeated.dag_id)?.dag_id, first.dag_id);
  assert.equal(listAgentDags("default").length, 1);
  assert.equal(dag.nodes.length, 3);
  assert.equal(dag.nodes.filter((node) => node.depends_on.length === 0).length, 2);
  assert.equal(synthesis.join_policy, "all");
  assert.deepEqual(new Set(synthesis.depends_on), new Set(first.task_handles.map((handle) => handle.node_id)));
  assert.deepEqual(getAgentTask("default", first.synthesis_handle!.task_id)?.context.upstream_task_ids, first.task_handles.map((handle) => handle.task_id));
  assert.equal((await provider.list({ workspaceId: "default", dagId: first.dag_id })).length, 3);
});

test("batch spawn rejects an unbounded task count", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();

  await assert.rejects(
    provider.spawn({
      workspaceId: "default",
      sessionId: "owner",
      idempotencyKey: "batch-invalid",
      title: "Too many",
      objective: "Invalid batch",
      orchestratorBinding: main,
      batch: {
        tasks: Array.from({ length: 6 }, (_, index) => ({ name: `Task ${index}`, objective: "Work", binding: worker })),
        synthesis: { name: "Synthesis", objective: "Combine work", binding: worker },
      },
      createdBy: "test",
    }),
    (error: unknown) => (error as { code?: string }).code === "subagent_batch_size_invalid",
  );
});

test("follow-up steers and resumes the existing DAG without creating another DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider, runs } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: "owner", idempotencyKey: "followup", title: "Work", objective: "Work", orchestratorBinding: main, task: { name: "Work", objective: "Work", binding: worker }, createdBy: "test" });
  const followed = await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_id, instruction: "Prioritize the primary source.", idempotencyKey: "followup-1" });
  const repeated = await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_id, instruction: "Prioritize the primary source.", idempotencyKey: "followup-1" });

  assert.equal(followed.dag_id, handle.dag_id);
  assert.equal(repeated.dag_id, handle.dag_id);
  assert.equal((await provider.list({ workspaceId: "default", sessionId: "owner" })).length, 1);
  assert.equal(getAgentTask("default", handle.task_id)?.context.latest_followup && typeof getAgentTask("default", handle.task_id)?.context.latest_followup === "object", true);
  assert.equal(listAgentMessages("default", handle.dag_id).some((message) => message.message_type === "task.steer"), true);
  assert.deepEqual(runs, [handle.dag_id]);
  assert.equal(listAgentMessages("default", handle.dag_id).filter((message) => message.message_type === "task.steer").length, 1);
});

test("pause interrupt is idempotent and capabilities expose no provider secrets", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: "owner", idempotencyKey: "interrupt", title: "Work", objective: "Work", orchestratorBinding: main, task: { name: "Work", objective: "Work", binding: worker }, createdBy: "test" });

  const first = await provider.interrupt({ workspaceId: "default", dagId: handle.dag_id, mode: "pause", reason: "Need input." });
  const second = await provider.interrupt({ workspaceId: "default", dagId: handle.dag_id, mode: "pause", reason: "Need input." });
  assert.equal(first.dag_id, second.dag_id);
  assert.equal(getAgentDag("default", handle.dag_id)?.status, "paused");
  const capabilities = await provider.capabilities({ workspaceId: "default", binding: main });
  const serialized = JSON.stringify(capabilities);
  assert.equal(capabilities.can_create_top_level_workflow, false);
  assert.equal(serialized.includes("secret-that-must-not-leak"), false);
  assert.equal(serialized.includes("api_key"), false);
  assert.equal(serialized.includes("base_url"), false);
});

test("Subagent capabilities use explicit DAG/session policy and enforce denied tools", async () => {
  resetTestRoot();
  configureAgents();
  getCapabilityRegistry().registerCapability({
    capability_id: "subagent-policy-allowed",
    plugin_id: "subagent-policy-test",
    kind: "tool",
    name: "Allowed tool",
    description: "Test-only capability.",
    version: "1",
    risk_level: "T1",
    permission_scopes: [],
    executor: "control-plane",
    metadata: {},
  });
  getCapabilityRegistry().registerCapability({
    capability_id: "subagent-policy-denied",
    plugin_id: "subagent-policy-test",
    kind: "tool",
    name: "Denied tool",
    description: "Test-only capability.",
    version: "1",
    risk_level: "T1",
    permission_scopes: [],
    executor: "control-plane",
    metadata: {},
  });
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const policyBinding = {
    ...main,
    tool_policy: {
      ...main.tool_policy,
      allowed_tools: ["subagent-policy-allowed", "subagent-policy-denied"],
      denied_tools: ["subagent-policy-denied"],
    },
  };
  const owner = createSession({ title: "Owner", created_by: "test" });
  const { provider } = makeProvider();
  const handle = await provider.spawn({
    workspaceId: "default",
    sessionId: owner.session_id,
    idempotencyKey: "capability-policy",
    title: "Work",
    objective: "Work",
    orchestratorBinding: main,
    task: { name: "Work", objective: "Work", binding: worker },
    createdBy: "test",
  });

  const unscoped = await provider.capabilities({ workspaceId: "default", binding: policyBinding });
  const scoped = await provider.capabilities({
    workspaceId: "default",
    binding: policyBinding,
    dagId: handle.dag_id,
    sessionId: owner.session_id,
  });
  assert.equal(unscoped.limits.max_delegation_depth, null);
  assert.equal(scoped.limits.max_delegation_depth, getAgentDag("default", handle.dag_id)?.policy.max_delegation_depth);
  assert.deepEqual(scoped.capability_ids, ["subagent-policy-allowed"]);
  const dispatchOnly = { ...policyBinding,
    tool_policy: { ...policyBinding.tool_policy, allowed_tools: ["delegate_task"] },
    capability_policy: { ...policyBinding.capability_policy!, delegation_tools: ["subagent-policy-allowed", "subagent-policy-denied"] },
  };
  assert.deepEqual((await provider.capabilities({ workspaceId: "default", binding: dispatchOnly })).capability_ids, ["subagent-policy-allowed"]);
  assert.deepEqual((await provider.capabilities({ workspaceId: "default", binding: {
    ...dispatchOnly, capability_policy: { ...dispatchOnly.capability_policy, delegation_tools: [] },
  } })).capability_ids, []);
  await assert.rejects(
    provider.capabilities({ workspaceId: "default", dagId: handle.dag_id, sessionId: "other-session" }),
    (error: unknown) => (error as { code?: string }).code === "subagent_capability_context_invalid",
  );
});

test("a child Subagent cannot create a top-level workflow", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const child = createSession({ title: "Child", created_by: "test", agent_id: "worker-agent" });
  child.metadata = { ...child.metadata, subagent: true };
  saveSession(child);
  const { provider } = makeProvider();

  await assert.rejects(
    provider.spawn({ workspaceId: "default", sessionId: child.session_id, idempotencyKey: "illegal-top-level", title: "Illegal", objective: "Illegal", orchestratorBinding: main, task: { name: "Illegal", objective: "Illegal", binding: worker }, createdBy: "test" }),
    (error: unknown) => (error as { code?: string }).code === "subagent_top_level_workflow_forbidden",
  );
});
