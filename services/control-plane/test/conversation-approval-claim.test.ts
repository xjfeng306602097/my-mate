import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

for (const streaming of [false, true]) {
  test(`approval guard distinguishes denied approval waits from real claims (${streaming ? "stream" : "HTTP"})`, async () => {
    resetTestRoot();
    upsertProviderConnection({
      connection_id: "approval-claim-fixture", name: "Approval claim fixture", agent_runtime: "codex",
      provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://fixture.example",
      models: ["fixture-model"], default_model: "fixture-model", credential_source: "managed",
      api_key: "test-only", status: "active", metadata: { test_fixture: true },
    });
    recordProviderConnectionVerification("approval-claim-fixture", {
      status: "verified", tested_at: new Date().toISOString(), model: "fixture-model", detail: "test", duration_ms: 0,
      capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
    });
    const cases: Array<[string, boolean]> = [
      ["你要的四路并行调研已经真正启动并在运行中（不是排队等待批准）。", false],
      ["无需等待授权，任务正在执行。", false],
      ["任务不再等待批准，已恢复执行。", false],
      ["The tasks are running, not waiting for your approval.", false],
      ["The tasks are no longer awaiting permission.", false],
      ["The task isn't waiting for permission.", false],
      ["The task is not waiting for approval, but once you approve I will execute the export.", true],
      ["无需等待授权；但你确认后我将执行导出。", true],
      ["正在等待批准。", true],
      ["I am waiting for your approval.", true],
      ["不是等待批准。但导出需要等待授权。", true],
      ["The research is not waiting for approval, but export is awaiting permission.", true],
      ["任务没有失败，正在等待授权。", true],
      ["Once you approve, I will execute the command.", true],
    ];
    for (const [content, rejects] of cases) {
      const session = createSession({ title: "Approval claim regression", provider_connection_id: "approval-claim-fixture", model: "fixture-model" });
      const fetchImpl: typeof fetch = async () => streaming
        ? new Response(`data: ${JSON.stringify({ model: "fixture-model", choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ model: "fixture-model", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
      const invoke = () => streaming
        ? streamProviderConversationReply({ session, messages: [], fetchImpl, toolsEnabled: false, onDelta: () => {} })
        : generateProviderConversationReply({ session, messages: [], fetchImpl, toolsEnabled: false });
      if (rejects) await assert.rejects(invoke, (error: unknown) => (error as { code?: string }).code === "conversation_invalid_approval_claim", content);
      else assert.equal((await invoke()).text, content);
    }
  });
}
