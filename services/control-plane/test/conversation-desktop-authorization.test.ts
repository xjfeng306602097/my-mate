import assert from "node:assert/strict";
import test from "node:test";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { createSession, getSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

for (const code of ["desktop_client_required", "desktop_capability_timeout"]) {
  test(`direct PDF preflight: ${code} persists a waiting checkpoint instead of a running Task`, async () => {
    resetTestRoot();
    const connection = upsertProviderConnection({ connection_id: "desktop-preflight", name: "Fixture", agent_runtime: "codex", provider: "deepseek",
      protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["deepseek-flash"], default_model: "deepseek-flash",
      credential_source: "managed", api_key: "fixture-key", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "deepseek-flash" });
    const session = createSession({ initial_message: "生成中文 PDF report.pdf", provider_connection_id: connection.connection_id, model: "deepseek-flash" });
    let authorizations = 0;
    const server = await startTestServer({
      conversation: { fetchImpl: async () => { throw new Error("Provider must not run before authorization"); } },
      artifactWorker: { preflight: async () => {}, run: async () => { throw new Error("Worker must not run before authorization"); } },
    });
    try {
      const result = await server.app.locals.streamConversationTurn({ sessionId: session.session_id, content: "生成中文 PDF report.pdf",
        onDelta: () => {}, onDesktopCapability: async () => {
          authorizations += 1;
          throw Object.assign(new Error("Open My Mate Desktop and explicitly retry authorization; no action executed."), { code });
        } });
      assert.equal(authorizations, 1);
      assert.equal(getSession(session.session_id)?.status, "waiting_human");
      assert.match(result.assistantMessage.content.text, /My Mate Desktop/u);
      assert.doesNotMatch(result.assistantMessage.content.text, /模型连接失败|Model connection failed/u);
      const { getLatestTaskCheckpoint } = await import("../src/task-checkpoint-store.js");
      const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
      assert.equal(checkpoint.status, "waiting_human");
      assert.equal(checkpoint.reason, "waiting_approval");
      assert.equal(checkpoint.auto_resume_eligible, false);
      assert.equal(checkpoint.last_error_code, code);
    } finally { await server.close(); }
  });
}

for (const mode of ["generate", "stream"] as const) {
  for (const code of ["desktop_client_required", "desktop_capability_timeout", "desktop_approval_unattested", "workspace_write_not_authorized"]) {
    test(`${mode}: ${code} pauses after one tool attempt without asking the model to retry`, async () => {
      resetTestRoot();
      const model = "deepseek-flash";
      const connection = upsertProviderConnection({ connection_id: "desktop-boundary", name: "Fixture", agent_runtime: "codex", provider: "deepseek",
        protocol: "openai-compatible", base_url: "https://fixture.invalid", models: [model], default_model: model,
        credential_source: "managed", api_key: "fixture-key", status: "active", metadata: {} });
      recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model });
      const session = createSession({ initial_message: "生成中文 PDF 报告", provider_connection_id: connection.connection_id, model });
      let requests = 0;
      let executions = 0;
      const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({
        session, messages: listSessionMessages(session.session_id), allowedToolNames: ["pdf_create"], onDelta: () => {},
        fetchImpl: async () => {
          requests += 1;
          assert.equal(requests, 1, "authorization failure must not enter another model round");
          const call = { id: "pdf-1", type: "function", function: { name: "pdf_create", arguments: JSON.stringify({ idempotency_key: "pdf-1", output_name: "report.pdf", title: "Report", content_markdown: "# Report" }) } };
          return mode === "stream"
            ? new Response(`data: ${JSON.stringify({ model, choices: [{ delta: { tool_calls: [{ ...call, index: 0 }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
            : Response.json({ model, choices: [{ message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] });
        },
        toolExecutor: async ({ call }) => {
          executions += 1;
          return { tool_call_id: call.id, tool_name: call.name, action_id: "denied-pdf", is_error: true, content: { ok: false, code, message: "Desktop authorization required." } };
        },
      });
      assert.equal(requests, 1);
      assert.equal(executions, 1);
      assert.equal(reply.evidence.completion_contract.status, "blocked");
      assert.equal(reply.evidence.completion_contract.auto_resume_eligible, false);
      assert.match(reply.text, /My Mate Desktop/u);
    });
  }
}

test("the full turn keeps Desktop authorization ahead of a PDF progress promise", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "desktop-turn", name: "Fixture", agent_runtime: "codex", provider: "deepseek",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["deepseek-flash"], default_model: "deepseek-flash",
    credential_source: "managed", api_key: "fixture-key", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "deepseek-flash" });
  const session = createSession({ initial_message: "请汇总本轮结果。", provider_connection_id: connection.connection_id, model: "deepseek-flash" });
  let round = 0;
  const server = await startTestServer({ conversation: {
    fetchImpl: async () => { round += 1; return new Response(`data: ${JSON.stringify({ model: "deepseek-flash", choices: [{ delta: {
      content: "Now generating the PDF.", tool_calls: [{ index: 0, id: `pdf-${round}`, type: "function", function: { name: round === 1 ? "tool_search" : "pdf_create",
        arguments: JSON.stringify(round === 1 ? { query: "pdf_create" } : { idempotency_key: "pdf", output_name: "report.pdf", title: "Report", content_markdown: "# Report" }) } }],
    }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name,
      action_id: call.name === "tool_search" ? "catalog-search" : "denied-pdf", is_error: call.name !== "tool_search",
      content: call.name === "tool_search" ? { ok: true, matches: [{ name: "pdf_create" }] }
        : { ok: false, code: "desktop_client_required", message: "Open My Mate Desktop and explicitly retry authorization." } }),
  } });
  try {
    const result = await server.app.locals.streamConversationTurn({ sessionId: session.session_id, content: "请汇总本轮结果。",
      allowedToolNames: ["tool_search", "pdf_create"], onDelta: () => {} });
    assert.equal(round, 2);
    assert.equal(result.providerEvidence.completion_contract.status, "blocked");
    assert.match(result.providerEvidence.completion_contract.reason, /My Mate Desktop/u);
    assert.doesNotMatch(result.assistantMessage.content.text, /模型只返回了准备/u);
    const { getLatestTaskCheckpoint } = await import("../src/task-checkpoint-store.js");
    const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
    assert.equal(checkpoint.reason, "waiting_approval");
    assert.equal(checkpoint.auto_resume_eligible, false);
    assert.match(checkpoint.next_action!, /My Mate Desktop/u);
  } finally { await server.close(); }
});
