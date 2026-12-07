import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { getProviderConnection, providerModelConfigurationRevision, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { recordProviderCircuitFailure, resetProviderCircuitBreakersForTest } from "../src/provider-circuit-breaker.js";
import { hasWorkspaceModelSelectionSignal, normalizeModelRequirement, resolveAgentRoute, searchProviderModels } from "../src/provider-model-resolution.js";
import type { AgentVersionRecord, ProviderModelCapability } from "../src/types.js";
import { buildProviderDagProposalContext } from "../src/planner-invocation-context.js";
import { resolveAgentCapabilities } from "../src/agent-capability-resolver.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createSession } from "../src/session-store.js";

function seed(id: string, models = ["route-model"], options: { workspace?: string; capabilities?: Partial<Record<ProviderModelCapability, boolean>>; verified?: boolean; credential?: boolean; context?: number; metadata?: Record<string, unknown> } = {}) {
  return runWithSystemWorkspaceContext(options.workspace || "default", () => {
    const record = upsertProviderConnection({ connection_id: id, name: id, agent_runtime: "codex", protocol: "openai-compatible", base_url: "http://127.0.0.1:19876/v1", models, default_model: models[0], ...(options.credential !== false ? { api_key: "fake-local-test-key" } : { credential_source: "managed" as const }), ...(options.context ? { model_descriptors: models.map((model) => ({ model, context_window: options.context!, max_output_tokens: 4096 })) } : {}), metadata: options.metadata || {} });
    if (options.verified !== false) for (const model of models) recordProviderConnectionVerification(id, { status: "verified", tested_at: "2026-09-29T00:00:00.000Z", model, duration_ms: 1, detail: "Local deterministic fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true, ...options.capabilities } });
    return record;
  });
}

test("proposal context preloads bounded exact verified model routes without secrets or stale cache", async () => {
  resetTestRoot();
  seed("catalog-route", ["model-one", "model-two"]);
  seed("foreign", ["private-model"], { workspace: "other" });
  const session = createSession({ title: "Plan with known models" });
  const context = await buildProviderDagProposalContext(session, "Create a parallel execution proposal");
  const parsed = JSON.parse(context.split("\n\n")[1]!);
  assert.equal(parsed.model_catalog.total, 2);
  assert.ok(parsed.model_catalog.candidates.every((candidate: { eligible: boolean }) => candidate.eligible));
  assert.deepEqual(parsed.model_catalog.candidates.map((candidate: { model: string }) => candidate.model), ["model-one", "model-two"]);
  assert.doesNotMatch(context, /fake-local-test-key|private-model|base_url|credential_env/u);
  seed("catalog-route", ["model-new"]);
  const refreshed = JSON.parse((await buildProviderDagProposalContext(session, "Create a parallel execution proposal")).split("\n\n")[1]!);
  assert.deepEqual(refreshed.model_catalog.candidates.map((candidate: { model: string }) => candidate.model), ["model-new"]);
});

function policy(mode: "inherit" | "preferred" | "pinned", connection: string | null = null, model: string | null = null) {
  return { workspace_id: "default", model_policy: { routing_mode: mode, provider_connection_id: connection, model, deployment_id: null, allow_runtime_override: mode !== "pinned" }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 0 } } as unknown as AgentVersionRecord;
}

test("model discovery is workspace scoped, bounded, secret-free and read-only", () => {
  resetTestRoot();
  seed("route-a", ["model-a", "model-b", "model-c"]);
  seed("other-workspace", ["private-model"], { workspace: "other" });
  const result = searchProviderModels({ workspaceId: "default", limit: 2 });
  assert.equal(result.total, 3);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.next_offset, 2);
  const text = JSON.stringify(result);
  for (const hidden of ["fake-local-test-key", "credential_env", "base_url", "private-model", "other-workspace"]) assert.equal(text.includes(hidden), false);
  assert.equal(searchProviderModels({ workspaceId: "default", offset: 2 }).candidates[0]?.model, "model-c");
  assert.throws(() => searchProviderModels({ workspaceId: "default", limit: 1000 }));
});

test("explicit aliases are discoverable but spelling suggestions cannot bind", () => {
  resetTestRoot();
  seed("route-a", ["gpt-5.6-terra"], { metadata: { model_aliases: { "gpt5.6 terra": "gpt-5.6-terra" } } });
  const alias = searchProviderModels({ workspaceId: "default", query: "gpt5.6 terra", matchMode: "exact_or_alias" });
  assert.equal(alias.candidates[0]?.match, "explicit_alias");
  assert.equal(alias.candidates[0]?.model, "gpt-5.6-terra");
  const suggestion = searchProviderModels({ workspaceId: "default", query: "terra", matchMode: "suggestions" });
  assert.equal(suggestion.candidates[0]?.match, "suggestion");
  assert.equal(suggestion.candidates[0]?.eligible, false);
  assert.equal(resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "terra" } }).status, "blocked");
});

test("connection-wide verification covers declared models while explicit model failures and tool limits remain authoritative", () => {
  resetTestRoot();
  seed("route-a", ["verified-model", "unverified-model"], { verified: false });
  recordProviderConnectionVerification("route-a", { status: "verified", tested_at: "2026-09-29T00:00:00.000Z", model: null, duration_ms: 1, detail: "Fixture connection test", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  const available = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "unverified-model" } });
  assert.equal(available.status, "resolved");
  assert.equal(available.route?.model, "unverified-model");
  const noTools = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "verified-model" }, requiredTools: ["web_search"] });
  assert.equal(noTools.status, "blocked");
  assert.ok(noTools.candidates[0]?.reasons.includes("capability_unsupported:tool_continuation"));
  recordProviderConnectionVerification("route-a", { status: "failed", tested_at: "2026-09-29T00:00:01.000Z", model: "unverified-model", duration_ms: 1, detail: "Explicit model probe failed" });
  const failedModel = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "unverified-model" } });
  assert.equal(failedModel.status, "blocked");
  assert.ok(failedModel.candidates[0]?.reasons.includes("verification_failed"));
});

test("same-name models require an explicit or task-default connection preference", () => {
  resetTestRoot();
  seed("route-a"); seed("route-b");
  assert.equal(resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model" } }).status, "ambiguous");
  const chosen = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model" }, defaultRoute: { provider_connection_id: "route-b", model: "other-model" } });
  assert.equal(chosen.route?.provider_connection_id, "route-b");
  assert.equal(chosen.route?.model, "route-model");
});

test("exact requirements never fall back to the Main Agent model and old pins remain hard", () => {
  resetTestRoot();
  seed("main", ["main-model"]); seed("worker", ["worker-model"]);
  const input = { workspaceId: "default", defaultRoute: { provider_connection_id: "main", model: "main-model" }, requirement: { mode: "exact", model: "worker-model" } };
  const chosen = resolveAgentRoute({ ...input, agentVersion: policy("inherit") });
  assert.equal(chosen.route?.provider_connection_id, "worker");
  assert.equal(chosen.route?.model, "worker-model");
  assert.equal(resolveAgentRoute({ ...input, agentVersion: policy("pinned", "main", "main-model") }).status, "blocked");
  assert.equal(resolveAgentRoute({ ...input, requirement: { mode: "exact", model: "missing-model" } }).status, "blocked");
});

test("one candidate must satisfy both tool and context requirements", () => {
  resetTestRoot();
  seed("small-with-tools", ["route-model"], { context: 8192 });
  seed("large-without-tools", ["route-model"], { context: 131072, capabilities: { tool_continuation: false } });
  const result = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model", minimum_context_window: 32768 }, requiredTools: ["web_search"] });
  assert.equal(result.status, "blocked");
  assert.ok(result.candidates.every((candidate) => !candidate.eligible));
});

test("inferred legacy limits cannot prove a required context window", () => {
  resetTestRoot();
  seed("unknown-context");
  const result = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model", minimum_context_window: 4096 } });
  assert.equal(result.status, "blocked");
  assert.ok(result.candidates[0]?.reasons.includes("context_window_unknown"));
});

test("credential absence and circuit health remain distinct from verification", () => {
  resetTestRoot();
  seed("missing-credential", ["route-model"], { credential: false });
  seed("degraded", ["route-model"]);
  for (let i = 0; i < 3; i++) recordProviderCircuitFailure("degraded", "route-model");
  const result = searchProviderModels({ workspaceId: "default", query: "route-model" });
  assert.ok(result.candidates.find((candidate) => candidate.provider_connection_id === "missing-credential")?.reasons.includes("credential_missing"));
  assert.ok(result.candidates.find((candidate) => candidate.provider_connection_id === "degraded")?.reasons.includes("provider_degraded"));
  assert.ok(result.candidates.every((candidate) => candidate.verification.status === "verified"));
});

test("invalid model requirements fail closed instead of dropping constraints", () => {
  assert.equal(normalizeModelRequirement(undefined), null);
  assert.deepEqual(normalizeModelRequirement({ mode: "exact", model: "route-model" }), { mode: "exact", model: "route-model", provider_connection_id: null, required_capabilities: [], minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid" });
  for (const value of [{ mode: "exact" }, { mode: "exact", model: "a", fallback: "allow" }, { mode: "exact", model: "a", required_capabilities: ["fake"] }, { mode: "exact", model: "a", minimum_context_window: "12000" }, { mode: "inherit", minimum_output_tokens: -1 }]) assert.throws(() => normalizeModelRequirement(value));
});

test("route revisions ignore labels and probe time but change with request configuration", () => {
  resetTestRoot();
  seed("stable-route", ["route-model"], { context: 32768 });
  const initial = getProviderConnection("stable-route")!;
  const revision = providerModelConfigurationRevision(initial, "route-model");
  recordProviderConnectionVerification("stable-route", { status: "verified", tested_at: "2026-09-29T01:00:00.000Z", model: "route-model", duration_ms: 12, detail: "Repeated fixture probe", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  const renamed = upsertProviderConnection({ ...getProviderConnection("stable-route")!, name: "New display name" });
  assert.equal(providerModelConfigurationRevision(renamed, "route-model"), revision);
  assert.equal(resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model", minimum_context_window: 32768 } }).status, "resolved");
  const changed = upsertProviderConnection({ ...renamed, base_url: "http://127.0.0.1:19877/v1" });
  assert.notEqual(providerModelConfigurationRevision(changed, "route-model"), revision);
  assert.equal(resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model" } }).status, "blocked");
});

test("search obeys an active workspace scope even when callers supply another workspace", () => {
  resetTestRoot();
  seed("workspace-a", ["model-a"]);
  seed("workspace-b", ["model-b"], { workspace: "other" });
  runWithSystemWorkspaceContext("default", () => {
    assert.deepEqual(searchProviderModels({ workspaceId: "other" }).candidates, []);
    assert.equal(resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "model-b", provider_connection_id: "workspace-b" } }).status, "blocked");
  });
});

test("inherited routing stays on the task model and declared output limits are enforced", () => {
  resetTestRoot();
  seed("main", ["main-model"], { context: 32768 });
  seed("worker", ["worker-model"], { context: 131072 });
  const inherited = resolveAgentRoute({ workspaceId: "default", agentVersion: policy("inherit"), defaultRoute: { provider_connection_id: "main", model: "main-model" } });
  assert.equal(inherited.route?.provider_connection_id, "main");
  assert.equal(inherited.route?.model, "main-model");
  const output = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "worker-model", minimum_output_tokens: 8192 } });
  assert.equal(output.status, "blocked");
  assert.ok(output.candidates[0]?.reasons.includes("output_limit_insufficient"));
});

test("caller metadata cannot claim inferred limits were explicitly configured", () => {
  resetTestRoot();
  seed("forged-limit-source", ["route-model"], { metadata: { model_descriptor_sources: { "route-model": "configured" } } });
  const result = resolveAgentRoute({ workspaceId: "default", requirement: { mode: "exact", model: "route-model", minimum_context_window: 4096 } });
  assert.equal(result.status, "blocked");
  assert.ok(result.candidates[0]?.reasons.includes("context_window_unknown"));
});

test("preferred requirement falls back to policy model or defaultRoute when primary is unverified or circuit-open", () => {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  seed("unverified-conn", ["preferred-unverified"], { verified: false });
  seed("degraded-conn", ["preferred-degraded"]);
  for (let i = 0; i < 3; i += 1) recordProviderCircuitFailure("degraded-conn", "preferred-degraded");
  seed("policy-conn", ["policy-model"]);
  seed("default-conn", ["default-model"]);

  // Unverified preferred requirement falls back to Agent preferred policy model
  const toPolicy = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("preferred", "policy-conn", "policy-model"),
    requirement: { mode: "preferred", model: "preferred-unverified" },
    defaultRoute: { provider_connection_id: "default-conn", model: "default-model" },
  });
  assert.equal(toPolicy.status, "resolved");
  assert.equal(toPolicy.route?.provider_connection_id, "policy-conn");
  assert.equal(toPolicy.route?.model, "policy-model");

  // Circuit-open preferred requirement falls back to defaultRoute when Agent policy is inherit
  const toDefault = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("inherit"),
    requirement: { mode: "preferred", model: "preferred-degraded" },
    defaultRoute: { provider_connection_id: "default-conn", model: "default-model" },
  });
  assert.equal(toDefault.status, "resolved");
  assert.equal(toDefault.route?.provider_connection_id, "default-conn");
  assert.equal(toDefault.route?.model, "default-model");

  // All targets blocked preserves the primary preferred model's diagnostic reason
  const allBlocked = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("inherit"),
    requirement: { mode: "preferred", model: "preferred-degraded" },
    defaultRoute: { provider_connection_id: "unverified-conn", model: "preferred-unverified" },
  });
  assert.equal(allBlocked.status, "blocked");
  assert.ok(allBlocked.reasons.includes("provider_degraded"));
  resetProviderCircuitBreakersForTest();
});

test("agent preferred routing_mode falls back to defaultRoute when requirement is omitted and policy model is unavailable", () => {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  seed("policy-conn", ["policy-model"], { verified: false });
  seed("default-conn", ["default-model"]);

  const resolved = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("preferred", "policy-conn", "policy-model"),
    defaultRoute: { provider_connection_id: "default-conn", model: "default-model" },
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.route?.provider_connection_id, "default-conn");
  assert.equal(resolved.route?.model, "default-model");
});

test("preferred requirement returns ambiguous instead of silently skipping multi-connection ambiguity", () => {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  seed("conn-a", ["shared-model"]);
  seed("conn-b", ["shared-model"]);
  seed("fallback-conn", ["fallback-model"]);

  const result = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("preferred", "fallback-conn", "fallback-model"),
    requirement: { mode: "preferred", model: "shared-model" },
  });
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(result.reasons, ["provider_model_ambiguous"]);
});

test("hasWorkspaceModelSelectionSignal matches dynamic workspace catalog and ignores short words or stopwords", () => {
  resetTestRoot();
  upsertProviderConnection({
    connection_id: "terra-custom",
    name: "TerraGateway",
    agent_runtime: "codex",
    provider: "custom-vendor",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:19876/v1",
    models: ["nebula-v2", "ai"],
    default_model: "nebula-v2",
    api_key: "fake-local-test-key",
    status: "active",
    metadata: { model_aliases: { "fast-terra": "nebula-v2", ok: "nebula-v2" } },
  });
  upsertProviderConnection({
    connection_id: "stopword-conn",
    name: "default",
    agent_runtime: "codex",
    provider: "local",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:19877/v1",
    models: ["chat", "task"],
    default_model: "chat",
    api_key: "fake-local-test-key",
    status: "active",
    metadata: {},
  });

  // Static extended keywords including Chinese adjacent without spaces
  assert.equal(hasWorkspaceModelSelectionSignal("请用sonnet帮我分析代码", "default"), true);
  assert.equal(hasWorkspaceModelSelectionSignal("切换到minimax执行", "default"), true);
  // Dynamic workspace connection name, model name, and alias (including Chinese adjacent)
  assert.equal(hasWorkspaceModelSelectionSignal("用TerraGateway来跑这个任务", "default"), true);
  assert.equal(hasWorkspaceModelSelectionSignal("这次请用nebula-v2处理", "default"), true);
  assert.equal(hasWorkspaceModelSelectionSignal("使用fast-terra完成分析", "default"), true);
  // Short words (< 3 chars) and stopwords must not falsely trigger
  assert.equal(hasWorkspaceModelSelectionSignal("please check ai and ok status", "default"), false);
  assert.equal(hasWorkspaceModelSelectionSignal("run the default local chat task for main agent", "default"), false);

  // Pure ASCII short aliases must respect word boundaries (no substring false positives)
  upsertProviderConnection({
    connection_id: "short-alias-conn",
    name: "ShortAlias",
    agent_runtime: "codex",
    provider: "custom-short",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:19878/v1",
    models: ["nebula-v3"],
    default_model: "nebula-v3",
    api_key: "fake-local-test-key",
    status: "active",
    metadata: { model_aliases: { pro: "nebula-v3", code: "nebula-v3" } },
  });
  assert.equal(hasWorkspaceModelSelectionSignal("provide a plan and decode payload", "default"), false);
  assert.equal(hasWorkspaceModelSelectionSignal("use pro for this run", "default"), true);
  assert.equal(hasWorkspaceModelSelectionSignal("切换code执行", "default"), true);

  // Non-focused workspace signal is not short-circuited by getActiveWorkspaceId()
  seed("other-ws-conn", ["other-ws-model"], { workspace: "other" });
  runWithSystemWorkspaceContext("default", () => {
    assert.equal(hasWorkspaceModelSelectionSignal("请用other-ws-model处理", "other"), true);
    assert.equal(hasWorkspaceModelSelectionSignal("请用other-ws-model处理", "default"), false);
  });
});

test("empty candidate set returns provider_model_unavailable and pinned mismatch returns pinned_model_conflict", () => {
  resetTestRoot();
  seed("pinned-conn", ["pinned-model"]);
  const missing = resolveAgentRoute({
    workspaceId: "default",
    requirement: { mode: "exact", model: "nonexistent-model" },
  });
  assert.equal(missing.status, "blocked");
  assert.deepEqual(missing.reasons, ["provider_model_unavailable"]);

  const pinnedMismatch = resolveAgentRoute({
    workspaceId: "default",
    agentVersion: policy("pinned", "pinned-conn", "pinned-model"),
    requirement: { mode: "exact", model: "nonexistent-model" },
  });
  assert.equal(pinnedMismatch.status, "blocked");
  assert.deepEqual(pinnedMismatch.reasons, ["pinned_model_conflict"]);
});

test("resolveAgentCapabilities ranks direct preferred-model match above fallback candidate regardless of alphabetical order", () => {
  resetTestRoot();
  seed("default-conn", ["default-model"]);
  seed("preferred-conn", ["target-model"]);
  seed("broken-conn", ["broken-model"], { verified: false });

  // Agent A is alphabetically first, inherits defaultRoute (or degrades via preferred)
  upsertAgentDefinition({
    workspaceId: "default",
    agentId: "alpha-fallback-worker",
    name: "Alpha Fallback Worker",
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    },
  });
  // Agent B is alphabetically later, directly matches target-model via pinned/preferred policy
  upsertAgentDefinition({
    workspaceId: "default",
    agentId: "zeta-direct-worker",
    name: "Zeta Direct Worker",
    version: {
      role: "worker",
      model_policy: { routing_mode: "preferred", deployment_id: null, provider_connection_id: "preferred-conn", model: "target-model", allow_runtime_override: true },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    },
  });

  // Request broken-model as preferred -> Alpha degrades to defaultRoute (Tier 1, -8), Zeta degrades to its own policy target-model (Tier 2, -4)
  const plan = resolveAgentCapabilities({
    workspaceId: "default",
    missionId: "tier-mission",
    sessionId: "tier-session",
    missionRevisionId: "rev-1",
    defaultRoute: { provider_connection_id: "default-conn", model: "default-model" },
    requirements: [{
      requirement_id: "req-tier",
      node_id: "node-tier",
      role: "worker",
      capability_tags: [],
      required_skills: [],
      required_tools: [],
      required_tools_explicit: true,
      model_constraints: { provider_connection_id: null, model: null, minimum_context_window: null },
      model_requirement: normalizeModelRequirement({ mode: "preferred", model: "broken-model" })!,
      permission_policy: { workspace_read: false, workspace_write: false, autonomy_ceiling: null },
      isolation_requirement: "auto",
      memory_policy: { enabled: false, write_mode: "disabled" },
      input_contract: {},
      output_contract: {},
      preferred_agent_id: null,
      preferred_agent_version: null,
    }],
  });
  const ranked = plan.candidates["req-tier"]!;
  const zeta = ranked.find((item) => item.agent_id === "zeta-direct-worker")!;
  const alpha = ranked.find((item) => item.agent_id === "alpha-fallback-worker")!;
  assert.equal(plan.selected_bindings["req-tier"]?.agent_id, "zeta-direct-worker");
  assert.ok(zeta.score > alpha.score, `Expected Zeta (${zeta.score}) > Alpha (${alpha.score})`);
});
