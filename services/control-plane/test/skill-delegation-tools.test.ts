import assert from "node:assert/strict";
import test from "node:test";

import { resetTestRoot, startTestServer } from "./helpers.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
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

test("web-only specialist preserves web tools when workspace wording rejects artifact-code activation", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
  getSkillHost().discover();
  const connection = setupAgent({ agentId: "web-only-specialist", role: "specialist", tools: ["web_search", "web_fetch"] });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "skill-delegation-model", agent_id: "web-only-specialist" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Runtime capabilities say Workspace write disabled. Use web_search to find the official Guangzhou wage release." } });
  const requests: unknown[] = [];
  const executed: string[] = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session,
    messages: listSessionMessages(session.session_id),
    allowedToolNames: ["web_search", "web_fetch"],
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

test("skill_load retains delegate_batch only when the caller ceiling permits it", async () => {
  resetTestRoot();
  getSkillHost().discover();
  const connection = setupAgent({ agentId: "delegating-orchestrator", role: "orchestrator", tools: ["skill_load", "delegate_batch"] });
  for (const allowedToolNames of [["skill_load", "delegate_batch"], ["skill_load"]]) {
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
            ? { role: "assistant", content: "", tool_calls: [{ id: "batch", type: "function", function: { name: "delegate_batch", arguments: "{\"tasks\":[]}" } }] }
            : { role: "assistant", content: "Done." };
        return Response.json({ model: "skill-delegation-model", choices: [{ message, finish_reason: round < 3 ? "tool_calls" : "stop" }] });
      },
      toolExecutor: async (input) => {
        if (input.call.name === "delegate_batch") {
          executed.push(input.call.name);
          return { tool_call_id: input.call.id, tool_name: input.call.name, action_id: "batch-action", is_error: false, content: { ok: true } };
        }
        return executeConversationTool(input);
      },
    });
    assert.equal(toolNames(requests[1]).includes("delegate_batch"), allowedToolNames.includes("delegate_batch"));
    assert.equal(executed.length, allowedToolNames.includes("delegate_batch") ? 1 : 0);
    assert.equal(reply.text, "Done.");
  }
});
