import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, getPublishedAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { configureAgentDagExecutionHandler, configureSubagentProvider, executeConversationTool } from "../src/conversation-tools.js";
import { listAgentDags, listAgentTasks, listAgentResults } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot } from "./helpers.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { AGENT_VERSIONS_DIR } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import path from "node:path";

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

test("a provider-only install automatically creates an Agent with research tools", () => {
  const { binding } = fixture();
  assert.ok(binding.tool_policy.allowed_tools.includes("web_search"));
  assert.ok(binding.tool_policy.allowed_tools.includes("web_fetch"));
  assert.ok(binding.tool_policy.allowed_tools.includes("delegate_batch"));
  assert.equal(binding.tool_policy.allowed_tools.includes("workspace_run_command"), false);
});

for (const backend of ["file-json", "sqlite"] as const) {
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
