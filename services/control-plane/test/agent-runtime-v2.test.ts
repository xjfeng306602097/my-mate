import assert from "node:assert/strict";
import test from "node:test";
import { getProviderConnection, providerModelVerification, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { ensureWorkspace, upsertWorkspaceMember } from "../src/workspace-store.js";
import { createAgentBindingSnapshot, evaluateAgentVersionReadiness, getPublishedAgentVersion, listAgentDefinitions, listAgentRuns, migrateLegacyAgentRegistry, repairAgentProviderBindings, resolveSessionAgentBinding, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createUserSchedule, saveUserSchedule } from "../src/user-schedule-store.js";
import { UserScheduleRunner } from "../src/user-schedule-runner.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { buildPublishedTemplate, getJson, resetTestRoot, seedAgentProfile, seedTemplate, startTestServer } from "./helpers.js";
import { getTemplate, migrateWorkflowAgentBindings } from "../src/template-store.js";
import { compileRunPlan } from "../src/run-plan-compiler.js";
import { createMemory } from "../src/memory-store.js";
import { runBackgroundMemoryReview } from "../src/memory-background-review.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { listSessionMessages } from "../src/session-message-store.js";

function configure() {
  const connection = upsertProviderConnection({
    connection_id: "v2-connection",
    name: "V2 Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["glm-5.2"],
    default_model: "glm-5.2",
    api_key: "v2-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "glm-5.2" });
  seedAgentProfile({ profile_id: "default-agent", name: "Default Agent", description: "Migrated default", provider_connection_id: connection.connection_id, agent_runtime: "glm", default_skills: [], allowed_tools: ["system_clock_read"], policy_tags: [], status: "active", metadata: {} });
  return connection;
}

test("legacy profiles project into versioned Agent definitions and pinned snapshots", () => {
  resetTestRoot();
  configure();
  const result = migrateLegacyAgentRegistry("default");
  assert.equal(result.agents, 1);
  const definition = listAgentDefinitions("default").find((item) => item.agent_id === "default-agent");
  assert.equal(definition?.published_version, 1);
  assert.equal(getPublishedAgentVersion("default-agent")?.model_policy.provider_connection_id, "v2-connection");
  assert.deepEqual(getPublishedAgentVersion("default-agent")?.runtime_policy, {
    runtime: "native",
    sandbox: "auto",
    timeout_seconds: 1800,
  });
  const snapshot = createAgentBindingSnapshot({ agentId: "default-agent", providerConnectionId: "v2-connection", model: "glm-5.2" });
  assert.equal(snapshot.schema_version, 2);
  assert.equal(snapshot.agent_version, 1);
  assert.equal(snapshot.model, "glm-5.2");
  assert.ok(snapshot.snapshot_digest);
  assert.equal(snapshot.runtime_policy.runtime, "native");
});

test("Agent publishing always converges to the Native Runtime", () => {
  resetTestRoot();
  configure();
  const published = upsertAgentDefinition({
    name: "Native Runtime Agent",
    createdBy: "test",
    version: {
      runtime_policy: {
        runtime: "native",
        sandbox: "docker",
        timeout_seconds: 900,
      },
    },
  });
  assert.deepEqual(published.version.runtime_policy, {
    runtime: "native",
    sandbox: "docker",
    timeout_seconds: 900,
  });
});

test("Agent publishing rejects unverified Connections and models outside the selected Connection", () => {
  resetTestRoot();
  configure();
  const unverified = upsertProviderConnection({
    connection_id: "unverified-agent-connection",
    name: "Unverified Agent Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://unverified.example",
    models: ["unverified-model"],
    default_model: "unverified-model",
    api_key: "unverified-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });

  assert.throws(() => upsertAgentDefinition({
    name: "Unverified Binding Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: unverified.connection_id, model: "unverified-model", allow_runtime_override: false } },
  }), (error: unknown) => (error as { code?: string }).code === "agent_provider_unverified");

  assert.throws(() => upsertAgentDefinition({
    name: "Wrong Model Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: "v2-connection", model: "another-provider-model", allow_runtime_override: false } },
  }), (error: unknown) => (error as { code?: string }).code === "agent_model_unavailable");
});

test("Agent publishing requires verification for the bound model", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "multi-model-verification-connection",
    name: "Multi Model Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://multi-model.example",
    models: ["verified-model", "untested-model"],
    default_model: "verified-model",
    api_key: "multi-model-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "verified-model passed the tool continuation probe",
    duration_ms: 1,
    model: "verified-model",
  });

  assert.doesNotThrow(() => upsertAgentDefinition({
    name: "Verified Model Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "verified-model", allow_runtime_override: false } },
  }));
  assert.throws(() => upsertAgentDefinition({
    name: "Untested Model Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "untested-model", allow_runtime_override: false } },
  }), (error: unknown) => (error as { code?: string }).code === "agent_model_unverified");
});

test("parallel Agent models retain independent verification and readiness matches binding", () => {
  resetTestRoot();
  const connection = configure();
  upsertProviderConnection({ ...connection, models: ["glm-5.2", "deepseek-v4-flash"] });
  const agent = upsertAgentDefinition({
    agentId: "parallel-researcher", name: "Parallel Researcher", createdBy: "test",
    version: { model_policy: { routing_mode: "preferred", deployment_id: null, provider_connection_id: connection.connection_id, model: "glm-5.2", allow_runtime_override: true } },
  });
  const verify = (model: string, status: "verified" | "failed") => recordProviderConnectionVerification(connection.connection_id, {
    model, status, tested_at: new Date().toISOString(), detail: "model probe", duration_ms: 1,
  });
  assert.throws(() => verify("unknown-model", "verified"), /PROVIDER_VERIFICATION_MODEL_NOT_DECLARED/);
  verify("deepseek-v4-flash", "verified");
  assert.equal(evaluateAgentVersionReadiness(agent.version).state, "ready");
  assert.equal(createAgentBindingSnapshot({ agentId: agent.definition.agent_id }).model, "glm-5.2");
  assert.equal(createAgentBindingSnapshot({ agentId: agent.definition.agent_id, model: "deepseek-v4-flash" }).model, "deepseek-v4-flash");

  verify("glm-5.2", "failed");
  assert.deepEqual(evaluateAgentVersionReadiness(agent.version).issues, ["Configured model is not verified: glm-5.2"]);
  assert.throws(() => createAgentBindingSnapshot({ agentId: agent.definition.agent_id }),
    (error: unknown) => (error as { code?: string }).code === "agent_model_unverified");
  assert.equal(createAgentBindingSnapshot({ agentId: agent.definition.agent_id, model: "deepseek-v4-flash" }).model, "deepseek-v4-flash");

  verify("glm-5.2", "verified");
  const switchedDefault = upsertProviderConnection({ ...getProviderConnection(connection.connection_id)!, default_model: "deepseek-v4-flash" });
  assert.equal(providerModelVerification(switchedDefault, "glm-5.2")?.status, "verified");
  assert.equal(providerModelVerification(switchedDefault, "deepseek-v4-flash")?.status, "verified");
  const removed = upsertProviderConnection({ ...switchedDefault, models: ["glm-5.2"], model_descriptors: switchedDefault.model_descriptors.filter((item) => item.model === "glm-5.2"), default_model: "glm-5.2" });
  assert.equal(providerModelVerification(removed, "deepseek-v4-flash"), null);
  const restored = upsertProviderConnection({ ...removed, models: ["glm-5.2", "deepseek-v4-flash"] });
  assert.equal(providerModelVerification(restored, "deepseek-v4-flash"), null);
  const changedCredential = upsertProviderConnection({ ...restored, api_key: "rotated-key" });
  assert.equal(changedCredential.verification, null);
  assert.deepEqual(changedCredential.model_verifications, []);
});

test("connection-level verification allows declared models without a model-specific probe", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "legacy-model-less-verification",
    name: "Legacy Model-less Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://legacy-model-less.example",
    models: ["legacy-model"],
    default_model: "legacy-model",
    api_key: "legacy-model-less-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "legacy verification without a model",
    duration_ms: 1,
    model: null,
  });

  const agent = upsertAgentDefinition({
    name: "Legacy Model-less Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "legacy-model", allow_runtime_override: false } },
  });
  assert.equal(agent.version.model_policy.model, "legacy-model");
  assert.doesNotThrow(() => createAgentBindingSnapshot({ agentId: agent.definition.agent_id }));
  const renamed = upsertProviderConnection({ ...getProviderConnection(connection.connection_id)!, name: "Renamed connection" });
  assert.equal(providerModelVerification(renamed, "legacy-model")?.status, "verified");
});

test("saving unchanged Provider routing settings preserves verification for Agent readiness", () => {
  resetTestRoot();
  const connection = configure();
  const verifiedAt = "2026-08-09T00:00:00.000Z";
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: verifiedAt,
    detail: "verified connection",
    duration_ms: 1,
    model: "glm-5.2",
  });

  const saved = upsertProviderConnection({
    ...connection,
    name: "Renamed V2 Provider",
    metadata: { display_group: "primary" },
  });
  assert.equal(saved.verification?.status, "verified");
  assert.equal(saved.verification?.tested_at, verifiedAt);
  assert.doesNotThrow(() => createAgentBindingSnapshot({
    agentId: "default-agent",
    providerConnectionId: connection.connection_id,
    model: "glm-5.2",
  }));

  const changedEndpoint = upsertProviderConnection({
    ...saved,
    base_url: "https://new-provider.example",
  });
  assert.equal(changedEndpoint.verification, null);
});

test("pinned Agents identify a disabled Provider instead of reporting a missing connection", () => {
  resetTestRoot();
  const connection = configure();
  const agent = upsertAgentDefinition({
    agentId: "disabled-provider-agent",
    name: "Disabled Provider Agent",
    createdBy: "test",
    version: {
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "glm-5.2",
        allow_runtime_override: false,
      },
    },
  });
  upsertProviderConnection({ ...connection, status: "disabled" });

  const readiness = evaluateAgentVersionReadiness(agent.version);
  assert.equal(readiness.state, "blocked");
  assert.equal(readiness.provider_connection_id, connection.connection_id);
  assert.deepEqual(readiness.issues, ["Provider Connection is disabled"]);
});

test("Agent model binding repair supports one Agent and all affected Agents", () => {
  resetTestRoot();
  const source = configure();
  const target = upsertProviderConnection({
    connection_id: "repair-target",
    name: "Repair Target",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://repair-target.example",
    models: ["repair-model"],
    default_model: "repair-model",
    api_key: "repair-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(target.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "verified",
    duration_ms: 1,
    model: "repair-model",
  });
  for (const agentId of ["repair-one", "repair-two"]) {
    upsertAgentDefinition({
      agentId,
      name: agentId,
      createdBy: "test",
      version: {
        model_policy: {
          routing_mode: "pinned",
          deployment_id: null,
          provider_connection_id: source.connection_id,
          model: "glm-5.2",
          allow_runtime_override: false,
        },
      },
    });
  }
  upsertProviderConnection({ ...source, status: "disabled" });

  const repairedOne = repairAgentProviderBindings({
    sourceConnectionId: source.connection_id,
    targetConnectionId: target.connection_id,
    targetModel: "repair-model",
    agentIds: ["repair-one"],
    actorId: "test",
  });
  assert.deepEqual(repairedOne.agent_ids, ["repair-one"]);
  assert.equal(getPublishedAgentVersion("repair-one")?.model_policy.provider_connection_id, target.connection_id);
  assert.equal(getPublishedAgentVersion("repair-two")?.model_policy.provider_connection_id, source.connection_id);

  const repairedAll = repairAgentProviderBindings({
    sourceConnectionId: source.connection_id,
    targetConnectionId: target.connection_id,
    targetModel: "repair-model",
    actorId: "test",
  });
  assert.ok(repairedAll.agent_ids.includes("repair-two"));
  assert.equal(getPublishedAgentVersion("repair-two")?.model_policy.provider_connection_id, target.connection_id);
  assert.equal(evaluateAgentVersionReadiness(getPublishedAgentVersion("repair-two")!).state, "ready");
});

test("Agent binding snapshots preserve and enforce the published Connection and model", () => {
  resetTestRoot();
  configure();
  const alternateConnection = upsertProviderConnection({
    connection_id: "alternate-v2-connection",
    name: "Alternate V2 Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://alternate-provider.example",
    models: ["glm-5.2"],
    default_model: "glm-5.2",
    api_key: "alternate-v2-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(alternateConnection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "glm-5.2" });
  const published = upsertAgentDefinition({
    agentId: "pinned-model-agent",
    name: "Pinned Model Agent",
    createdBy: "test",
    version: { model_policy: { deployment_id: null, provider_connection_id: "v2-connection", model: "glm-5.2", allow_runtime_override: false } },
  });
  const snapshot = createAgentBindingSnapshot({ agentId: published.definition.agent_id });
  assert.equal(snapshot.provider_connection_id, "v2-connection");
  assert.equal(snapshot.model, "glm-5.2");
  assert.throws(() => createAgentBindingSnapshot({
    agentId: published.definition.agent_id,
    model: "another-provider-model",
  }), (error: unknown) => (error as { code?: string }).code === "agent_model_override_forbidden");
  assert.throws(() => createAgentBindingSnapshot({
    agentId: published.definition.agent_id,
    providerConnectionId: alternateConnection.connection_id,
    model: "glm-5.2",
  }), (error: unknown) => (error as { code?: string }).code === "agent_provider_override_forbidden");
});

test("an explicit Session model selection overrides only its legacy pinned default Agent binding", () => {
  resetTestRoot();
  configure();
  const selectedConnection = upsertProviderConnection({
    connection_id: "session-selected-connection",
    name: "Session Selected Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://session-selected.example",
    models: ["session-selected-model"],
    default_model: "session-selected-model",
    api_key: "session-selected-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(selectedConnection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "session-selected-model",
  });

  const session = createSession({
    initial_message: "Use the Provider selected for this Conversation.",
    provider_connection_id: selectedConnection.connection_id,
    model: "session-selected-model",
  });
  const binding = resolveSessionAgentBinding(session);

  assert.equal(binding.agent_id, "default-agent");
  assert.equal(binding.provider_connection_id, selectedConnection.connection_id);
  assert.equal(binding.model, "session-selected-model");
  assert.equal(binding.model_routing_policy?.routing_mode, "pinned");
  assert.deepEqual(binding.model_routing_policy?.fallback_models, []);
  assert.equal(binding.model_routing_policy?.allow_model_escalation, false);
  assert.equal(
    (session.metadata.agent_binding_snapshot as { provider_connection_id?: string })?.provider_connection_id,
    selectedConnection.connection_id,
  );

  const legacyBinding = {
    ...binding,
    tool_policy: { ...binding.tool_policy, allowed_tools: ["delegate_batch"], denied_tools: ["web_search", "web_fetch"] },
    workspace_policy: { ...binding.workspace_policy, write: false, deny_globs: ["secrets/**"] },
    model_routing_policy: {
      ...binding.model_routing_policy!,
      routing_mode: "preferred" as const,
      fallback_models: [],
      allow_model_escalation: true,
    },
    snapshot_digest: "legacy-preferred-session-route",
  };
  const legacySession = saveSession({
    ...session,
    metadata: { ...session.metadata, agent_binding_snapshot: legacyBinding },
  });
  const rebound = resolveSessionAgentBinding(legacySession);
  assert.equal(rebound.model, "session-selected-model");
  assert.equal(rebound.provider_connection_id, selectedConnection.connection_id);
  assert.equal(rebound.model_routing_policy?.routing_mode, "pinned");
  assert.deepEqual(rebound.model_routing_policy?.fallback_models, []);
  assert.equal(rebound.model_routing_policy?.allow_model_escalation, false);
  assert.deepEqual(rebound.tool_policy, legacyBinding.tool_policy);
  assert.equal(rebound.workspace_policy.write, false);
  assert.ok(rebound.workspace_policy.deny_globs?.includes("secrets/**"));
});

test("an authorized DAG binding override replaces a pinned Worker Provider and model", () => {
  resetTestRoot();
  configure();
  const selectedConnection = upsertProviderConnection({
    connection_id: "dag-selected-connection",
    name: "DAG Selected Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://dag-selected.example",
    models: ["dag-selected-model"],
    default_model: "dag-selected-model",
    api_key: "dag-selected-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(selectedConnection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "dag-selected-model",
  });
  const worker = upsertAgentDefinition({
    agentId: "pinned-dag-worker",
    name: "Pinned DAG Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        routing_mode: "pinned",
        deployment_id: null,
        provider_connection_id: "v2-connection",
        model: "glm-5.2",
        allow_runtime_override: false,
      },
    },
  });

  const snapshot = createAgentBindingSnapshot({
    agentId: worker.definition.agent_id,
    allowProviderOverride: true,
    providerConnectionId: selectedConnection.connection_id,
    model: "dag-selected-model",
  });

  assert.equal(snapshot.provider_connection_id, selectedConnection.connection_id);
  assert.equal(snapshot.model, "dag-selected-model");
  assert.equal(snapshot.agent_id, worker.definition.agent_id);
});

test("Agent routing modes separate identity from runtime Provider selection", () => {
  resetTestRoot();
  configure();
  const alternate = upsertProviderConnection({
    connection_id: "routing-alternate",
    name: "Routing Alternate",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://routing-alternate.example",
    models: ["alternate-model"],
    default_model: "alternate-model",
    api_key: "routing-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(alternate.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "alternate-model" });

  const inherited = upsertAgentDefinition({
    agentId: "inherited-model-agent",
    name: "Inherited Model Agent",
    createdBy: "test",
    version: { model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: alternate.connection_id, model: "alternate-model", allow_runtime_override: false } },
  });
  assert.equal(inherited.version.model_policy.provider_connection_id, null);
  assert.equal(inherited.version.model_policy.model, null);
  const inheritedSnapshot = createAgentBindingSnapshot({ agentId: inherited.definition.agent_id, providerConnectionId: alternate.connection_id, model: "alternate-model" });
  assert.equal(inheritedSnapshot.provider_connection_id, alternate.connection_id);
  assert.equal(inheritedSnapshot.model_routing_policy?.routing_mode, "inherit");

  const preferred = upsertAgentDefinition({
    agentId: "preferred-model-agent",
    name: "Preferred Model Agent",
    createdBy: "test",
    version: { model_policy: { routing_mode: "preferred", deployment_id: null, provider_connection_id: alternate.connection_id, model: "alternate-model", allow_runtime_override: true } },
  });
  assert.equal(createAgentBindingSnapshot({ agentId: preferred.definition.agent_id }).provider_connection_id, alternate.connection_id);
  upsertProviderConnection({ ...alternate, status: "disabled", api_key: "routing-secret" });
  const fallbackSnapshot = createAgentBindingSnapshot({ agentId: preferred.definition.agent_id });
  assert.equal(fallbackSnapshot.provider_connection_id, "v2-connection");
  assert.equal(fallbackSnapshot.model_routing_policy?.routing_mode, "preferred");
});

test("legacy Agent routing metadata is normalized at the registry boundary", () => {
  resetTestRoot();
  configure();
  const published = upsertAgentDefinition({
    agentId: "default-agent",
    name: "Default Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      metadata: { default_subagent_profile_ids: ["writer-agent", "writer-agent"] } as Record<string, unknown>,
    },
  });
  assert.deepEqual(published.version.metadata.preferred_agent_ids, ["writer-agent"]);
  assert.equal("default_subagent_profile_ids" in published.version.metadata, false);
  assert.deepEqual(getPublishedAgentVersion("default-agent")?.metadata.preferred_agent_ids, ["writer-agent"]);
});

test("historical Session bindings converge to the Native Runtime before execution", () => {
  resetTestRoot();
  configure();
  const current = createAgentBindingSnapshot({ agentId: "default-agent" });
  const legacy = {
    ...current,
    runtime_policy: { ...current.runtime_policy, runtime: "openclaw" },
    snapshot_digest: "legacy-binding-digest",
  } as unknown as typeof current;
  const normalized = resolveSessionAgentBinding({
    workspace_id: "default",
    metadata: { agent_binding_snapshot: legacy },
  });
  assert.equal(normalized.runtime_policy.runtime, "native");
  assert.notEqual(normalized.snapshot_digest, "legacy-binding-digest");
});

test("OpenClaw can no longer be configured as a Provider Connection", () => {
  resetTestRoot();
  assert.throws(() => upsertProviderConnection({
    connection_id: "retired-openclaw",
    name: "Retired OpenClaw",
    agent_runtime: "openclaw",
    provider: "openclaw",
    base_url: "http://127.0.0.1:4020",
    models: ["legacy-agent"],
    default_model: "legacy-agent",
    credential_source: "environment",
    credential_env: "MY_MATE_OPENCLAW_BRIDGE_API_KEY",
    status: "active",
    metadata: {},
  }), /OpenClaw Provider Connections are retired/u);
});

test("legacy Workflow nodes are durably backfilled with pinned AgentBindingSnapshot values", () => {
  resetTestRoot();
  configure();
  const legacy = buildPublishedTemplate({
    template_id: "legacy-agent-binding",
    workspace_scope: "default",
    nodes: [
      {
        ...buildPublishedTemplate().nodes[0],
        id: "legacy-node",
        agent_profile: "default-agent",
      },
    ],
  });
  seedTemplate(legacy);
  const result = migrateWorkflowAgentBindings("default");
  assert.equal(result.migrated_templates, 1);
  assert.equal(result.migrated_nodes, 1);
  assert.equal(result.unresolved_nodes.length, 0);
  const migrated = getTemplate("legacy-agent-binding")!;
  assert.equal(migrated.nodes[0]?.agent_profile, undefined);
  assert.equal(migrated.nodes[0]?.agent_id, "default-agent");
  assert.equal(migrated.nodes[0]?.agent_binding_snapshot?.schema_version, 2);
  assert.equal(migrated.nodes[0]?.agent_binding_snapshot?.agent_role, "orchestrator");
  assert.equal((migrated.metadata.agent_binding_migration as { compatibility_fields_retained?: boolean }).compatibility_fields_retained, false);
  assert.equal(migrateWorkflowAgentBindings("default").migrated_nodes, 0);

  const compiled = compileRunPlan({
    run_id: "run-agent-v2",
    template_id: migrated.template_id,
    template_version: migrated.version,
    workspace_id: "default",
    requested_by: "test",
    intent: "verify canonical binding",
    inputs: {},
    status: "queued",
    current_summary: "",
    waiting_reason: null,
    blocked_reason: null,
    last_event_id: null,
    proposal_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
  }, migrated);
  assert.equal(compiled.compiled_nodes[0]?.agent_profile, undefined);
  assert.equal(compiled.compiled_nodes[0]?.agent_id, "default-agent");
  assert.equal(compiled.planner_context.legacy_profile_fallback_reads, 0);
});

test("Workflow node capability overrides can only narrow a pinned Agent binding", () => {
  resetTestRoot();
  configure();
  upsertAgentDefinition({
    agentId: "scoped-agent",
    name: "Scoped Agent",
    createdBy: "test",
    version: {
      role: "worker",
      skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: false },
      tool_policy: { allowed_tools: ["read", "write"], denied_tools: [], max_tool_rounds: 8 },
    },
  });
  const template = buildPublishedTemplate({
    template_id: "narrow-agent-capabilities",
    nodes: [{
      ...buildPublishedTemplate().nodes[0],
      id: "scoped-node",
      agent_profile: undefined,
      agent_id: "scoped-agent",
      allowed_skills: ["coding-agent", "not-granted"],
      config: { allowed_tools: ["workspace_read_text", "workspace_run_command"] },
    }],
  }) as ReturnType<typeof buildPublishedTemplate> & { status: "published" };
  const compiled = compileRunPlan({
    run_id: "run-narrow-agent", template_id: template.template_id, template_version: 1, workspace_id: "default", requested_by: "test", intent: "narrow capabilities", inputs: {}, status: "queued", current_summary: "", waiting_reason: null, blocked_reason: null, last_event_id: null, proposal_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), started_at: null, finished_at: null,
  }, template);
  assert.deepEqual(compiled.compiled_nodes[0]?.allowed_skills, []);
  assert.deepEqual(compiled.compiled_nodes[0]?.allowed_tools, ["workspace_read_text"]);
});

test("Workflow migration reports Agent tasks without a selector as unresolved", () => {
  resetTestRoot();
  configure();
  const template = buildPublishedTemplate({
    template_id: "missing-agent-selector",
    workspace_scope: "default",
    nodes: [{
      ...buildPublishedTemplate().nodes[0],
      id: "unbound-agent-task",
      type: "agent_task",
      agent_profile: null,
      agent_id: null,
      agent_binding_snapshot: null,
    }],
  });
  seedTemplate(template);
  const result = migrateWorkflowAgentBindings("default");
  assert.equal(result.unresolved_nodes.length, 1);
  assert.equal(result.compatibility_fields_retained, true);
});

test("new Sessions pin a complete Agent binding and Agent runs are durable", () => {
  resetTestRoot();
  configure();
  const session = createSession({ initial_message: "inspect system time", provider_connection_id: "v2-connection", model: "glm-5.2" });
  const snapshot = session.metadata.agent_binding_snapshot as { schema_version?: number; provider_connection_id?: string };
  assert.equal(snapshot.schema_version, 2);
  assert.equal(snapshot.provider_connection_id, "v2-connection");
  assert.equal(listAgentRuns("default").length, 0);
  const custom = upsertAgentDefinition({ name: "Research Agent", description: "Bound research runtime", createdBy: "test" });
  assert.equal(custom.definition.published_version, 1);
  assert.equal(custom.version.agent_id, custom.definition.agent_id);
});

test("Agent versions pin responsibility, capabilities, contracts, and model routing", () => {
  resetTestRoot();
  configure();
  const published = upsertAgentDefinition({
    agentId: "contract-agent",
    name: "Contract Agent",
    description: "Own structured delivery",
    createdBy: "test",
    version: {
      role: "specialist",
      responsibility: "Produce a tested report.",
      model_policy: {
        deployment_id: null,
        provider_connection_id: "v2-connection",
        model: "glm-5.2",
        allow_runtime_override: false,
        routing_preference: "quality",
        fallback_models: ["glm-5.2-air"],
        allow_model_escalation: true,
      },
      capability_policy: {
        capability_tags: ["research", "reporting"],
        allow_delegation: false,
        input_contract: { topic: "string" },
        output_contract: { report: "string" },
        acceptance_criteria: ["Report is complete."],
        verification_steps: ["Check every cited source."],
      },
    },
  });
  const snapshot = createAgentBindingSnapshot({ agentId: published.definition.agent_id });
  assert.equal(snapshot.responsibility, "Produce a tested report.");
  assert.deepEqual(snapshot.capability_policy?.capability_tags, ["research", "reporting"]);
  assert.equal(snapshot.model_routing_policy?.routing_preference, "quality");
  assert.deepEqual(snapshot.model_routing_policy?.fallback_models, ["glm-5.2-air"]);
  assert.equal(snapshot.capability_policy?.output_contract.report, "string");
});

test("Agent publishing fails closed when a locked Skill is unavailable", () => {
  resetTestRoot();
  configure();
  assert.throws(() => upsertAgentDefinition({
    name: "Invalid Skill Agent",
    createdBy: "test",
    version: { skill_policy: { locked_skills: [{ skill_id: "missing-skill", version: null }], denied_skills: [], dynamic_activation: false } },
  }), (error: unknown) => (error as { code?: string }).code === "agent_skill_unavailable");
});

test("Agent Memory Policy disables recall and background writes at the Provider boundary", async () => {
  resetTestRoot();
  configure();
  const published = upsertAgentDefinition({
    agentId: "default-agent",
    name: "Default Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" },
    },
  });
  createMemory({ content: "CONFIDENTIAL_MEMORY_POLICY_SENTINEL", kind: "fact" });
  const session = createSession({
    initial_message: "Prepare the confidential memory-policy report with enough detail for extraction.",
    provider_connection_id: "v2-connection",
    model: "glm-5.2",
    agent_id: "default-agent",
    agent_version: published.version.version,
  });
  let providerBody = "";
  const fetchImpl: typeof fetch = async (_url, init) => {
    providerBody = String(init?.body || "");
    return new Response(JSON.stringify({
      model: "glm-5.2",
      choices: [{ finish_reason: "stop", message: { content: "Memory policy respected." } }],
      usage: { prompt_tokens: 20, completion_tokens: 4 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const reply = await generateProviderConversationReply({
    session,
    messages: listSessionMessages(session.session_id),
    fetchImpl,
  });
  assert.equal(reply.text, "Memory policy respected.");
  assert.doesNotMatch(providerBody, /CONFIDENTIAL_MEMORY_POLICY_SENTINEL/);
  assert.doesNotMatch(providerBody, /memory_(?:search|remember|forget)/);
  assert.equal(reply.evidence.memory_context_id, null);
  const review = await runBackgroundMemoryReview(session.session_id);
  assert.equal(review.status, "skipped");
  assert.equal(review.reason, "agent_memory_disabled");
});

test("versioned Agent and AgentRun APIs expose the unified registry surface", async () => {
  resetTestRoot();
  configure();
  const server = await startTestServer();
  try {
    const response = await getJson(`${server.baseUrl}/api/agents`);
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(response.body.items));
    assert.ok(Array.isArray(response.body.deployments));
    assert.ok(Array.isArray(response.body.readiness));
    assert.ok(response.body.capabilities.some((item: { capability_id: string }) => item.capability_id === "workspace_run_command"));
    assert.ok(response.body.capabilities.some((item: { capability_id: string }) => item.capability_id === "workspace_status"));
    assert.equal(response.body.readiness.find((item: { agent_id: string }) => item.agent_id === "default-agent")?.state, "ready");
    assert.equal(response.body.workflow_migration.compatibility_mode, "canonical_v2");
    assert.equal(response.body.workflow_migration.removal_ready, false);
    assert.equal(response.body.workflow_migration.fallback_read_telemetry.fallback_reads, 0);
    assert.equal(response.body.workflow_migration.removal_gate.checks.backup_restore_rehearsal_passed, false);
    const runs = await getJson(`${server.baseUrl}/api/agent-runs`);
    assert.equal(runs.status, 200);
    assert.ok(Array.isArray(runs.body.items));
  } finally {
    await server.close();
  }
});

test("Scheduled Task executes from its pinned Agent snapshot and records a Schedule AgentRun", async () => {
  resetTestRoot();
  const connection = configure();
  ensureWorkspace({ workspaceId: "default", name: "Default", createdBy: "agent-v2-test" });
  upsertWorkspaceMember({ workspaceId: "default", principal: { principal_id: "agent-v2-test", display_name: "Agent V2", principal_type: "user" }, role: "operator" });
  const now = new Date("2026-07-18T00:00:00.000Z");
  const schedule = createUserSchedule({
    workspaceId: "default",
    name: "Pinned agent schedule",
    prompt: "Return pinned result",
    providerConnectionId: connection.connection_id,
    model: "glm-5.2",
    timezone: "UTC",
    recurrence: { kind: "once", run_at: new Date(now.getTime() - 1000).toISOString() },
    createdBy: "agent-v2-test",
    now: new Date(now.getTime() - 60_000),
  });
  schedule.next_run_at = new Date(now.getTime() - 1000).toISOString();
  saveUserSchedule(schedule);
  assert.equal(schedule.agent_binding_snapshot?.model, "glm-5.2");
  const runner = new UserScheduleRunner({
    now: () => now,
    turnHandler: async (input) => {
      assert.equal(input.providerConnectionId, undefined);
      const session = getSession(input.sessionId)!;
      session.status = "completed";
      saveSession(session, { recovery: true });
      const message = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "pinned result" } });
      return { session, assistantMessage: message };
    },
  });
  await runner.runDue();
  await runner.idle(); runner.stop();
  const runs = listAgentRuns("default");
  assert.equal(runs.some((run) => run.kind === "schedule" && run.binding_snapshot.model === "glm-5.2" && run.status === "completed"), true);
});
