import assert from "node:assert/strict";
import test from "node:test";

import { resetTestRoot, startTestServer } from "./helpers.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, listAgentResults } from "../src/agent-orchestration-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { getSkillHost } from "../src/skill-host.js";

function setupAgent(input: { agentId: string; role: "specialist" | "orchestrator"; tools: string[] }) {
  const connection = upsertProviderConnection({
    connection_id: "skill-delegation-provider", name: "Skill delegation fixture", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://skill-delegation.example", models: ["skill-delegation-model"], default_model: "skill-delegation-model", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "skill-delegation-model" });
  upsertAgentDefinition({
    agentId: input.agentId,
    name: input.agentId,
    createdBy: "test",
    version: {
      role: input.role,
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "skill-delegation-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: input.tools, denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return connection;
}

function toolNames(body: unknown): string[] {
  const request = body as { tools?: Array<{ name?: string; function?: { name?: string } }> };
  return (request.tools || []).flatMap((tool) => typeof (tool.function?.name || tool.name) === "string" ? [tool.function?.name || tool.name!] : []);
}

for (const role of ["specialist", "orchestrator"] as const) {
for (const workspaceTools of [[], ["workspace_list", "workspace_read_text"]]) {
test(`${role} preserves web tools with ${workspaceTools.length ? "mixed read-only" : "no"} workspace tools`, async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
  getSkillHost().discover();
  const allowedToolNames = ["web_search", "web_fetch", ...workspaceTools];
  const connection = setupAgent({ agentId: "web-only-specialist", role, tools: allowedToolNames });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "skill-delegation-model", agent_id: "web-only-specialist" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Runtime capabilities say Workspace write disabled. Use web_search to find the official Guangzhou wage release." } });
  const requests: unknown[] = [];
  const executed: string[] = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session,
    messages: listSessionMessages(session.session_id),
    allowedToolNames,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body || "{}")));
      round += 1;
      return Response.json({ model: "skill-delegation-model", choices: [{ message: round === 1
        ? { role: "assistant", content: "", tool_calls: [{ id: "search", type: "function", function: { name: "web_search", arguments: "{\"query\":\"广州市统计局 2024 平均工资\"}" } }] }
        : { role: "assistant", content: "Official source checked." }, finish_reason: round === 1 ? "tool_calls" : "stop" }] });
    },
    toolExecutor: async ({ call }) => {
      executed.push(call.name);
      return { tool_call_id: call.id, tool_name: call.name, action_id: "web-action", is_error: false, content: { ok: true, results: [] } };
    },
  });
  assert.equal((reply.evidence.projected_tool_names || []).includes("web_search"), true);
  assert.equal((reply.evidence.projected_tool_names || []).includes("web_fetch"), true);
  assert.equal(requests.some((request) => toolNames(request).includes("web_search")), true);
  assert.deepEqual(executed, ["web_search"]);
  assert.equal(reply.evidence.active_skills?.some((skill) => skill.skill_id === "artifact-code"), false);
  } finally {
    await server.close();
  }
});
}
}

for (const controlTool of ["delegate_batch", "provider_model_search", "agent_provision"]) {
test(`skill_load retains ${controlTool} only when the caller ceiling permits it`, async () => {
  resetTestRoot();
  getSkillHost().discover();
  const connection = setupAgent({ agentId: "delegating-orchestrator", role: "orchestrator", tools: ["skill_load", controlTool] });
  for (const allowedToolNames of [["skill_load", controlTool], ["skill_load"]]) {
    const session = createSession({ provider_connection_id: connection.connection_id, model: "skill-delegation-model", agent_id: "delegating-orchestrator" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Use artifact-code, then coordinate the research work." } });
    const requests: unknown[] = [];
    const executed: string[] = [];
    let round = 0;
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      allowedToolNames,
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body || "{}")));
        round += 1;
        const message = round === 1
          ? { role: "assistant", content: "", tool_calls: [{ id: "load", type: "function", function: { name: "skill_load", arguments: "{\"skill_id\":\"artifact-code\"}" } }] }
          : round === 2
            ? { role: "assistant", content: "", tool_calls: [{ id: "control", type: "function", function: { name: controlTool, arguments: "{}" } }] }
            : { role: "assistant", content: "Done." };
        return Response.json({ model: "skill-delegation-model", choices: [{ message, finish_reason: round < 3 ? "tool_calls" : "stop" }] });
      },
      toolExecutor: async (input) => {
        if (input.call.name === controlTool) {
          executed.push(input.call.name);
          return { tool_call_id: input.call.id, tool_name: input.call.name, action_id: "batch-action", is_error: false, content: { ok: true } };
        }
        return executeConversationTool(input);
      },
    });
    assert.equal(toolNames(requests[1]).includes(controlTool), allowedToolNames.includes(controlTool));
    assert.equal(executed.length, allowedToolNames.includes(controlTool) ? 1 : 0);
    assert.equal(reply.text, "Done.");
  }
});
}

test("four-city DAG retains web access through the actual provider loop and reaches synthesis", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    getSkillHost().discover();
    const tools = ["web_search", "web_fetch", "workspace_list", "workspace_read_text"];
    const connection = setupAgent({ agentId: "city-research", role: "orchestrator", tools });
    const binding = createAgentBindingSnapshot({ agentId: "city-research" });
    const parent = createSession({ title: "Four-city research", provider_connection_id: connection.connection_id, model: binding.model, agent_id: binding.agent_id });
    const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "mixed-tools-research", title: "Four cities", objective: "Research four cities and combine the evidence.", orchestratorBinding: binding, createdBy: "test" });
    const cities = ["广州", "深圳", "上海", "北京"];
    const nodes = cities.map((city) => addAgentDagTask({ dag, name: city, objective: `只调研【${city}】学前教育投入，提供公开来源和 URL。`, binding, allowedTools: tools, idempotencyKey: city }));
    addAgentDagTask({ dag, name: "Summary", objective: "Combine the four upstream city findings as text.", binding, allowedTools: [], dependsOn: nodes.map(({ node }) => node.node_id), idempotencyKey: "summary" });
    const executed: string[] = [];
    const childSessions: string[] = [];
    let summaryRan = false;
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      assert.ok(input.content);
      const taskContent = input.content;
      const session = getSession(input.sessionId)!;
      childSessions.push(session.session_id);
      createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: input.content } });
      const city = cities.find((name) => taskContent.includes(`只调研【${name}】`));
      let round = 0;
      const reply = await generateProviderConversationReply({
        session, messages: listSessionMessages(session.session_id), allowedToolNames: input.allowedToolNames,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body || "{}"));
          round++;
          if (city) {
            assert.ok(toolNames(body).includes("web_search"), `${city} must receive web_search despite workspace wording`);
            assert.ok(toolNames(body).includes("web_fetch"), `${city} must receive web_fetch despite workspace wording`);
          } else {
            assert.equal(executed.length, 8, "synthesis must wait for search and fetch from all four cities");
            for (const name of cities) assert.ok(taskContent.includes(`CITY_RECEIPT_${name}`));
            summaryRan = true;
          }
          const name = round === 1 ? "web_search" : "web_fetch";
          const call = city && round <= 2 ? { id: `${city}-${name}`, type: "function", function: { name, arguments: JSON.stringify(name === "web_search" ? { query: `${city} 学前教育投入` } : { url: `https://fixture.example/${encodeURIComponent(city)}` }) } } : null;
          return Response.json({ model: binding.model, choices: [{ message: { role: "assistant", content: call ? null : city ? `CITY_RECEIPT_${city}: verified education spending from the supplied source.` : "Four-city synthesis complete.", ...(call ? { tool_calls: [call] } : {}) }, finish_reason: call ? "tool_calls" : "stop" }] });
        },
        toolExecutor: async ({ call }) => {
          executed.push(`${city}:${call.name}`);
          const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: call.id, toolName: call.name, arguments: call.arguments, riskLevel: "T0", executor: "control-plane" });
          const content = call.name === "web_search" ? { ok: true, results: [{ title: `${city} source`, url: `https://fixture.example/${encodeURIComponent(city!)}` }] } : { ok: true, url: `https://fixture.example/${encodeURIComponent(city!)}`, title: `${city} source`, content: `CITY_RECEIPT_${city}: This isolated fixture contains readable education spending evidence for the assigned city, with provenance and a source year.` };
          completeConversationAction({ action, result: content });
          return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: false, content };
        },
      });
      return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: reply.text } }), providerEvidence: reply.evidence };
    } });
    const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(result.status, "completed");
    assert.ok(getAgentDag("default", dag.dag_id)!.nodes.every((node) => node.status === "completed"));
    assert.equal(summaryRan, true);
    assert.equal(childSessions.length, 5, "no failed-node retry should be needed");
    assert.equal(executed.length, 8);
    for (const { task } of nodes) assert.ok(listAgentResults(task.task_id).some((result) => result.status === "completed" && result.evidence_refs?.length === 2));
    for (const id of childSessions) assert.equal(getSkillHost().listInvocations("default", id).some((skill) => skill.skill_id === "artifact-code"), false);
  } finally { await server.close(); }
});
