import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { getJson, postJson, resetTestRoot, startTestServer, providerInstructionText } from "./helpers.js";

test("file generation reuses its successful text_file_create receipt without another artifact", async () => {
  resetTestRoot();
  let providerCalls = 0;
  const content = "# Receipt report\n\nPersisted once.";
  const server = await startTestServer({ conversation: { fetchImpl: async (_url, init) => {
    providerCalls += 1;
    const body = JSON.parse(String(init?.body || "{}"));
    const finished = body.messages.some((message: { role: string }) => message.role === "tool");
    const delta = finished ? { content: "The file is ready." } : { tool_calls: [{ index: 0, id: "create-report", type: "function", function: {
      name: "text_file_create", arguments: JSON.stringify({ idempotency_key: "report-once", output_name: "report.md", content }),
    } }] };
    return new Response(`data: ${JSON.stringify({ model: "receipt-model", choices: [{ delta, finish_reason: finished ? "stop" : "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  try {
    const provider = upsertProviderConnection({ connection_id: "receipt-provider", name: "Receipt provider", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://provider.example", models: ["receipt-model"], default_model: "receipt-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-key", status: "active", metadata: {} });
    recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "receipt-model", detail: "fixture", duration_ms: 0, capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "Receipt regression", provider_connection_id: provider.connection_id, model: "receipt-model", defer_conversation_reply: true });
    const sessionId = String(created.body.session.session_id);
    const deltas: string[] = [];
    await server.app.locals.streamConversationTurn({ sessionId, content: "请生成 report.md 可下载文件。", providerConnectionId: provider.connection_id, model: "receipt-model", onDelta: (value: string) => { deltas.push(value); } });
    const artifacts = listSessionAttachments(sessionId).filter((item) => item.kind === "generated_output");
    assert.equal(providerCalls, 2);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]?.name, "report.md");
    assert.equal(artifacts[0]?.metadata?.generated_text_content, content);
    assert.match(deltas.join(""), /report\.md/);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "completed");
  } finally {
    await server.close();
  }
});

for (const secondFormat of ["xlsx", "pdf"] as const) {
  test(`streamed Markdown and ${secondFormat} preserve batch preparation and publication order`, async () => {
    resetTestRoot();
    let sessionId = "";
    const prepared: string[] = [];
    const workerOutputs: string[] = [];
    const providerFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      const system = providerInstructionText(body as Record<string, unknown>);
      const outputName = /Output file name:\s*([^\n]+)/u.exec(system)?.[1]?.trim().replace(/\.$/, "");
      assert.ok(outputName, "generation keeps its file contract");
      prepared.push(outputName);
      if (outputName.endsWith(".xlsx")) {
        assert.equal(listSessionAttachments(sessionId).filter((item) => item.kind === "generated_output").length, 0,
          "all text/spreadsheet generation finishes before publication closes a shared workspace transaction");
      }
      const content = outputName.endsWith(".xlsx")
        ? JSON.stringify({ sheet_name: "Report", columns: ["Item"], rows: [["Verified"]] })
        : "# Verified batch report\n\nA complete deliverable.";
      const text = `<my-mate-file name="${outputName}">${content}</my-mate-file>`;
      if (body.stream !== true) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
      return new Response([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 20 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const server = await startTestServer({
      desktopBridgeToken: "batch-review-token", conversation: { fetchImpl: providerFetch },
      artifactWorker: { run: async (input) => {
        workerOutputs.push(input.outputName);
        return { outputName: input.outputName, mimeType: "application/pdf", content: Buffer.from("%PDF-1.4\n%%EOF"), extractedText: input.content || "", previewPdf: null, sha256: "fixture-pdf-digest", workerVersion: "fixture", validation: { valid: true } };
      } },
    });
    try {
      const provider = upsertProviderConnection({ connection_id: "batch-provider", name: "Batch provider", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://provider.example", models: ["glm-5.2"], default_model: "glm-5.2", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-key", status: "active", metadata: {} });
      recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "glm-5.2", detail: "fixture", duration_ms: 0, capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
      const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "Batch report", provider_connection_id: provider.connection_id, model: "glm-5.2", defer_conversation_reply: true });
      sessionId = String(created.body.session.session_id);
      const deltas: string[] = [];
      await server.app.locals.streamConversationTurn({
        sessionId, content: `Create two files: report.md and ${secondFormat === "xlsx" ? "Excel" : "PDF"}, both about the same batch report.`, providerConnectionId: provider.connection_id, model: "glm-5.2", onDelta: (value: string) => { deltas.push(value); },
        onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id: string }) => {
          const result = await postJson(`${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`, { status: "approved", capability_id: request.capability_id }, { authorization: "Bearer batch-review-token" });
          assert.equal(result.status, 200);
        },
      });
      assert.deepEqual(prepared.map((name) => path.extname(name)), [".md", `.${secondFormat}`]);
      assert.equal(workerOutputs.length, secondFormat === "pdf" ? 1 : 0);
      const artifacts = listSessionAttachments(sessionId).filter((item) => item.kind === "generated_output");
      assert.deepEqual(artifacts.map((item) => path.extname(item.name)), [".md", `.${secondFormat}`]);
      assert.equal(deltas.length, 2);
      assert.match(deltas[0] || "", /\.md/);
      assert.ok(deltas[1]?.includes(`.${secondFormat}`));
      const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
      assert.deepEqual(detail.body.session.metadata.missing_artifact_names, []);
    } finally {
      await server.close();
    }
  });
}
