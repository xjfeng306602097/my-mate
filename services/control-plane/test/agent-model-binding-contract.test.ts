import assert from "node:assert/strict";
import test from "node:test";
import { authorizeBootstrapWorkspaceTools, createAgentBindingSnapshot, ensureBootstrapAgentTools, getPublishedAgentVersion, rebindAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { providerModelConfigurationRevision, recordProviderConnectionVerification, snapshotProviderConnection, upsertProviderConnection } from "../src/provider-connection-store.js";
import { normalizeModelRequirement } from "../src/provider-model-resolution.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot, startTestServer } from "./helpers.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { listAgentTasks } from "../src/agent-orchestration-store.js";
import { requiredSkillTools, resolveAgentCapabilities } from "../src/agent-capability-resolver.js";
import { getSkillHost } from "../src/skill-host.js";
import { createConversationTurnCoordinator } from "../src/conversation-turn-coordinator.js";

function seed() {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connections = ["alpha", "beta"].map(model => {
    const connection = upsertProviderConnection({ connection_id: `binding-${model}`, name: model, agent_runtime: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: [model], default_model: model, api_key: "isolated-fixture-secret", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: "2026-09-29T00:00:00Z", model, duration_ms: 1, detail: "Deterministic fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
    return connection;
  });
  const bootstrap = createAgentBindingSnapshot({ providerConnectionId: connections[0]!.connection_id });
  return { bootstrap, connections };
}

test("native executor pins survive reload and explicit migrations and reject changed model endpoints", async () => {
  const { connections } = seed();
  const [alpha, beta] = connections;
  const address = (connection: typeof alpha) => ({ providerConnectionId: connection.connection_id, model: connection.default_model });
  const { version } = upsertAgentDefinition({ agentId: "native-analysis", name: "Native analysis", createdBy: "test", version: {
    role: "worker", model_policy: { provider_connection_id: alpha.connection_id, model: alpha.default_model,
      routing_mode: "pinned", deployment_id: null, allow_runtime_override: false },
    runtime_policy: { runtime: "native", executor: "deepseek-harness", sandbox: "docker", timeout_seconds: 60 },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 0 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: false },
  } });
  assert.equal(getPublishedAgentVersion(version.agent_id)!.runtime_policy.executor, "deepseek-harness");
  assert.throws(() => upsertAgentDefinition({ agentId: version.agent_id, name: "Native analysis",
    version: { ...version, runtime_policy: { ...version.runtime_policy, sandbox: "local" } } }), { code: "deepseek_harness_isolation_required" });
  const binding = createAgentBindingSnapshot({ agentId: version.agent_id });
  const session = createSession({ title: "Draft DSH conversation", agent_id: version.agent_id });
  session.metadata.agent_binding_snapshot = null;
  saveSession(session);
  const coordinator = createConversationTurnCoordinator({
    requiredBoundary: () => "control-plane-in-process", workerDispatcher: () => null,
    captureCoordination() {}, afterTurn() {},
    consumeCoordination: async () => { throw new Error("Unexpected coordination."); },
    runAttempt: async () => { throw new Error("A draft DSH session reached Direct execution."); },
  });
  await assert.rejects(coordinator.streamSessionConversationTurn({ sessionId: session.session_id, content: "Explain this text", onDelta() {} }),
    { code: "runtime_worker_recovery_dispatcher_unavailable" });
  const pin = { binding, workspaceId: "default" };
  assert.equal(snapshotProviderConnection(alpha.connection_id, binding.model, pin)!.agent_runtime, "glm");
  assert.throws(() => createAgentBindingSnapshot({ agentId: version.agent_id, allowProviderOverride: true, ...address(beta) }), { code: "agent_provider_override_forbidden" });
  const migrated = rebindAgentBindingSnapshot(binding, address(beta));
  assert.equal(migrated.runtime_policy.executor, "deepseek-harness");
  assert.equal(snapshotProviderConnection(beta.connection_id, migrated.model, { ...pin, binding: migrated })!.model, beta.default_model);
  assert.throws(() => snapshotProviderConnection(beta.connection_id, migrated.model, pin), { code: "agent_model_route_changed" });
  recordProviderConnectionVerification(beta.connection_id, { status: "failed", model: beta.default_model,
    tested_at: new Date().toISOString(), detail: "Endpoint verification failed", duration_ms: 1 });
  assert.throws(() => snapshotProviderConnection(beta.connection_id, migrated.model, { ...pin, binding: migrated }), { code: "agent_model_route_changed" });
  upsertProviderConnection({ ...alpha, base_url: "https://changed.invalid/v1" });
  assert.throws(() => snapshotProviderConnection(alpha.connection_id, binding.model, pin), { code: "agent_model_route_changed" });
});

test("already-upgraded system bootstrap discovers models without rewriting pinned or user versions", () => {
  const { bootstrap } = seed();
  const v1 = getPublishedAgentVersion(bootstrap.agent_id)!;
  const v2 = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "Bootstrap", createdBy: "system", version: { ...v1, tool_policy: { ...v1.tool_policy, allowed_tools: v1.tool_policy.allowed_tools.filter(tool => tool !== "provider_model_search") }, metadata: { ...v1.metadata, bootstrap_tool_policy: "registered_v3" } } }).version;
  assert.equal(v2.version, 2);
  const upgraded = ensureBootstrapAgentTools(bootstrap.agent_id)!;
  assert.equal(upgraded.version, 3);
  assert.ok(upgraded.tool_policy.allowed_tools.includes("provider_model_search"));
  assert.ok(upgraded.tool_policy.allowed_tools.includes("agent_dependency_result_read"));
  assert.ok(upgraded.tool_policy.allowed_tools.includes("agent_task_context_read"));
  assert.equal(ensureBootstrapAgentTools(bootstrap.agent_id)!.version, 3);
  assert.equal(createAgentBindingSnapshot({ agentId: bootstrap.agent_id, agentVersion: 2 }).tool_policy.allowed_tools.includes("provider_model_search"), false);
  const user = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "User policy", createdBy: "user", version: { ...upgraded, tool_policy: v2.tool_policy } }).version;
  assert.equal(ensureBootstrapAgentTools(bootstrap.agent_id)!.version, user.version);
  assert.equal(getPublishedAgentVersion(bootstrap.agent_id)!.tool_policy.allowed_tools.includes("provider_model_search"), false);
});

test("new route snapshots and explicit connection migration retain consistent validated route evidence", () => {
  const { bootstrap, connections } = seed();
  const source = createAgentBindingSnapshot({ agentId: bootstrap.agent_id, modelRequirement: normalizeModelRequirement({ mode: "exact", model: "alpha" })! });
  assert.equal(source.connection_revision, source.resolved_route!.connection_revision);
  assert.equal(source.connection_revision, providerModelConfigurationRevision(connections[0]!, "alpha"));
  const migrated = rebindAgentBindingSnapshot(source, { providerConnectionId: connections[1]!.connection_id, model: "beta" });
  assert.notEqual(migrated.binding_id, source.binding_id);
  assert.equal(migrated.model, "beta");
  assert.equal(migrated.resolved_route!.model, migrated.model);
  assert.equal(migrated.resolved_route!.provider_connection_id, migrated.provider_connection_id);
  assert.equal(migrated.resolved_route!.connection_revision, migrated.connection_revision);
  assert.equal(migrated.resolved_route!.requirement.model, "beta");
  assert.deepEqual(migrated.model_routing_policy!.fallback_models, []);
  assert.equal(source.resolved_route!.model, "alpha");
  recordProviderConnectionVerification(connections[1]!.connection_id, { status: "verified", tested_at: "2026-09-29T01:00:00Z", model: "beta", duration_ms: 1, detail: "Tools no longer supported", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  assert.throws(() => rebindAgentBindingSnapshot(source, { providerConnectionId: connections[1]!.connection_id, model: "beta" }), /tool_continuation/);
});

test("system research defaults include a complete read-only browser fallback without widening historical pins", () => {
  const { bootstrap } = seed();
  const fallback = ["browser_navigate", "browser_snapshot", "browser_close"];
  const current = getPublishedAgentVersion(bootstrap.agent_id)!;
  const legacy = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "Legacy research", createdBy: "system", version: {
    ...current, tool_policy: { ...current.tool_policy, allowed_tools: current.tool_policy.allowed_tools.filter(tool => !fallback.includes(tool)) },
    metadata: { ...current.metadata, bootstrap_tool_policy: "registered_v7" },
  } }).version;
  const pinned = createAgentBindingSnapshot({ agentId: bootstrap.agent_id, agentVersion: legacy.version });
  const upgraded = ensureBootstrapAgentTools(bootstrap.agent_id)!;
  assert.ok(fallback.every(tool => upgraded.tool_policy.allowed_tools.includes(tool)));
  assert.ok(fallback.every(tool => !pinned.tool_policy.allowed_tools.includes(tool)));
  assert.equal(upgraded.tool_policy.allowed_tools.includes("browser_click"), false);
  const user = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "Explicit HTTP only", createdBy: "user", version: {
    ...upgraded, tool_policy: { ...legacy.tool_policy, denied_tools: ["browser_navigate"] },
  } }).version;
  assert.equal(ensureBootstrapAgentTools(bootstrap.agent_id)!.version, user.version);
  assert.equal(getPublishedAgentVersion(bootstrap.agent_id)!.tool_policy.allowed_tools.includes("browser_navigate"), false);
});

test("salary proposal preflight rejects sample fields the evidence verifier cannot read", async () => {
  const { bootstrap, connections } = seed();
  const session = createSession({ initial_message: "创建DAG工作流提案，我确认后调研深圳招聘岗位薪资，至少2条网页正文可核验样本。", provider_connection_id: connections[0]!.connection_id, model: "alpha" });
  const propose = (fields: string[], key: string) => executeConversationTool({ session, call: { id: key, name: "dag_propose", arguments: {
    title: "薪资调研", objective: session.current_goal, idempotency_key: key,
    nodes: [{ node_id: "research", name: "深圳岗位薪资调研", kind: "agent_task", role: "worker", agent_id: bootstrap.agent_id,
      objective: session.current_goal, allowed_tools: ["web_search", "web_fetch"], depends_on: [],
      output_contract: { type: "object", properties: { samples: { type: "array", minItems: 2,
        items: { type: "object", required: fields, properties: Object.fromEntries(fields.map(field => [field, { type: "string" }])) } } } },
    }],
  } } });
  const shared = ["company", "position", "city", "salary_unit", "source_url", "access_date"];
  const invalid = await propose([...shared, "salary_range_raw", "citation"], "unsupported-fields");
  assert.equal(invalid.is_error, true);
  assert.equal(invalid.content.code, "dag_definition_salary_sample_schema");
  assert.match(String(invalid.content.message), /salary_range.*quote/u);
  const valid = await propose([...shared, "salary_range", "quote"], "supported-fields");
  assert.equal(valid.is_error, false, JSON.stringify(valid.content));
  assert.equal(valid.content.reviewable, true);
});

test("explicit workspace authorization derives legacy bootstrap tools without changing route or historical pins", () => {
  const { bootstrap } = seed();
  const published = getPublishedAgentVersion(bootstrap.agent_id)!;
  const legacy = upsertAgentDefinition({ agentId: bootstrap.agent_id, name: "Legacy bootstrap", createdBy: "system", version: {
    ...published, tool_policy: { ...published.tool_policy, allowed_tools: published.tool_policy.allowed_tools.filter(tool => !["workspace_apply_operations", "workspace_run_command"].includes(tool)) },
    metadata: { ...published.metadata, bootstrap_tool_policy: "registered_v5" },
  } }).version;
  const pinned = createAgentBindingSnapshot({ agentId: bootstrap.agent_id, agentVersion: legacy.version,
    modelRequirement: normalizeModelRequirement({ mode: "exact", model: "alpha" })! });
  const authorized = authorizeBootstrapWorkspaceTools(pinned);
  assert.notEqual(authorized.binding_id, pinned.binding_id);
  assert.notEqual(authorized.snapshot_digest, pinned.snapshot_digest);
  assert.ok(authorized.tool_policy.allowed_tools.includes("workspace_apply_operations"));
  assert.ok(authorized.tool_policy.allowed_tools.includes("workspace_run_command"));
  assert.equal(authorized.model, pinned.model);
  assert.equal(authorized.provider_connection_id, pinned.provider_connection_id);
  assert.deepEqual(authorized.resolved_route, pinned.resolved_route);
  assert.deepEqual(authorized.workspace_policy, pinned.workspace_policy);
  assert.equal(createAgentBindingSnapshot({ agentId: bootstrap.agent_id, agentVersion: legacy.version }).tool_policy.allowed_tools.includes("workspace_apply_operations"), false);
  for (const restricted of [
    { ...pinned, tool_policy: { ...pinned.tool_policy, denied_tools: ["workspace_apply_operations"] } },
    { ...pinned, workspace_policy: { ...pinned.workspace_policy, write: false } },
    { ...pinned, capability_policy: { ...pinned.capability_policy!, delegation_tools: [] } },
    { ...pinned, tool_policy: { ...pinned.tool_policy, allowed_tools: ["workspace_read_text"] } },
  ]) assert.equal(authorizeBootstrapWorkspaceTools(restricted).binding_id, restricted.binding_id);
});

test("required Skill tools are part of the capability closure before Proposal approval", () => {
  const { bootstrap, connections } = seed();
  getSkillHost().discover();
  const worker = upsertAgentDefinition({
    agentId: "document-worker-without-create",
    name: "Document Worker Without Create",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connections[0]!.connection_id, model: "alpha", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_list", "document_create"], denied_tools: ["document_create"], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = createSession({ initial_message: "Create a report document", created_by: "test" });
  const plan = resolveAgentCapabilities({
    workspaceId: "default",
    missionId: "document-skill-closure",
    sessionId: session.session_id,
    missionRevisionId: "r1",
    requirements: [{
      requirement_id: "document-node",
      node_id: "document-node",
      preferred_agent_id: worker.definition.agent_id,
      preferred_agent_version: null,
      role: "worker",
      capability_tags: [],
      required_skills: ["artifact-document"],
      required_tools: [],
      model_constraints: { provider_connection_id: null, model: null, minimum_context_window: null },
      memory_policy: {},
      permission_policy: { workspace_read: false, workspace_write: false, autonomy_ceiling: null },
      isolation_requirement: "auto",
      input_contract: {},
      output_contract: {},
    }],
  });
  const candidate = plan.candidates["document-node"]?.[0];
  assert.equal(plan.status, "blocked");
  assert.ok(candidate?.missing_tools.includes("document_create"));
  assert.ok(plan.gaps.some((gap) => gap.kind === "tool" && gap.value === "document_create"));
  assert.match(plan.gaps.find((gap) => gap.value === "document_create")!.resolution_hint, /Tool is enabled/);
  const tools = requiredSkillTools("default", ["artifact-document"]);
  upsertAgentDefinition({ agentId: worker.definition.agent_id, name: worker.definition.name, createdBy: "test", version: {
    tool_policy: { allowed_tools: tools, denied_tools: [], max_tool_rounds: 4 },
  } });
  const requirement = plan.requirements[0]!;
  const parent = { ...bootstrap, capability_policy: { ...bootstrap.capability_policy!, delegation_tools: tools } };
  const resolve = (overrides: Partial<Parameters<typeof resolveAgentCapabilities>[0]> = {}) => resolveAgentCapabilities({
    workspaceId: "default", missionId: "closure-matrix", sessionId: session.session_id, missionRevisionId: "matrix",
    requirements: [requirement], availableToolNames: tools, orchestratorBinding: parent, ...overrides,
  });
  assert.equal(resolve().status, "ready");
  assert.equal(resolve({ requirements: [{ ...requirement, required_tools_explicit: true }] }).status, "blocked");
  assert.equal(resolve({ requirements: [{ ...requirement, required_tools_explicit: false }] }).status, "ready");
  assert.equal(resolve({ requirements: [{ ...requirement, required_tools: tools, required_tools_explicit: true }] }).status, "ready");
  const disabled = resolve({ availableToolNames: tools.filter((tool) => tool !== "document_create") });
  assert.equal(disabled.status, "blocked");
  assert.match(disabled.gaps.find((gap) => gap.value === "document_create")!.resolution_hint, /Capability Registry/);
  assert.equal(resolve({ orchestratorBinding: { ...parent, capability_policy: { ...parent.capability_policy, delegation_tools: [] } } }).status, "blocked");
  assert.equal(resolve({ orchestratorBinding: { ...parent, tool_policy: { ...parent.tool_policy, denied_tools: ["document_create"] } } }).status, "blocked");
  upsertAgentDefinition({ agentId: worker.definition.agent_id, name: worker.definition.name, createdBy: "test", version: {
    tool_policy: { allowed_tools: [...tools, "system_clock_read"], denied_tools: [], max_tool_rounds: 4 },
  } });
  assert.equal(resolve({ requirements: [{ ...requirement, required_tools_explicit: false }] }).status, "ready");
  assert.equal(resolve({ requirements: [{ ...requirement, required_tools: [...tools, "system_clock_read"], required_tools_explicit: true }] }).status, "blocked");
  session.current_goal = "Create a DAG Workflow to create a report document from supplied facts.";
  session.metadata.agent_binding_snapshot = parent;
  saveSession(session);
  assert.equal(resolveAgentCapabilities({ workspaceId: "default", missionId: "session-parent", sessionId: session.session_id, missionRevisionId: "parent", requirements: [requirement], availableToolNames: tools }).status, "ready");
});

test("HTTP bind shares the resolver and rejects conflicting legacy fields", async () => {
  const { bootstrap } = seed();
  const server = await startTestServer();
  try {
    const bind = (body: unknown) => fetch(`${server.baseUrl}/api/agents/${bootstrap.agent_id}/bind`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const response = await bind({ model_requirement: { mode: "exact", model: "beta" } });
    assert.equal(response.status, 201);
    const snapshot = await response.json() as { model: string; resolved_route: { model: string } };
    assert.equal(snapshot.model, "beta");
    assert.equal(snapshot.resolved_route.model, "beta");
    const unknown = await bind({ model_requirement: { mode: "exact", model: "missing" } });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { code: string }).code, "agent_model_route_blocked");
    const conflict = await bind({ provider_connection_id: "binding-alpha", model_requirement: { mode: "exact", model: "beta", provider_connection_id: "binding-beta" } });
    assert.equal(conflict.status, 400);
    assert.equal((await conflict.json() as { code: string }).code, "model_requirement_invalid");
    const malformed = await bind({ model_requirement: false });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { code: string }).code, "model_requirement_invalid");
  } finally { await server.close(); }
});

test("dag_propose enforces the same Skill closure under node, parent and route ceilings", async () => {
  const { bootstrap, connections } = seed();
  getSkillHost().discover();
  const tools = requiredSkillTools("default", ["artifact-document"]);
  const worker = upsertAgentDefinition({ agentId: "proposal-document-worker", name: "Proposal document worker", createdBy: "test", version: {
    role: "worker",
    model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
    tool_policy: { allowed_tools: tools, denied_tools: [], max_tool_rounds: 4 },
  } });
  const parent = { ...bootstrap, capability_policy: { ...bootstrap.capability_policy!, delegation_tools: tools } };
  const propose = async (allowedTools: string[] | undefined, deniedTools: string[] = []) => {
    const session = createSession({ initial_message: "Create a DAG Workflow to generate a report.docx attachment from supplied facts.",
      provider_connection_id: connections[0]!.connection_id, model: "alpha" });
    session.metadata.agent_binding_snapshot = { ...parent, tool_policy: { ...parent.tool_policy, denied_tools: deniedTools } };
    saveSession(session);
    return executeConversationTool({ session, call: { id: "skill-closure", name: "dag_propose", arguments: {
      title: "Document workflow", objective: session.current_goal, idempotency_key: "document-workflow",
      nodes: [{ node_id: "report", name: "Report", kind: "agent_task", agent_id: worker.definition.agent_id, role: "worker",
        objective: "Generate report.docx from supplied facts: A=10 and B=20. Return the attached document.",
        model_requirement: { mode: "exact", model: "alpha" }, allowed_skills: ["artifact-document"],
        output_contract: { expected_artifacts: ["report.docx"] },
        acceptance_criteria: ["The attached report.docx records A=10 and B=20."],
        ...(allowedTools !== undefined ? { allowed_tools: allowedTools } : {}), depends_on: [],
      }],
    } } });
  };
  for (const allowedTools of [[], tools.filter((tool) => tool !== "document_create")]) {
    const restricted = await propose(allowedTools);
    assert.equal(restricted.is_error, true, JSON.stringify(restricted.content));
    assert.equal(restricted.content.code, "agent_capability_gap");
  }
  const denied = await propose(tools, ["document_create"]);
  assert.equal(denied.is_error, true, JSON.stringify(denied.content));
  assert.equal(denied.content.code, "agent_capability_gap");
  for (const allowedTools of [undefined, tools]) {
    const complete = await propose(allowedTools);
    assert.equal(complete.is_error, false, JSON.stringify(complete.content));
    const proposal = complete.content.proposal as { status: string; assignments: Array<{ resolved_route?: { model: string } }> };
    assert.equal(proposal.status, "review_ready", JSON.stringify(complete.content));
    assert.equal(proposal.assignments[0]?.resolved_route?.model, "alpha");
  }
  recordProviderConnectionVerification(connections[0]!.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "alpha",
    duration_ms: 1, detail: "Fixture without continuation", capabilities: { generation: true, tool_definitions: true, tool_continuation: false } });
  const unsupportedRoute = await propose(tools);
  assert.equal(unsupportedRoute.is_error, false, JSON.stringify(unsupportedRoute.content));
  const draft = unsupportedRoute.content.proposal as { status: string; provider_setup_required: boolean };
  assert.equal(draft.status, "draft");
  assert.equal(draft.provider_setup_required, true);
  assert.equal(unsupportedRoute.content.reviewable, false);
  assert.equal((unsupportedRoute.content.proposal as { reviewable: boolean }).reviewable, false);
  assert.match(String((unsupportedRoute.content.proposal as { next_action: string }).next_action), /Resolve provider_setup_error/);
});

test("model tools preserve reviewed routes without a MissionSpec and compile one role on two models", async () => {
  const { bootstrap } = seed();
  const worker = upsertAgentDefinition({ agentId: "reusable-analyst", name: "Reusable analyst", version: {
    role: "worker", model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, deployment_id: null, allow_runtime_override: true },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
  } });
  const session = createSession({ title: "Two models one role", provider_connection_id: bootstrap.provider_connection_id, model: bootstrap.model });
  session.current_goal = "Create a DAG Workflow: two independent analyses of supplied facts, then summarize both.";
  saveSession(session);
  const search = await executeConversationTool({ session, call: { id: "search", name: "provider_model_search", arguments: { query: "beta" } } });
  assert.equal(search.is_error, false, JSON.stringify(search.content));
  assert.equal((search.content.candidates as Array<{ model: string }>)[0]!.model, "beta");
  const proposed = await executeConversationTool({ session, call: { id: "proposal", name: "dag_propose", arguments: {
    title: "Two models one role", objective: session.current_goal, idempotency_key: "two-models-one-role",
    nodes: ["alpha", "beta", "summary"].map(model => ({ node_id: model, name: model, kind: "agent_task", agent_id: worker.definition.agent_id, role: "worker",
      objective: model === "summary" ? "Combine both upstream analyses into one text response." : "Analyze supplied facts: A=10, B=20. Return their total.",
      model_requirement: { mode: "exact", model: model === "summary" ? "alpha" : model }, allowed_tools: [], depends_on: model === "summary" ? ["alpha", "beta"] : [],
    })),
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = getDagProposal(session.session_id, String((proposed.content.proposal as Record<string, unknown>).proposal_id))!;
  assert.equal(proposal.status, "review_ready", JSON.stringify(proposal.warnings));
  assert.equal(proposal.mission_spec_contract, null);
  assert.deepEqual(proposal.assignments.map(assignment => assignment.resolved_route?.model), ["alpha", "beta", "alpha"]);
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: bootstrap, createdBy: "test" });
  const tasks = listAgentTasks("default", compiled.dag_id);
  assert.equal(tasks.length, 3);
  for (const task of tasks) {
    assert.equal(task.binding_snapshot.agent_id, worker.definition.agent_id);
    assert.equal(task.binding_snapshot.agent_version, worker.version.version);
    assert.equal(task.binding_snapshot.model, task.title === "summary" ? "alpha" : task.title);
  }
  assert.equal(new Set(tasks.map(task => task.binding_snapshot.binding_id)).size, 3);
});

test("role mismatch recovery preserves an exact model and directs the Main Agent to provision a compatible task Agent", async () => {
  const { bootstrap } = seed();
  const reviewer = upsertAgentDefinition({ agentId: "role-mismatch-reviewer", name: "Reviewer", version: {
    role: "reviewer", model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null,
      deployment_id: null, allow_runtime_override: true },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
  } });
  const session = createSession({ title: "Provision a worker", provider_connection_id: bootstrap.provider_connection_id, model: bootstrap.model });
  session.current_goal = "Create a DAG Workflow with a DeepSeek Flash worker.";
  saveSession(session);
  const result = await executeConversationTool({ session, call: { id: "role-mismatch", name: "dag_propose", arguments: {
    title: "Provision a worker", objective: session.current_goal, idempotency_key: "role-mismatch",
    nodes: [{ node_id: "worker", name: "Flash research", kind: "agent_task", objective: "Research the assigned topic.",
      agent_id: reviewer.definition.agent_id, role: "worker", model_requirement: { mode: "exact", model: "deepseek-v4-flash" }, depends_on: [] }],
  } } });
  assert.equal(result.is_error, true, JSON.stringify(result.content));
  assert.equal(result.content.code, "proposal_agent_role_mismatch");
  assert.match(String(result.content.message), /provider_model_search/);
  assert.match(String(result.content.message), /agent_provision with role=worker/);
  assert.match(String(result.content.message), /deepseek-v4-flash/);
  assert.match(String(result.content.message), /provider_setup_required/);
  assert.match(String(result.content.message), /Do not reuse this incompatible Agent or substitute a model/);
});

test("source PDF research followed by offline synthesis preserves node-local evidence and routes", async () => {
  const { bootstrap, connections } = seed();
  const worker = upsertAgentDefinition({ agentId: "pdf-researcher", name: "PDF researcher", version: {
    role: "worker", model_policy: { provider_connection_id: connections[1]!.connection_id, model: "beta", deployment_id: null, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 4 },
  } });
  const source = "https://official.example/population.pdf";
  const session = createSession({ title: "Research and synthesis", provider_connection_id: bootstrap.provider_connection_id, model: bootstrap.model });
  session.current_goal = `创建恰好两个节点的 DAG，节点一读取官方 PDF ${source} 并提取2025年供水总量，节点二消费依赖成果，不再次联网、不创建文件。`;
  const requirements = [{ id: "annual_water_volume", scope: "供水企业", metric: "供水总量", period: "2025", required: true }];
  saveSession(session);
  const result = await executeConversationTool({ session, call: { id: "pdf-plan", name: "dag_propose", arguments: {
    title: session.title, objective: session.current_goal, idempotency_key: "pdf-local-evidence",
    nodes: [
      { node_id: "research", name: "Read official PDF", kind: "agent_task", agent_id: worker.definition.agent_id, role: "worker",
        objective: `联网读取官方 PDF ${source}，提取实际统计数字及来源。`, evidence_mode: "live_verified",
        allowed_tools: ["web_search", "web_fetch"], depends_on: [], acceptance_criteria: ["Return verified figures from the retrieved source."],
        output_contract: { research_requirements: requirements } },
      { node_id: "synthesis", name: "Synthesis", kind: "agent_task", agent_id: bootstrap.agent_id, role: "orchestrator",
        objective: "消费已验证依赖成果，生成中文 Markdown 结论，不再次联网、不创建文件。", allowed_tools: ["agent_dependency_result_read"],
        depends_on: ["research"], execution_purpose: "synthesis", final_aggregate: true, requires_upstream_evidence: true,
        model_requirement: { mode: "exact", model: "alpha", fallback: "forbid" }, acceptance_criteria: ["Read dependency results; do not browse again."] },
    ],
  } } });
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  const proposal = getDagProposal(session.session_id, String((result.content.proposal as Record<string, unknown>).proposal_id))!;
  assert.equal(proposal.status, "review_ready", JSON.stringify(proposal.metadata));
  assert.deepEqual(proposal.dag_definition!.nodes.find(node => node.node_id === "research")?.output_contract.research_requirements, requirements);
  assert.deepEqual((proposal.metadata.intent_conformance as { required_artifacts: string[] }).required_artifacts, []);
  assert.equal(proposal.dag_definition!.nodes.find(node => node.node_id === "synthesis")!.metadata.evidence_mode, "mixed");
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: bootstrap, createdBy: "test" });
  const tasks = listAgentTasks("default", compiled.dag_id);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.find(task => task.title === "Read official PDF")?.expected_output.research_requirements, requirements);
  assert.deepEqual(tasks.map(task => task.binding_snapshot.model).sort(), ["alpha", "beta"]);
  assert.ok(tasks.every(task => !Array.isArray(task.expected_output.expected_artifacts) || task.expected_output.expected_artifacts.length === 0));
  assert.deepEqual(tasks.find(task => task.title === "Synthesis")!.permission_ceiling.allowed_tools, ["agent_dependency_result_read"]);
});
