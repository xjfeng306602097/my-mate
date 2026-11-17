import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner, classifyAgentDagExecutionFailure, isProviderConfigurationBlock } from "../src/agent-dag-runner.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  getAgentTask,
  listAgentDagGates,
  listAgentMessages,
  listAgentResults,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getProviderConnection, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getAgentFactory } from "../src/agent-factory.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { beginTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { resetTestRoot } from "./helpers.js";

function configureProviderBlockAgents() {
  const connection = upsertProviderConnection({
    connection_id: "provider-block-provider",
    name: "Provider Block Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["provider-block-model"],
    default_model: "provider-block-model",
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
    model: "provider-block-model",
  });
  for (const definition of [
    { agentId: "provider-block-main", name: "Provider Block Main", role: "orchestrator" as const },
    { agentId: "provider-block-worker", name: "Provider Block Worker", role: "worker" as const },
  ]) {
    upsertAgentDefinition({
      agentId: definition.agentId,
      name: definition.name,
      createdBy: "test",
      version: {
        role: definition.role,
        model_policy: {
          deployment_id: null,
          provider_connection_id: connection.connection_id,
          model: "provider-block-model",
          allow_runtime_override: false,
        },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  return {
    main: createAgentBindingSnapshot({ agentId: "provider-block-main" }),
    worker: createAgentBindingSnapshot({ agentId: "provider-block-worker" }),
  };
}

test("known Provider setup failures are classified as durable configuration blocks", () => {
  for (const code of [
    "conversation_provider_unavailable",
    "agent_provider_unavailable",
    "agent_provider_unverified",
    "agent_provider_credential_missing",
    "agent_model_required",
    "agent_model_unavailable",
    "agent_binding_drift",
    "provider_connection_not_ready",
    "provider_authentication_required",
    "provider_certificate_untrusted",
  ]) {
    assert.equal(isProviderConfigurationBlock(Object.assign(new Error(code), { code })), true, code);
  }
  assert.equal(isProviderConfigurationBlock(Object.assign(new Error("network"), { code: "provider_network_error" })), false);
  assert.equal(
    isProviderConfigurationBlock(Object.assign(
      new Error("Conversation Provider returned HTTP 403: access_terminated_error: usage limit reached for this billing cycle"),
      { code: "conversation_failed" },
    )),
    true,
  );
});

test("Agent DAG execution failure precedence is deterministic", () => {
  const providerError = Object.assign(new Error("Provider is not ready"), { code: "provider_connection_not_ready" });
  const genericError = Object.assign(new Error("execution failed"), { code: "provider_network_error" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: true,
    workspaceRuntimeErrorCode: "workspace_command_docker_unavailable",
    timedOut: true,
    error: providerError,
  }), { errorCode: "agent_dag_cancelled", disposition: "cancelled" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: "workspace_command_docker_unavailable",
    timedOut: true,
    error: providerError,
  }), { errorCode: "workspace_command_docker_unavailable", disposition: "workspace_runtime" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: null,
    timedOut: true,
    error: providerError,
  }), { errorCode: "agent_task_timeout", disposition: "timeout" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: null,
    timedOut: false,
    error: Object.assign(new Error("lease lost"), { code: "agent_dag_lease_lost" }),
  }), { errorCode: "agent_dag_lease_lost", disposition: "lease_lost" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: null,
    timedOut: false,
    error: providerError,
  }), { errorCode: "provider_connection_not_ready", disposition: "provider_configuration" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: null,
    timedOut: false,
    error: genericError,
  }), { errorCode: "provider_network_error", disposition: "failed" });
  assert.deepEqual(classifyAgentDagExecutionFailure({
    cancelled: false,
    workspaceRuntimeErrorCode: null,
    timedOut: false,
    error: Object.assign(
      new Error("Conversation Provider returned HTTP 403: access_terminated_error: usage limit reached for this billing cycle"),
      { code: "conversation_failed" },
    ),
  }), { errorCode: "provider_usage_blocked", disposition: "provider_configuration" });
});

test("invalid Provider tool schemas fail once instead of repeatedly running the same request", async () => {
  resetTestRoot();
  const { main, worker } = configureProviderBlockAgents();
  const session = createSession({ title: "Invalid tool schema", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "invalid-schema",
    title: "Invalid schema", objective: "Return useful design work", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Designer", objective: "Return useful design work", binding: worker,
    retryPolicy: { max_attempts: 3, backoff_seconds: 0 }, idempotencyKey: "invalid-schema-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    calls += 1;
    throw Object.assign(new Error("Provider rejected tool schema: invalid_regex"), { code: "conversation_provider_tool_schema_invalid" });
  } });
  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(result.status, "failed");
  assert.equal(calls, 1);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 0);
});

test("Provider configuration failure blocks the node and waits for repair instead of failing the DAG", async () => {
  resetTestRoot();
  const { main, worker } = configureProviderBlockAgents();
  const session = createSession({
    title: "Provider repair",
    provider_connection_id: main.provider_connection_id,
    model: main.model,
  });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "provider-block-dag",
    title: "Provider repair DAG",
    objective: "Wait for Provider configuration repair",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Configured worker",
    objective: "Use the configured Provider",
    binding: worker,
    retryPolicy: { max_attempts: 3, backoff_seconds: 0 },
    idempotencyKey: "provider-block-worker",
  });
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async () => {
      calls += 1;
      throw Object.assign(new Error("Provider Connection must be verified."), { code: "agent_provider_unverified" });
    },
  });

  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const persisted = getAgentDag("default", dag.dag_id)!;
  const task = getAgentTask("default", added.task.task_id)!;
  const agentRun = listAgentRuns("default").find((item) => item.node_run_id === added.node.node_id)!;

  assert.equal(result.status, "waiting_human");
  assert.equal(calls, 1);
  assert.equal(persisted.status, "waiting_human");
  assert.equal(persisted.nodes[0]?.status, "blocked");
  assert.equal(persisted.nodes[0]?.metadata.blocked_reason, "provider_configuration");
  assert.equal(task.status, "blocked");
  assert.equal(agentRun.status, "waiting_human");
  assert.equal(agentRun.error_code, "agent_provider_unverified");
  assert.equal(getSession(agentRun.session_id!)?.status, "waiting_human");
  assert.equal(listAgentResults(task.task_id).at(-1)?.status, "blocked");
  assert.equal(listAgentMessages("default", dag.dag_id).at(-1)?.message_type, "task.blocked");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).at(-1)?.type, "node.waiting_human");

});

test("frozen Agent routes reject Provider configuration drift before starting a child turn", async () => {
  resetTestRoot();
  const { main, worker } = configureProviderBlockAgents();
  const binding = createAgentBindingSnapshot({
    agentId: worker.agent_id,
    modelRequirement: {
      mode: "exact",
      model: worker.model,
      provider_connection_id: worker.provider_connection_id,
      required_capabilities: [],
      minimum_context_window: null,
      minimum_output_tokens: null,
      fallback: "forbid",
    },
    defaultRoute: { provider_connection_id: main.provider_connection_id, model: main.model },
  });
  assert.doesNotThrow(() => getAgentFactory().fromBinding(binding));

  const current = getProviderConnection(worker.provider_connection_id)!;
  upsertProviderConnection({
    connection_id: current.connection_id,
    name: current.name,
    agent_runtime: current.agent_runtime,
    provider: current.provider,
    protocol: current.protocol,
    base_url: current.base_url,
    models: current.models,
    default_model: current.default_model,
    model_descriptors: current.model_descriptors,
    max_tool_rounds: current.max_tool_rounds + 1,
    max_input_tokens: current.max_input_tokens,
    max_output_tokens: current.max_output_tokens,
    context_compression_enabled: current.context_compression_enabled,
    context_compression_threshold_percent: current.context_compression_threshold_percent,
    max_continuation_rounds: current.max_continuation_rounds,
    credential_source: "managed",
    credential_env: current.credential_env,
    api_key: "test-secret",
    status: "active",
    metadata: current.metadata,
  });
  recordProviderConnectionVerification(current.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: worker.model,
  });
  assert.throws(
    () => getAgentFactory().fromBinding(binding),
    (error: unknown) => (error as { code?: string }).code === "agent_binding_drift",
  );

  const session = createSession({ title: "Frozen route drift", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "frozen-route-drift", title: "Frozen route drift", objective: "Reject route drift before the child turn starts", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Drifted worker", objective: "Use the frozen route", binding, retryPolicy: { max_attempts: 1, backoff_seconds: 0 }, idempotencyKey: "frozen-route-drift-worker" });
  let calls = 0;
  const result = await new AgentDagRunner({ turnHandler: async () => { calls += 1; throw new Error("must not start"); } }).run({ workspaceId: "default", dagId: dag.dag_id });
  const persisted = getAgentDag("default", dag.dag_id)!;
  const task = getAgentTask("default", added.task.task_id)!;
  assert.equal(calls, 0);
  assert.equal(result.status, "waiting_human");
  assert.equal(persisted.nodes[0]?.metadata.error_code, "agent_binding_drift");
  assert.equal(task.status, "blocked");
});

test("failed child checkpoint preserves the Provider error ahead of output contract validation", async () => {
  resetTestRoot();
  const { main, worker } = configureProviderBlockAgents();
  const session = createSession({
    title: "Provider transport failure",
    provider_connection_id: main.provider_connection_id,
    model: main.model,
  });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "provider-transport-failure-dag",
    title: "Provider transport failure DAG",
    objective: "Preserve the upstream Provider error",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Structured worker",
    objective: "Return a structured summary",
    binding: worker,
    expectedOutput: {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    },
    retryPolicy: { max_attempts: 1, backoff_seconds: 0 },
    idempotencyKey: "provider-transport-failure-worker",
  });
  const providerEvidence = {
    response_source: "provider" as const,
    provider_connection_id: worker.provider_connection_id,
    provider: "glm",
    protocol: "openai-compatible" as const,
    model: worker.model,
    requested_model: worker.model,
    response_model: worker.model,
    usage: { input_tokens: null, output_tokens: null },
    finish_reason: "unknown" as const,
    continuation_rounds: 0,
    semantic_repair_rounds: 0,
    continuation_limit_reached: false,
    context_compacted: false,
    compaction_count: 0,
    in_loop_compaction_count: 0,
    context_snapshot_id: null,
    context_pressure_peak_tokens: 0,
    active_context_tokens: null,
    pruned_tool_result_count: 0,
    repeated_tool_call_limit_reached: false,
    tool_rounds: 0,
    tool_round_limit_reached: false,
    action_ids: [],
    memory_context_id: null,
    active_skills: [],
    completion_contract: { status: "incomplete" as const, reason: "provider_interrupted", successful_action_ids: [], failed_action_ids: [] },
  };
  const runner = new AgentDagRunner({
    turnHandler: async ({ sessionId }) => {
      const childSession = getSession(sessionId)!;
      const checkpoint = beginTaskCheckpoint({ session: childSession, sourceUserMessageId: "provider-failure-user-turn" });
      transitionTaskCheckpoint(checkpoint, {
        status: "failed",
        reason: "resume_limit",
        detail: "The bounded automatic resume budget was exhausted.",
        providerEvidence,
        errorCode: "conversation_provider_http_error",
        errorMessage: "Conversation Provider returned HTTP 503",
      });
      const assistantMessage = createSessionMessage({
        session_id: sessionId,
        role: "orchestrator",
        kind: "text",
        content: { text: "The response could not be completed." },
      });
      return { session: childSession, assistantMessage, providerEvidence };
    },
  });

  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const agentRun = listAgentRuns("default").find((item) => item.node_run_id === added.node.node_id)!;
  const persistedResult = listAgentResults(added.task.task_id).at(-1)!;

  assert.equal(result.status, "failed");
  assert.equal(agentRun.error_code, "conversation_provider_http_error");
  assert.equal(agentRun.error_message, "Conversation Provider returned HTTP 503");
  assert.equal(persistedResult.error_code, "conversation_provider_http_error");
  assert.equal(persistedResult.summary, "Conversation Provider returned HTTP 503");
  assert.notEqual(agentRun.error_code, "agent_contract_validation_failed");
});

function transportInterruptionEvidence(model: string, connectionId: string) {
  return {
    response_source: "provider" as const,
    provider_connection_id: connectionId,
    provider: "glm",
    model,
    usage: { input_tokens: null, output_tokens: null },
    tool_rounds: 0,
    action_ids: [],
    completion_contract: {
      status: "incomplete" as const,
      reason: "Provider interrupted after 0 completed tool rounds; resume from persisted action evidence.",
      successful_action_ids: [],
      failed_action_ids: [],
    },
  };
}

function transportDag(key: string) {
  const { main, worker } = configureProviderBlockAgents();
  const session = createSession({ title: `Transport ${key}`, provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: `transport-${key}`, title: "Transport retry", objective: "Produce a summary", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Worker", objective: "Produce a summary", binding: worker, idempotencyKey: `transport-${key}-worker` });
  return { dag, added, worker };
}

test("a model-service interruption is retried automatically without spending completion attempts (docs/146 U-05)", async () => {
  resetTestRoot();
  const { dag, added, worker } = transportDag("recover");
  let calls = 0;
  const runner = new AgentDagRunner({
    transportRetryBackoffSeconds: [0, 0, 0],
    turnHandler: async ({ sessionId }) => {
      calls += 1;
      const child = getSession(sessionId)!;
      return calls === 1
        ? {
          session: child,
          assistantMessage: createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text: "" } }),
          providerEvidence: transportInterruptionEvidence(worker.model, worker.provider_connection_id) as never,
        }
        : {
          session: child,
          assistantMessage: createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text: '{"summary":"done"}' } }),
          providerEvidence: { response_source: "provider", provider: "glm", model: worker.model, usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "" } } as never,
        };
    },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  const node = getAgentDag("default", dag.dag_id)!.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
  assert.equal(node.metadata.completion_attempts, 1);
  const scheduled = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id })
    .find((event) => event.type === "node.completion.retry_scheduled");
  assert.equal((scheduled?.payload as { reason?: string } | undefined)?.reason, "provider_interrupted");
});

test("a lasting model-service outage asks the user in plain words with only retry or stop (docs/146 U-05)", async () => {
  resetTestRoot();
  const { dag, added, worker } = transportDag("outage");
  let calls = 0;
  const runner = new AgentDagRunner({
    transportRetryBackoffSeconds: [0, 0],
    turnHandler: async ({ sessionId }) => {
      calls += 1;
      return {
        session: getSession(sessionId)!,
        assistantMessage: createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text: "" } }),
        providerEvidence: transportInterruptionEvidence(worker.model, worker.provider_connection_id) as never,
      };
    },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  assert.equal(calls, 3);
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.node_id === added.node.node_id);
  assert.equal(gate?.status, "pending");
  assert.equal(gate?.category, "completion_contract");
  assert.match(gate?.prompt || "", /^The model service stopped responding on this step\. My Mate retried 2 times/u);
  assert.doesNotMatch(gate?.prompt || "", /accept_partial|Provider interrupted|tool rounds/u);
  assert.deepEqual((gate?.input_schema as { properties: { decision: { enum: string[] } } }).properties.decision.enum, ["continue", "stop"]);
  const waiting = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.type === "node.waiting_human").at(-1);
  assert.equal((waiting?.payload as { reason?: string } | undefined)?.reason, "provider_unavailable");
});
