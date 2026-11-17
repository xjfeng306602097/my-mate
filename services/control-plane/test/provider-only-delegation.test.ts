import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, getPublishedAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { configureAgentDagExecutionHandler, configureSubagentProvider, executeConversationTool } from "../src/conversation-tools.js";
import { listAgentDags, listAgentTasks, listAgentResults } from "../src/agent-orchestration-store.js";
import { getDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot } from "./helpers.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { AgentDagSubagentProvider } from "../src/subagent-provider.js";
import { getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { AGENT_VERSIONS_DIR } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getActiveSessionWorkspaceBinding, registerWorkspaceBinding, revokeWorkspaceBinding } from "../src/workspace-binding-store.js";
import { applyConversationWorkspaceOperations, getConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { listAgentDagGates, resolveAgentDagGate } from "../src/agent-orchestration-store.js";

function fixture(backend: "file-json" | "sqlite" = "file-json") {
  resetTestRoot();
  if (backend === "sqlite") {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = path.join(process.env.MY_MATE_DATA_DIR!, "_storage", "control-plane.sqlite3");
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "bootstrap-provider", name: "Bootstrap Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.example", models: ["fixture"], default_model: "fixture", api_key: "fixture-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
  const session = createSession({ title: "Four cities", provider_connection_id: connection.connection_id, model: "fixture" });
  session.current_goal = "并行调研四个城市的学前教育投入，汇总公开来源。";
  saveSession(session);
  return { session, binding: createAgentBindingSnapshot({ providerConnectionId: connection.connection_id }) };
}

const batch = (agentId: string, allowedTools?: string[]) => ({
  name: "Four cities", objective: "Collect four city reports", idempotency_key: "four-cities",
  tasks: ["广州", "深圳", "上海", "北京"].map(city => ({ name: city, objective: `调研${city}学前教育经费，提供可核查来源。`, agent_id: agentId, ...(allowedTools === undefined ? {} : { allowed_tools: allowedTools }) })),
  synthesis: { name: "Summary", objective: "汇总四个上游结果。", agent_id: agentId, allowed_tools: [] },
});

test("same-agent delegation inherits the session model while a specialist keeps its pinned route", async () => {
  const { session, binding } = fixture();
  const connection = upsertProviderConnection({ connection_id: binding.provider_connection_id, name: "Two models", agent_runtime: "glm",
    protocol: "openai-compatible", base_url: "https://fixture.example", models: ["fixture", "fast"], default_model: "fixture",
    api_key: "fixture-secret", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "fast", tested_at: new Date().toISOString(), duration_ms: 1, detail: "fixture" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "fixture", tested_at: new Date().toISOString(), duration_ms: 1, detail: "fixture" });
  const parent = createAgentBindingSnapshot({ agentId: binding.agent_id, providerConnectionId: connection.connection_id, model: "fast" });
  session.metadata = { ...session.metadata, conversation_model: "fast", agent_binding_snapshot: parent };
  saveSession(session);
  upsertAgentDefinition({ agentId: "pinned-specialist", name: "Specialist", createdBy: "test", version: {
    role: "worker", model_policy: { routing_mode: "pinned", provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false, deployment_id: null },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
  } });
  upsertAgentDefinition({ agentId: "inherited-specialist", name: "Inherited specialist", createdBy: "test", version: {
    role: "worker", model_policy: { routing_mode: "inherit", provider_connection_id: null, model: null, allow_runtime_override: true, deployment_id: null },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
  } });
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const delegated = await executeConversationTool({ session, call: { id: "inherit-model", name: "delegate_batch", arguments: {
      name: "Compare supplied facts", objective: "Compare the supplied facts", idempotency_key: "inherit-model",
      tasks: [{ name: "Same Agent", objective: "Explain fact A", agent_id: binding.agent_id, agent_version: binding.agent_version, allowed_tools: [] },
        { name: "Specialist", objective: "Explain fact B", agent_id: "pinned-specialist", allowed_tools: [] },
        { name: "Inherited specialist", objective: "Explain fact C", agent_id: "inherited-specialist", allowed_tools: [] }],
    } } });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dag = listAgentDags("default", session.session_id)[0]!;
    const tasks = listAgentTasks("default", dag.dag_id);
    assert.equal(tasks.find(task => task.binding_snapshot.agent_id === binding.agent_id)?.binding_snapshot.model, "fast");
    assert.equal(tasks.find(task => task.binding_snapshot.agent_id === "pinned-specialist")?.binding_snapshot.model, "fixture");
    assert.equal(tasks.find(task => task.binding_snapshot.agent_id === "inherited-specialist")?.binding_snapshot.model, "fast");
  } finally { configureAgentDagExecutionHandler(null); }
});

test("a concrete task reusing the Main Agent compiles as an independent worker without default self-review", async () => {
  const { session, binding } = fixture();
  session.current_goal = "Create a DAG with one task that explains a supplied fact.";
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "reused-main-proposal", name: "dag_propose", arguments: {
    title: "Explain supplied fact", objective: session.current_goal, idempotency_key: "reused-main",
    nodes: [{ node_id: "explain", name: "Explain", kind: "agent_task", objective: "Explain the supplied fact: UTC is the time standard.",
      agent_id: binding.agent_id, role: "worker", depends_on: [], allowed_tools: [] }],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = getDagProposal(session.session_id, (proposed.content.proposal as { proposal_id: string }).proposal_id)!;
  assert.deepEqual(proposal.metadata.capability_gaps, []);
  assert.equal(proposal.metadata.capability_plan_status, "ready");
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: binding, createdBy: "test" });
  const task = listAgentTasks("default", dag.dag_id)[0]!;
  assert.equal(dag.nodes[0]!.role, "worker");
  assert.equal(task.binding_snapshot.agent_role, "worker");
  assert.equal(task.binding_snapshot.model, binding.model);
  assert.equal(task.binding_snapshot.provider_connection_id, binding.provider_connection_id);
  assert.deepEqual(task.acceptance_criteria, binding.capability_policy?.acceptance_criteria || []);
  assert.deepEqual(task.verification_steps, []);
});

test("provisioned researcher can delegate with a runtime result reader absent from its static version", async () => {
  const { session, binding } = fixture();
  session.current_goal = "Delegate one research task to verify supplied evidence.";
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  const provision = await executeConversationTool({ session, call: { id: "researcher", name: "agent_provision", arguments: {
    idempotency_key: "researcher", name: "Researcher", objective: session.current_goal,
    capabilities: { tools: ["web_search", "web_fetch"] },
  } } });
  assert.equal(provision.is_error, false, JSON.stringify(provision.content));
  const agentId = String(provision.content.agent_id);
  const version = getPublishedAgentVersion(agentId)!;
  assert.ok(!version.tool_policy.allowed_tools.includes("tool_result_read"));
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const delegated = await executeConversationTool({ session, call: { id: "delegate-researcher", name: "delegate_task", arguments: {
      name: "Research", objective: "Read provided facts and return evidence.", agent_id: agentId, agent_version: version.version,
      allowed_tools: ["web_search", "web_fetch", "tool_result_read"], idempotency_key: "research",
    } } });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dag = listAgentDags("default", session.session_id)[0]!;
    const task = listAgentTasks("default", dag.dag_id)[0]!;
    assert.ok(task.permission_ceiling.allowed_tools.includes("tool_result_read"));
    assert.deepEqual(getPublishedAgentVersion(agentId), version);
  } finally {
    configureAgentDagExecutionHandler(null);
  }
});

for (const capabilities of [undefined, {}, { skills: [] }, { tools: [] }] as const) {
  test(`task Agent provisioning distinguishes inherited tools from explicit empty selection (${JSON.stringify(capabilities)})`, async () => {
    const { session, binding } = fixture();
    session.metadata.agent_binding_snapshot = binding;
    saveSession(session);
    const args = { idempotency_key: "inherited-worker", name: "Worker", objective: "Analyze supplied material.",
      ...(capabilities === undefined ? {} : { capabilities }) };
    const provision = await executeConversationTool({ session, call: { id: "provision", name: "agent_provision", arguments: args } });
    assert.equal(provision.is_error, false, JSON.stringify(provision.content));
    const version = getPublishedAgentVersion(String(provision.content.agent_id))!;
    if (capabilities && "tools" in capabilities) {
      assert.deepEqual(version.tool_policy.allowed_tools, []);
    } else {
      assert.ok(version.tool_policy.allowed_tools.includes("web_search"));
      assert.ok(version.tool_policy.allowed_tools.includes("web_fetch"));
      for (const tool of version.tool_policy.allowed_tools) {
        assert.ok(binding.tool_policy.allowed_tools.includes(tool) || ["agent_dependency_result_read", "agent_task_context_read", "tool_result_read"].includes(tool));
        assert.ok(!binding.tool_policy.denied_tools.includes(tool));
      }
    }
    const replay = await executeConversationTool({ session, call: { id: "replay", name: "agent_provision", arguments: args } });
    assert.equal(replay.is_error, false, JSON.stringify(replay.content));
    assert.equal(replay.content.created, false);
    assert.equal(replay.content.agent_id, provision.content.agent_id);
    assert.deepEqual(getPublishedAgentVersion(String(provision.content.agent_id)), version);
  });
}

test("legacy provision replay retains the original empty tools without widening old Agent permissions", async () => {
  const { session, binding } = fixture();
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  const args = { idempotency_key: "legacy-worker", name: "Worker", objective: "Analyze supplied material." };
  const provision = await executeConversationTool({ session, call: { id: "legacy", name: "agent_provision", arguments: { ...args, capabilities: { tools: [], skills: [] } } } });
  assert.equal(provision.is_error, false, JSON.stringify(provision.content));
  const agentId = String(provision.content.agent_id);
  const version = getPublishedAgentVersion(agentId)!;
  assert.deepEqual(version.tool_policy.allowed_tools, []);
  const replay = await executeConversationTool({ session, call: { id: "legacy-replay", name: "agent_provision", arguments: args } });
  assert.equal(replay.is_error, false, JSON.stringify(replay.content));
  assert.equal(replay.content.created, false);
  assert.equal(replay.content.agent_id, agentId);
  assert.deepEqual(getPublishedAgentVersion(agentId), version);
});

test("task-scoped synthesis supervisor is provisioned without delegation authority", async () => {
  const { session, binding } = fixture();
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  const result = await executeConversationTool({ session, call: { id: "synthesis-supervisor", name: "agent_provision", arguments: {
    idempotency_key: "synthesis-supervisor", name: "Synthesis", objective: "Analyze the four dependency results.", role: "supervisor",
    capabilities: { tools: ["agent_dependency_result_read"] },
  } } });
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  const version = getPublishedAgentVersion(String(result.content.agent_id))!;
  assert.equal(version.role, "supervisor");
  assert.deepEqual(version.capability_policy?.delegation_tools, []);
});

test("a provider-only install automatically creates an Agent with research tools", () => {
  const { binding } = fixture();
  assert.ok(binding.tool_policy.allowed_tools.includes("web_search"));
  assert.ok(binding.tool_policy.allowed_tools.includes("web_fetch"));
  assert.ok(binding.tool_policy.allowed_tools.includes("delegate_batch"));
  assert.ok(binding.tool_policy.allowed_tools.includes("workspace_run_command"));
  assert.ok(binding.tool_policy.allowed_tools.includes("workspace_apply_operations"));
});

test("provider-only delegation provisions a writer, pauses for authorization, writes in sandbox, and respects revocation", async () => {
  const { session, binding } = fixture();
  session.current_goal = "Create result.md in the workspace using a delegated Worker.";
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  assert.equal(getActiveSessionWorkspaceBinding(session.session_id), null);
  const provision = await executeConversationTool({ session, call: { id: "writer", name: "agent_provision", arguments: {
    idempotency_key: "writer", name: "Writer", objective: session.current_goal,
    capabilities: { tools: ["workspace_apply_operations"] },
  } } });
  assert.equal(provision.is_error, false, JSON.stringify(provision.content));
  let turns = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    turns++;
    const child = getSession(input.sessionId)!;
    assert.ok(input.allowedToolNames?.includes("workspace_apply_operations"));
    assert.equal(child.metadata.conversation_model, binding.model);
    applyConversationWorkspaceOperations({ session: child, idempotencyKey: "write-result",
      operations: [{ kind: "write", path: "result.md", content: "# Authorized result\n" }] });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Saved result.md in the sandbox." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: binding.model, usage: { input_tokens: 1, output_tokens: 1 },
        completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-bootstrap-write-"));
  try {
    const delegated = await executeConversationTool({ session, call: { id: "delegate-writer", name: "delegate_task", arguments: {
      idempotency_key: "delegate-writer", name: "Write result", objective: session.current_goal,
      agent_id: provision.content.agent_id, allowed_tools: ["workspace_apply_operations"],
    } } });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dagId = String(delegated.content.dag_id);
    assert.equal((await runner.run({ workspaceId: "default", dagId })).status, "waiting_human",
      JSON.stringify(listAgentTasks("default", dagId).map(task => ({ task, results: listAgentResults(task.task_id) }))));
    assert.equal(turns, 0);
    const gate = listAgentDagGates("default", dagId).find(item => item.status === "pending" && item.category === "workspace_authorization")!;
    assert.ok(gate);
    const workspace = registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id,
      desktopInstanceId: "test-desktop", capabilityId: "test-capability", rootPath: root, access: "sandbox-write", scope: "session" });
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, resolvedBy: "test" });
    assert.equal((await runner.run({ workspaceId: "default", dagId })).status, "completed",
      JSON.stringify(listAgentTasks("default", dagId).flatMap(task => listAgentResults(task.task_id))));
    assert.equal(turns, 1);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "result.md"), "utf8"), "# Authorized result\n");
    assert.equal(fs.existsSync(path.join(root, "result.md")), false);
    assert.throws(() => applyConversationWorkspaceOperations({ session, idempotencyKey: "denied-path",
      operations: [{ kind: "write", path: ".env", content: "denied" }] }), /sensitive|scope|denied|excluded/i);
    revokeWorkspaceBinding(workspace.binding_id);
    assert.throws(() => applyConversationWorkspaceOperations({ session, idempotencyKey: "after-revoke",
      operations: [{ kind: "write", path: "after.md", content: "denied" }] }), /authoriz|binding/i);
  } finally {
    configureAgentDagExecutionHandler(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const native of [false, true]) test(`delegate_batch leaves ordinary final integration to Main: native=${native}`, async () => {
  const { session, binding } = fixture("file-json");
  const runner = new AgentDagRunner({ turnHandler: async () => { throw new Error("This test only queues worker tasks."); } });
  configureSubagentProvider(native ? new AgentDagSubagentProvider(runner) : null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const args = batch(binding.agent_id) as Record<string, unknown>;
    delete args.synthesis;
    const result = await executeConversationTool({ session, call: { id: "ordinary-parallel", name: "delegate_batch", arguments: args } });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    assert.equal(result.content.synthesis_task_id, null);
    assert.equal(result.content.synthesis_node_id, null);
    const tasks = listAgentTasks("default", String(result.content.dag_id));
    assert.equal(tasks.length, 4);
    assert.ok(listAgentDags("default")[0]!.nodes.every(node => node.depends_on.length === 0 && node.metadata.final_aggregate !== true));
  } finally {
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(null);
  }
});

for (const backend of ["file-json", "sqlite"] as const) {
test(`inherited task tools reach the Runner without prose-based narrowing or an unrelated write gate (${backend})`, async () => {
  const { session, binding } = fixture(backend);
  session.current_goal = "Delegate two read-only probes and return their results.";
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  const provision = await executeConversationTool({ session, call: { id: "probe-worker", name: "agent_provision", arguments: {
    idempotency_key: "probe-worker", name: "Probe", objective: "Read runtime facts.",
  } } });
  assert.equal(provision.is_error, false, JSON.stringify(provision.content));
  let turns = 0;
  const runner = new AgentDagRunner({ desktopCapabilityHandler: async () => { assert.fail("Read-only work must not request workspace write authorization"); },
    turnHandler: async input => {
      turns += 1;
      assert.ok(input.allowedToolNames?.includes("system_clock_read"), `Missing clock tool: ${JSON.stringify(input.allowedToolNames)}`);
      assert.ok(input.allowedToolNames?.includes("web_fetch"), `Missing fetch tool: ${JSON.stringify(input.allowedToolNames)}`);
      assert.ok(!input.allowedToolNames?.includes("agent_provision"), `Unexpected provisioning authority: ${JSON.stringify(input.allowedToolNames)}`);
      const child = getSession(input.sessionId)!;
      const receipt = await executeConversationTool({ session: child, call: { id: "clock", name: "system_clock_read", arguments: {} } });
      assert.equal(receipt.is_error, false, JSON.stringify(receipt.content));
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
        content: { text: JSON.stringify(receipt.content) } }), providerEvidence: { response_source: "provider", provider: "fixture", model: "fixture",
        usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
    } });
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const delegated = await executeConversationTool({ session, call: { id: "probe-batch", name: "delegate_batch", arguments: {
      name: "Read-only probes", objective: session.current_goal, idempotency_key: "probe-batch",
      tasks: ["Observe host clock", "Read runtime facts"].map(name => ({ name, objective: "Read the host clock via system_clock_read without browsing.", agent_id: provision.content.agent_id })),
    } } });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dagId = String(delegated.content.dag_id);
    const outcome = await runner.run({ workspaceId: "default", dagId });
    assert.equal(outcome.status, "completed", JSON.stringify(listAgentDags("default", session.session_id)[0]!.nodes.map(node => ({ name: node.name,
      issues: node.metadata.completion_contract_issues, error: node.metadata.error_message }))));
    assert.equal(turns, 2);
    assert.deepEqual(listAgentDagGates("default", dagId), []);
  } finally { configureAgentDagExecutionHandler(null); }
});

test(`provider-only four-city research reaches the synthesis and completes without a workspace (${backend})`, async () => {
  const { session, binding } = fixture(backend);
  let researchRuns = 0;
  let synthesisRuns = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const tools = input.allowedToolNames || [];
    if (tools.includes("web_fetch")) {
      researchRuns++;
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id,
        toolCallId: "fetch", toolName: "web_fetch", arguments: { url: "https://fixture.test/source" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: true, url: "https://fixture.test/source", content: "Verified city education expenditure: 1000 units, 2025 survey." } });
    } else {
      synthesisRuns++;
      assert.equal(researchRuns, 4, "synthesis must wait for all four research results");
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Verified findings from https://fixture.test/source." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "fixture", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const result = await executeConversationTool({ session, call: { id: "run-batch", name: "delegate_batch", arguments: batch(binding.agent_id) } });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    const outcome = await runner.run({ workspaceId: "default", dagId: String(result.content.dag_id) });
    assert.equal(outcome.status, "completed", JSON.stringify(listAgentTasks("default", String(result.content.dag_id)).map(task => ({ title: task.title, status: task.status, results: listAgentResults(task.task_id).map(result => ({ code: result.error_code, summary: result.summary })) }))));
    assert.equal(researchRuns, 4);
    assert.equal(synthesisRuns, 1);
  } finally { configureAgentDagExecutionHandler(null); }
});
}

test("untouched legacy bootstrap upgrades in discovery but pinned versions and user policies stay unchanged", async () => {
  const { session, binding } = fixture();
  const oldVersion = getPublishedAgentVersion(binding.agent_id)!;
  oldVersion.tool_policy.allowed_tools = [];
  delete oldVersion.metadata.bootstrap_tool_policy;
  getJsonStorageBackend().writeJson(path.join(AGENT_VERSIONS_DIR, binding.agent_id, "1.json"), oldVersion);
  const pinned = createAgentBindingSnapshot({ agentId: binding.agent_id, agentVersion: 1 });
  assert.deepEqual(pinned.tool_policy.allowed_tools, []);
  const catalog = await executeConversationTool({ session, call: { id: "list", name: "agent_list", arguments: {} } });
  assert.equal(catalog.is_error, false, JSON.stringify(catalog.content));
  const entry = (catalog.content.agents as Array<{ version: number; allowed_tools: string[] }>)[0]!;
  assert.equal(entry.version, 2);
  assert.ok(entry.allowed_tools.includes("web_fetch"));
  const upgraded = createAgentBindingSnapshot({ agentId: binding.agent_id });
  assert.equal(upgraded.agent_version, 2);
  assert.ok(upgraded.tool_policy.allowed_tools.includes("web_fetch"));
  assert.equal(createAgentBindingSnapshot({ agentId: binding.agent_id }).agent_version, 2);
  assert.deepEqual(createAgentBindingSnapshot({ agentId: binding.agent_id, agentVersion: 1 }).tool_policy.allowed_tools, []);
  upsertAgentDefinition({ agentId: binding.agent_id, name: "User restricted", version: {
    ...getPublishedAgentVersion(binding.agent_id)!, tool_policy: { allowed_tools: [], denied_tools: ["web_search"], max_tool_rounds: 4 },
  } });
  const restricted = createAgentBindingSnapshot({ agentId: binding.agent_id });
  assert.deepEqual(restricted.tool_policy.allowed_tools, []);
  assert.deepEqual(restricted.tool_policy.denied_tools, ["web_search"]);
});

test("provider-only four-city delegation passes web tools to all research tasks", async () => {
  const { session, binding } = fixture();
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => ({ queued: true }));
  try {
    const result = await executeConversationTool({ session, call: { id: "batch", name: "delegate_batch", arguments: batch(binding.agent_id) } });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    const tasks = listAgentTasks("default", String(result.content.dag_id));
    assert.equal(tasks.length, 5);
    for (const task of tasks.filter(t => t.title !== "Summary")) {
      assert.ok(task.permission_ceiling.allowed_tools.includes("web_search"));
      assert.ok(task.permission_ceiling.allowed_tools.includes("web_fetch"));
    }
    assert.deepEqual(tasks.find(t => t.title === "Summary")!.permission_ceiling.allowed_tools, []);
  } finally { configureAgentDagExecutionHandler(null); }
});

for (const scenario of ["empty-agent", "search-only", "explicit-empty", "denied-tools", "parent-denied", "parent-restricted", "unavailable-plugin"] as const) {
  test(`research delegation rejects ${scenario} before dispatching any sibling`, async () => {
    const { session, binding } = fixture();
    const version = getPublishedAgentVersion(binding.agent_id)!;
    const agent = upsertAgentDefinition({ agentId: "restricted-worker", name: "Restricted", version: {
      ...version, role: "worker", tool_policy: { allowed_tools: scenario === "empty-agent" ? [] : scenario === "search-only" ? ["web_search"] : ["web_search", "web_fetch"], denied_tools: scenario === "denied-tools" ? ["web_search", "web_fetch"] : [], max_tool_rounds: 4 },
    } });
    if (scenario === "parent-denied") {
      session.metadata.agent_binding_snapshot = { ...binding, tool_policy: { ...binding.tool_policy, denied_tools: ["web_search", "web_fetch"] } };
    }
    if (scenario === "parent-restricted") {
      session.metadata.agent_binding_snapshot = { ...binding, tool_policy: { ...binding.tool_policy, allowed_tools: ["delegate_batch"] } };
    }
    if (scenario === "unavailable-plugin") getCapabilityRegistry().clear();
    let starts = 0;
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(async () => { starts++; return { queued: true }; });
    try {
      const result = await executeConversationTool({ session, call: { id: scenario, name: "delegate_batch", arguments: batch(agent.definition.agent_id, scenario === "explicit-empty" ? [] : undefined) } });
      assert.equal(result.is_error, true);
      assert.equal(result.content.code, "agent_capability_gap");
      assert.match(String(result.content.message), /web/i);
      assert.equal(starts, 0);
      assert.deepEqual(listAgentDags("default", session.session_id), []);
    } finally { configureAgentDagExecutionHandler(null); }
  });
}

for (const entrypoint of ["delegate_task", "dag_propose"] as const) {
  test(`${entrypoint} rejects missing research capabilities before creating work`, async () => {
    const { session, binding } = fixture();
    const agent = upsertAgentDefinition({ agentId: "no-web", name: "No web", version: {
      ...getPublishedAgentVersion(binding.agent_id)!, role: "worker",
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    } });
    session.current_goal = entrypoint === "dag_propose" ? "Create a DAG Workflow to research city spending." : "Research city spending.";
    saveSession(session);
    const node = { name: "Research", objective: "Research city spending using public sources.", agent_id: agent.definition.agent_id };
    const result = await executeConversationTool({ session, call: { id: entrypoint, name: entrypoint, arguments: entrypoint === "delegate_task"
      ? { ...node, idempotency_key: entrypoint }
      : { title: "City research", objective: node.objective, idempotency_key: entrypoint, nodes: [{ ...node, node_id: "research", kind: "agent_task", role: "worker", depends_on: [] }] },
    } });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "agent_capability_gap", JSON.stringify(result.content));
    assert.deepEqual(listAgentDags("default", session.session_id), []);
  });
}
