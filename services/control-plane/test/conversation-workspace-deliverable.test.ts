import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { completeConversationAction, createConversationAction, saveConversationAction } from "../src/conversation-action-store.js";
import { applyConversationWorkspaceOperations, getConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { verifiedWorkspaceFile, workspaceFilePublication } from "../src/conversation-file-generation.js";
import type { ConversationProviderEvidence } from "../src/conversation-provider.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const request = { outputFormat: "text" as const, outputName: "preview-report.md", sourceAttachmentId: "", userInstruction: "Create outputs/preview-report.md" };
const markdown = "# Readable results\n\nA useful report is available for preview.\n";

function bind(sessionId: string, root: string) {
  registerWorkspaceBinding({ workspaceId: "default", sessionId, desktopInstanceId: "fixture-desktop", capabilityId: "fixture-capability",
    rootPath: root, access: "sandbox-write", scope: "session" });
}

test("workspace delivery verifies requested path, current successful receipt, real content and reuses one Change Set", () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-file-receipt-"));
  try {
    const session = createSession({ initial_message: request.userInstruction });
    bind(session.session_id, root);
    const operations = [{ kind: "write" as const, path: "outputs/preview-report.md", content: "\uFEFF" + markdown },
      { kind: "write" as const, path: "outputs/second-report.md", content: markdown }];
    const result = applyConversationWorkspaceOperations({ session, operations, idempotencyKey: "file-receipt" });
    const action = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "write-file", toolName: "workspace_apply_operations", arguments: { operations }, riskLevel: "T2" }), result });
    const evidence = { completion_contract: { status: "satisfied", reason: "done", successful_action_ids: [action.action_id], failed_action_ids: [] } } as unknown as ConversationProviderEvidence;
    const verified = verifiedWorkspaceFile(session, request, evidence);
    assert.ok(verified);
    assert.equal(verified.content, "\uFEFF" + markdown, "preserve UTF-8 BOM for hash verification");
    assert.equal(verifiedWorkspaceFile(session, { ...request, userInstruction: "Create other/preview-report.md" }, evidence), null);
    assert.equal(verifiedWorkspaceFile(session, { ...request, outputName: "missing.md", userInstruction: "Create missing.md" }, evidence), null);
    assert.equal(verifiedWorkspaceFile(session, request, { ...evidence, completion_contract: { ...evidence.completion_contract, successful_action_ids: [] } }), null);
    saveConversationAction({ ...action, status: "failed" });
    assert.equal(verifiedWorkspaceFile(session, request, evidence), null);
    saveConversationAction({ ...action, result: { ...result, transaction_id: "other-transaction" } });
    assert.equal(verifiedWorkspaceFile(session, request, evidence), null);
    saveConversationAction(action);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    const target = path.join(transaction.sandbox_root, "outputs/preview-report.md");
    fs.writeFileSync(target, "tampered");
    assert.equal(verifiedWorkspaceFile(session, request, evidence), null);
    fs.unlinkSync(target);
    assert.equal(verifiedWorkspaceFile(session, request, evidence), null);
    fs.writeFileSync(target, verified.content, "utf8");
    const secondFile = verifiedWorkspaceFile(session, { ...request, outputName: "second-report.md", userInstruction: "Create outputs/second-report.md" }, evidence);
    assert.ok(secondFile);
    const first = workspaceFilePublication(session, verified);
    const second = workspaceFilePublication(session, secondFile);
    assert.equal(first.staged.change_set_id, second.staged.change_set_id, "all verified batch outputs share one finalized transaction");
    const replay = workspaceFilePublication(session, verified);
    assert.equal(first.staged.change_set_id, replay.staged.change_set_id);
    assert.equal(first.staged.pending_relative_path, "outputs/preview-report.md");
    assert.equal(fs.existsSync(path.join(root, "outputs/preview-report.md")), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const transport of ["http", "stream"] as const) {
  for (const resolution of ["apply", "reject"] as const) {
    test(`${transport}: tool-written text completes without duplicate staging and ${resolution} settles its review`, async () => {
      resetTestRoot();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-file-completion-"));
      const provider = upsertProviderConnection({ connection_id: "file-receipt-provider", name: "File receipt fixture", agent_runtime: "codex",
        provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture-model"], default_model: "fixture-model",
        credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "test-key", status: "active", metadata: {} });
      recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "fixture-model",
        detail: "fixture", duration_ms: 0, capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
      let writes = 0;
      const providerFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        const system = body.messages.filter((item: { role: string }) => item.role === "system").map((item: { content: string }) => item.content).join("\n");
        const name = /Output file name:\s*([^\n]+)/u.exec(system)?.[1]?.trim().replace(/\.$/u, "") || "preview-report.md";
        const target = `outputs/${name}`;
        const wrote = body.messages.some((item: { role: string; content: string }) => item.role === "tool" && item.content.includes(target));
        const tool = wrote ? null : { id: `write-${name}`, type: "function", function: { name: "workspace_apply_operations", arguments: JSON.stringify({ idempotency_key: `write-${name}`, operations: [{ kind: "write", path: target, content: markdown }] }) } };
        if (tool) writes += 1;
        const content = `Generated ${target}. The report is ready to preview.`;
        if (body.stream) {
          const chunks = [
            { choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, ...tool }] } : { content }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 12, completion_tokens: 12 } },
          ];
          return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: tool ? null : content, ...(tool ? { tool_calls: [tool] } : {}) }, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 12, completion_tokens: 12 } }), { headers: { "content-type": "application/json" } });
      };
      const server = await startTestServer({ conversation: { fetchImpl: providerFetch }, desktopBridgeToken: "fixture-review-secret" });
      try {
        const created = await postJson(`${server.baseUrl}/api/sessions`, { provider_connection_id: provider.connection_id, model: "fixture-model", defer_conversation_reply: true });
        const sessionId = created.body.session.session_id;
        bind(sessionId, root);
        const content = "Create a short Markdown report named outputs/preview-report.md about readable results.";
        if (transport === "stream") await server.app.locals.streamConversationTurn({ sessionId, content, onDelta: () => {} });
        else assert.equal((await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, { content })).status, 201);
        const detail = (await getJson(`${server.baseUrl}/api/sessions/${sessionId}`)).body;
        const outputs = listSessionAttachments(sessionId).filter((item: { kind: string }) => item.kind === "generated_output");
        assert.equal(outputs.length, 1, JSON.stringify(detail.messages.map((item: { content: unknown }) => item.content)));
        assert.equal(writes, 1, "successful tool receipts must not trigger semantic retries");
        assert.equal(detail.workspace_change_sets.length, 1);
        assert.equal(detail.workspace_change_set.origin, "conversation");
        assert.equal(detail.workspace_change_set.changes.length, outputs.length);
        assert.deepEqual(detail.session.metadata.missing_artifact_names, []);
        assert.equal(detail.task_checkpoint.reason, "waiting_approval");
        assert.equal(detail.task_checkpoint.status, "waiting_human");
        for (const output of outputs) {
          assert.equal(output.metadata.pending_change_set_id, detail.workspace_change_set.change_set_id);
          assert.equal(output.metadata.generated_text_content, markdown);
          assert.doesNotMatch(output.name, /_v\d/);
        }
        const text = detail.messages.map((item: { content: { text?: string } }) => item.content.text || "").join("\n");
        assert.doesNotMatch(text, /repeatedly returned explanatory|remains incomplete|retry file generation/);
        assert.equal(fs.existsSync(path.join(root, "outputs/preview-report.md")), false);
        const changeSetId = detail.workspace_change_set.change_set_id;
        const result = resolution === "apply"
          ? await postJson(`${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSetId}/apply`,
            { desktop_instance_id: "fixture-desktop", capability_id: "fixture-capability" }, { authorization: "Bearer fixture-review-secret" })
          : await postJson(`${server.baseUrl}/api/runtime/workspace-change-sets/${changeSetId}/reject`, {});
        assert.equal(result.status, 200, JSON.stringify(result.body));
        const settled = (await getJson(`${server.baseUrl}/api/sessions/${sessionId}`)).body;
        assert.equal(settled.session.status, "completed");
        assert.equal(settled.task_checkpoint.status, "completed");
        assert.deepEqual(settled.session.metadata.pending_artifact_review_names, []);
        const attachment = listSessionAttachments(sessionId).find((item) => item.kind === "generated_output")!;
        const card = settled.messages.find((item: { kind: string }) => item.kind === "artifact_card").content;
        assert.equal(attachment.metadata.publication_status, resolution === "apply" ? "published" : "rejected");
        assert.equal(card.pending_change_set_id, null);
        assert.equal(card[resolution === "apply" ? "applied_change_set_id" : "rejected_change_set_id"], changeSetId);
        assert.equal(fs.existsSync(path.join(root, "outputs/preview-report.md")), resolution === "apply");
      } finally { await server.close(); fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
}
