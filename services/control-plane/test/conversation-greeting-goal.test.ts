import assert from "node:assert/strict";
import test from "node:test";
import { listConversationActions } from "../src/conversation-action-store.js";
import { getSession } from "../src/session-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const providerFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body || "{}"));
  const content = "Hello. I can help with your question.";
  return body.stream
    ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    : new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { headers: { "content-type": "application/json" } });
};

for (const transport of ["http", "stream"] as const) {
  test(`${transport}: greeting then substantive request updates the task brief without inventing workspace review`, async () => {
    resetTestRoot();
    upsertProviderConnection({
      connection_id: "greeting-provider", name: "Greeting fixture", agent_runtime: "codex", provider: "openai-compatible",
      protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
      credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "test-key", status: "active", metadata: {},
    });
    recordProviderConnectionVerification("greeting-provider", {
      status: "verified", tested_at: new Date().toISOString(), model: "fixture-model", detail: "fixture", duration_ms: 0,
      capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
    });
    const server = await startTestServer({ conversation: { fetchImpl: providerFetch } });
    try {
      for (const explicitTitle of [undefined, "My named conversation", "hi"]) {
        const created = await postJson(`${server.baseUrl}/api/sessions`, {
          initial_message: "hi", ...(explicitTitle ? { title: explicitTitle } : {}),
          provider_connection_id: "greeting-provider", model: "fixture-model",
        });
        assert.equal(created.status, 201);
        const sessionId = created.body.session.session_id;
        const send = async (content: string) => {
          if (transport === "stream") await server.app.locals.streamConversationTurn({ sessionId, content, onDelta: () => {} });
          else assert.equal((await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, { content })).status, 201);
        };
        const greeting = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
        assert.equal(greeting.body.workspace_change_set, null);
        assert.equal(listConversationActions(sessionId).length, 0);
        await send("hello!");
        assert.equal(getSession(sessionId)?.current_goal, "hi");
        const goal = explicitTitle === "hi" ? "现在广州天气如何？" : "我想你帮我调研下广州，深圳，北京，上海这四个城市的程序员收入情况";
        await send(goal);
        const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
        assert.equal(detail.body.session.current_goal, goal);
        assert.equal(detail.body.session.metadata.working_goal, goal);
        assert.equal(detail.body.session.title, explicitTitle || goal);
        assert.equal(detail.body.mission_spec_contract.objective, goal);
        assert.equal(detail.body.mission_spec_contract.sourceBrief, goal);
        assert.equal(detail.body.workspace_change_set, null);
        assert.equal(listConversationActions(sessionId).length, 0);
        await send("Can you explain that more?");
        assert.equal(getSession(sessionId)?.current_goal, goal);
        assert.equal(getSession(sessionId)?.title, explicitTitle || goal);
      }
    } finally {
      await server.close();
    }
  });
}
