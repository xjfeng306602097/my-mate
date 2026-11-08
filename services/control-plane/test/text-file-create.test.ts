import assert from "node:assert/strict";
import test from "node:test";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { createSession, getSession } from "../src/session-store.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { AgentDagRunner, textArtifactContractIssues } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, listAgentResults } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";
import { verifiedTextArtifact } from "../src/conversation-file-generation.js";
import { generateProviderConversationReply, resolvesTruncatedToolCall } from "../src/conversation-provider.js";
import { checkpointResumeToolHistory } from "../src/app.js";
import { getConversationAction } from "../src/conversation-action-store.js";

test("text_file_create persists a downloadable UTF-8 artifact and replays without duplicates", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Generate a downloadable Markdown report", created_by: "test" });
  const call = { id: "text-file", name: "text_file_create", arguments: {
    idempotency_key: "report", output_name: "report.md", content: "# Report\n\nBeijing, Shanghai, Guangzhou.\n",
  } };
  const first = await executeConversationTool({ session, call });
  assert.equal(first.is_error, false, JSON.stringify(first));
  const replay = await executeConversationTool({ session, call: { ...call, id: "text-file-replay" } });
  assert.equal(replay.is_error, false);
  assert.equal(replay.content.artifact_id, first.content.artifact_id);
  assert.equal(listSessionAttachments(session.session_id).length, 1);
  const request = { outputFormat: "text" as const, outputName: "report.md", sourceAttachmentId: "", userInstruction: "Create report.md" };
  const evidence = { completion_contract: { status: "satisfied", successful_action_ids: [first.action_id], failed_action_ids: [] } } as never;
  assert.equal(verifiedTextArtifact(session, request, evidence)?.artifact_id, first.content.artifact_id);
  assert.equal(verifiedTextArtifact(session, { ...request, outputName: "other.md" }, evidence), null);
  assert.equal(verifiedTextArtifact(session, request, { completion_contract: { status: "satisfied", successful_action_ids: [], failed_action_ids: [] } } as never), null);
  const conflict = await executeConversationTool({ session, call: { ...call, id: "conflict", arguments: { ...call.arguments, content: "Different" } } });
  assert.equal(conflict.content.code, "idempotency_key_conflict");
  const server = await startTestServer();
  try {
    const downloaded = await fetch(`${server.baseUrl}${first.content.download_url}`);
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), call.arguments.content);
    assert.match(downloaded.headers.get("content-disposition") || "", /report.md/u);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(detail.status, 200);
  } finally {
    await server.close();
  }
});

test("text filenames use a portable regex without weakening path or control-character validation", () => {
  const definition = getConversationToolDefinitions("default", ["text_file_create"]).find(tool => tool.name === "text_file_create")!;
  const schema = definition.input_schema as { properties: { output_name: { pattern: string } } };
  const pattern = schema.properties.output_name.pattern;
  assert.doesNotMatch(pattern, /\\u[0-9a-f]{4}/iu);
  const expression = new RegExp(pattern, "u");
  for (const name of ["报告.md", "report.markdown", "notes.txt"]) assert.equal(expression.test(name), true, name);
  for (const name of ["../report.md", "C:report.md", "report\u0000.md", "report\n.md", "report.docx"]) {
    assert.equal(expression.test(name), false, name);
  }
});

test("Provider tool schema rejection is not classified as a retryable transport failure", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "schema-provider", name: "Schema fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["schema-model"], default_model: "schema-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "schema-model", duration_ms: 1, detail: "fixture" });
  const session = createSession({ initial_message: "Write a Markdown file.", provider_connection_id: connection.connection_id, model: "schema-model" });
  let calls = 0;
  await assert.rejects(generateProviderConversationReply({ session, messages: [], allowedToolNames: ["text_file_create"], fetchImpl: async () => {
    calls += 1;
    return Response.json({ error: { message: 'basispoints client tool "text_file_create": basispoints tool schema compilation failed (reason=invalid_regex)', type: "invalid_request_error" } }, { status: 400 });
  } }), (error: unknown) => (error as { code: string }).code === "conversation_provider_tool_schema_invalid");
  assert.equal(calls, 1);
});

test("text_file_create rejects invalid paths, binary extensions, missing keys, and empty content", async () => {
  resetTestRoot();
  const session = createSession({ title: "Invalid text files" });
  for (const argumentsValue of [
    { idempotency_key: "bad-path", output_name: "../report.md", content: "Text" },
    { idempotency_key: "bad-drive", output_name: "C:report.md", content: "Text" },
    { idempotency_key: "bad-control", output_name: "report\u0000.md", content: "Text" },
    { idempotency_key: "bad-newline", output_name: "report\n.md", content: "Text" },
    { idempotency_key: "bad-format", output_name: "report.docx", content: "Text" },
    { output_name: "report.md", content: "Text" },
    { idempotency_key: "empty", output_name: "report.md", content: "  " },
  ]) {
    const result = await executeConversationTool({ session, call: { id: "invalid", name: "text_file_create", arguments: argumentsValue } });
    assert.equal(result.is_error, true);
  }
  assert.deepEqual(listSessionAttachments(session.session_id), []);
});

test("a corrected truncated file call requires the same target and a durable successful receipt", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Create report.md", created_by: "test" });
  const previous = { id: "truncated", name: "text_file_create", arguments: { idempotency_key: "report", output_name: "report.md", content: "# Par" } };
  const call = { ...previous, id: "complete", arguments: { ...previous.arguments, content: "# Complete report\n\nVerified content." } };
  const result = await executeConversationTool({ session, call });
  assert.equal(result.is_error, false);
  assert.equal(resolvesTruncatedToolCall(session.session_id, previous, call, result), true);
  assert.equal(resolvesTruncatedToolCall(session.session_id, { ...previous, arguments: { ...previous.arguments, output_name: "other.md" } }, call, result), false);
  assert.equal(resolvesTruncatedToolCall(session.session_id, { ...previous, arguments: { ...previous.arguments, idempotency_key: "unexecuted-key" } }, call, result), true);
  assert.equal(resolvesTruncatedToolCall("unrelated-session", previous, call, result), false);
  assert.equal(resolvesTruncatedToolCall(session.session_id, previous, call, { ...result, action_id: "invented" }), false);
  assert.equal(resolvesTruncatedToolCall(session.session_id, previous, call, { ...result, is_error: true }), false);
});

test("a resumed file turn carries its durable write receipt without requiring another file creation", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "resume-file-provider", name: "Resume Fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["resume-file-model"], default_model: "resume-file-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "resume-file-model", duration_ms: 1, detail: "fixture" });
  const session = createSession({ initial_message: "Create report.md", provider_connection_id: connection.connection_id, model: "resume-file-model" });
  const receipt = await executeConversationTool({ session, call: { id: "file", name: "text_file_create", arguments: {
    idempotency_key: "persist-once", output_name: "report.md", content: "# Complete report\n\nSaved before the interruption.",
  } } });
  assert.equal(receipt.is_error, false);
  const action = getConversationAction(session.session_id, receipt.action_id)!;
  for (const requiredToolName of [undefined, "text_file_create"]) {
    const reply = await generateProviderConversationReply({ session,
      messages: [{ message_id: "source", session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue the original file task." } } as never],
      resumeToolHistory: checkpointResumeToolHistory([action]), allowedToolNames: ["text_file_create"], requiredToolName,
      fetchImpl: async (_url, request) => {
        const body = JSON.parse(String(request?.body));
        assert.ok(JSON.stringify(body.messages).includes(String(receipt.content.artifact_id)));
        assert.notEqual(body.tool_choice?.function?.name, "text_file_create");
        return Response.json({ model: "resume-file-model", choices: [{ message: { role: "assistant", content: "The saved report is ready." }, finish_reason: "stop" }] });
      },
    });
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.ok(reply.evidence.completion_contract.successful_action_ids.includes(receipt.action_id));
    assert.equal(verifiedTextArtifact(session, { outputFormat: "text", outputName: "report.md", sourceAttachmentId: "", userInstruction: "Create report.md" }, reply.evidence)?.artifact_id, receipt.content.artifact_id);
  }
  assert.equal(listSessionAttachments(session.session_id).length, 1);
});

for (const createFile of [false, true]) {
  test(`downloadable Markdown node cannot complete with prose alone: createFile=${createFile}`, async () => {
    resetTestRoot();
    const connection = upsertProviderConnection({ connection_id: "text-provider", name: "Fixture", agent_runtime: "glm", provider: "glm",
      protocol: "openai-compatible", base_url: "https://provider.example", models: ["fixture"], default_model: "fixture",
      api_key: "fixture-key", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
    for (const [agentId, role] of [["text-main", "orchestrator"], ["text-worker", "worker"]] as const) {
      upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: {
        role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
        tool_policy: { allowed_tools: ["text_file_create"], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      } });
    }
    const session = createSession({ title: "Downloadable Markdown", provider_connection_id: connection.connection_id, model: "fixture" });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "text-dag", title: "Report",
      objective: "Deliver a downloadable Markdown report", orchestratorBinding: createAgentBindingSnapshot({ agentId: "text-main" }), createdBy: "test" });
    const { task } = addAgentDagTask({ dag, name: "Synthesis", objective: "Generate a downloadable Markdown file.",
      binding: createAgentBindingSnapshot({ agentId: "text-worker" }), context: { max_completion_attempts: 1 }, idempotencyKey: "text-worker" });
    assert.equal(task.expected_output.required_download_extension, "md");
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      if (createFile) {
        const result = await executeConversationTool({ session: child, call: { id: "actual-file", name: "text_file_create",
          arguments: { idempotency_key: "actual-file", output_name: "report.md", content: "# Report\n\nReal content." } } });
        assert.equal(result.is_error, false);
      }
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
        content: { text: '{"report_file":{"file_name":"report.md","content":"# Inline report"},"summary":"done"}' } }),
        providerEvidence: { response_source: "provider", provider: "glm", model: "fixture", usage: { input_tokens: 10, output_tokens: 5 },
          completion_contract: { status: "satisfied", reason: "Terminal response", successful_action_ids: [], failed_action_ids: [] } } as never };
    } });
    const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(outcome.status, createFile ? "completed" : "waiting_human");
    const result = listAgentResults(task.task_id).at(-1)!;
    assert.equal(textArtifactContractIssues(task, result.artifact_refs).length, createFile ? 0 : 1);
    const contract = result.verification.evidence.completion_contract as { satisfied: boolean };
    assert.equal(contract.satisfied, createFile);
  });
}
