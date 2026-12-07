import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "fflate";

import {
  createConversationAction,
  listConversationActions,
  getConversationAction,
  markConversationActionApproved,
  markConversationActionPendingApproval,
} from "../src/conversation-action-store.js";
import { artifactWorkspaceAuthorization, executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { ArtifactWorkerError } from "../src/artifact-worker-runner.js";
import { completionContractForReply } from "../src/conversation-provider.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getSkillHost } from "../src/skill-host.js";
import { registerWorkspaceBinding, revokeWorkspaceBinding } from "../src/workspace-binding-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

const ARTIFACT_CREATE_TOOLS = [
  {
    tool: "document_create",
    skill: "artifact-document",
    required: ["idempotency_key", "output_name", "title", "content_markdown"],
    instruction: /Never hand-write OOXML/u,
  },
  {
    tool: "spreadsheet_create",
    skill: "artifact-spreadsheet",
    required: ["idempotency_key", "output_name", "title"],
    instruction: /Never hand-write OOXML/u,
  },
  {
    tool: "pdf_create",
    skill: "artifact-pdf",
    required: ["idempotency_key", "output_name", "title", "content_markdown"],
    instruction: /Never hand-write PDF objects/u,
  },
];

test("artifact generation inherits its owning Task sandbox grant and keeps review-first approval", async (t) => {
  resetTestRoot();
  const owner = createSession({ initial_message: "PDF Task" });
  owner.metadata = { ...owner.metadata, autonomy_mode: "autopilot" };
  saveSession(owner);
  const child = createSession({ initial_message: "Render the PDF" });
  child.metadata = { ...child.metadata, autonomy_mode: "autopilot", coding_workspace_owner_session_id: owner.session_id };
  saveSession(child);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-artifact-grant-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binding = registerWorkspaceBinding({ workspaceId: "default", sessionId: owner.session_id, desktopInstanceId: "desktop",
    capabilityId: "task-grant", rootPath: directory, access: "sandbox-write", scope: "session" });
  assert.equal(artifactWorkspaceAuthorization({ ...child, workspace_id: "another-workspace" }), null);
  let approvals = 0, renders = 0;
  const render = (key: string) => executeConversationTool({ session: child,
    call: { id: key, name: "pdf_create", arguments: { idempotency_key: key, output_name: "report.pdf", title: "Report", content_markdown: "# Report" } },
    createPdfArtifact: async () => { renders += 1; return { ok: true, output_name: "report.pdf" }; },
    onDesktopCapability: async request => { approvals += 1; const action = getConversationAction(child.session_id, request.action_id)!;
      if (request.type === "capability.approve") markConversationActionApproved(action); },
  });
  assert.equal((await render("inherited")).is_error, false);
  assert.equal(approvals, 0);
  assert.equal(listConversationActions(child.session_id)[0]?.workspace_authorization?.owner_session_id, owner.session_id);
  owner.metadata.autonomy_mode = "review_first";
  saveSession(owner);
  assert.equal((await render("review-first")).is_error, false);
  assert.equal(approvals, 1);
  revokeWorkspaceBinding(binding.binding_id);
  const denied = await executeConversationTool({ session: child,
    call: { id: "revoked", name: "pdf_create", arguments: { idempotency_key: "revoked", output_name: "report.pdf", title: "Report", content_markdown: "# Report" } },
    createPdfArtifact: async () => { renders += 1; return { ok: true }; },
  });
  assert.equal(denied.is_error, true);
  assert.equal(denied.content.code, "desktop_workspace_authorization_unavailable");
  assert.equal(renders, 2);
});

test("population PDF rejects an invalid denominator before rendering and accepts a corrected draft", async (t) => {
  resetTestRoot();
  const provider = upsertProviderConnection({ connection_id: "population-fixture", name: "Population fixture", agent_runtime: "codex",
    provider: "openai", protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["fixture"], default_model: "fixture", api_key: "fixture-key",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "fixture", detail: "fixture", duration_ms: 1 });
  const owner = createSession({ initial_message: "汇总广州市人口结构" });
  owner.metadata.autonomy_mode = "autopilot";
  saveSession(owner);
  const binding = createAgentBindingSnapshot({ providerConnectionId: provider.connection_id });
  binding.tool_policy.allowed_tools.push("pdf_create");
  const dag = createAgentDag({ workspaceId: "default", sessionId: owner.session_id, title: "人口结构", objective: "汇总人口结构",
    orchestratorBinding: binding, createdBy: "test", idempotencyKey: "population-pdf" });
  const entry = addAgentDagTask({ dag, name: "人口结构报告", objective: "汇总人口结构和流动数据，生成 PDF", binding,
    allowedTools: ["pdf_create"], idempotencyKey: "report" });
  const child = createSession({ initial_message: entry.task.objective });
  child.metadata = { ...child.metadata, autonomy_mode: "autopilot", agent_task_id: entry.task.task_id, coding_workspace_owner_session_id: owner.session_id };
  saveSession(child);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-population-"));
  t.after(() => fs.rmdirSync(directory));
  registerWorkspaceBinding({ workspaceId: "default", sessionId: owner.session_id, desktopInstanceId: "desktop",
    capabilityId: "population-fixture-grant", rootPath: directory, access: "sandbox-write", scope: "session" });
  let renders = 0;
  const render = (key: string, outputName: string, content: string) => executeConversationTool({ session: child,
    call: { id: key, name: "pdf_create", arguments: { idempotency_key: key, output_name: outputName, title: "人口结构", content_markdown: content } },
    createPdfArtifact: async () => { renders++; return { ok: true, output_name: outputName }; },
  });
  const rejected = await render("draft", "report.pdf", "| 广州 | 常住-户籍差≈818.96万【推断·外来常住近似】 |");
  assert.equal(rejected.content.code, "population_denominator_invalid");
  assert.equal(renders, 0);
  const corrected = "广州外来常住人口未核实。常住总人口减户籍总人口得到的818.96万不能用于估算外来常住人口。";
  const otherFile = await render("other", "other.pdf", corrected);
  const accepted = await render("corrected", "report.pdf", corrected);
  assert.equal(accepted.is_error, false, JSON.stringify(accepted.content));
  assert.equal(renders, 2);
  const context = { session: child, text: "已汇总人口结构。", finishReason: "stop" as const, continuationLimitReached: false, toolRoundLimitReached: false };
  assert.equal(completionContractForReply({ ...context, toolResults: [rejected, otherFile] }).status, "incomplete");
  assert.equal(completionContractForReply({ ...context, toolResults: [rejected, accepted] }).status, "satisfied");
});

test("Artifact Skills expose the governed create tools", () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const definitions = getConversationToolDefinitions("default");
  for (const entry of ARTIFACT_CREATE_TOOLS) {
    const definition = definitions.find((item) => item.name === entry.tool);
    assert.ok(definition, `${entry.tool} must be defined`);
    const required = Array.isArray(definition.input_schema.required)
      ? definition.input_schema.required as string[]
      : [];
    for (const field of entry.required) {
      assert.equal(required.includes(field), true, `${entry.tool} must require ${field}`);
    }

    const skill = getSkillHost().discover()
      .find((item) => item.skill_id === entry.skill);
    assert.equal(skill?.status, "ready");
    assert.equal(skill?.allowed_tools.includes(entry.tool), true);
    const session = createSession({ initial_message: `Create with ${entry.tool}`, created_by: "test" });
    const loaded = getSkillHost().load({
      workspaceId: "default",
      session,
      skillId: entry.skill,
      actionId: `${entry.skill}-load`,
    });
    assert.match(loaded.instructions, entry.instruction);
  }
});

test("Artifact create approvals appear in Inbox APIs but cannot bypass Desktop attestation", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Create governed artifacts", created_by: "test" });
  const expectedKinds: Record<string, string> = {
    document_create: "Document generation",
    spreadsheet_create: "Spreadsheet generation",
    pdf_create: "PDF generation",
  };
  const pendingByTool = new Map<string, string>();
  for (const [toolName, extension] of [["document_create", "docx"], ["spreadsheet_create", "xlsx"], ["pdf_create", "pdf"]] as const) {
    const pending = markConversationActionPendingApproval(createConversationAction({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      toolCallId: `${toolName}-call`,
      toolName,
      arguments: { output_name: `report.${extension}` },
      riskLevel: "T2",
      executor: "runtime-worker",
    }), {
      type: "capability.approve",
      capability_id: toolName,
      executor: "worker",
      risk_level: "T2",
      arguments: { output_name: `report.${extension}` },
    });
    pendingByTool.set(toolName, pending.approval_id!);
  }
  const server = await startTestServer();
  try {
    const approvals = await getJson(`${server.baseUrl}/api/approvals`);
    assert.equal(approvals.status, 200);
    for (const [toolName, approvalId] of pendingByTool) {
      const item = (approvals.body.items as Array<Record<string, unknown>>)
        .find((approval) => approval.approval_id === approvalId);
      assert.equal(item?.source, "conversation_action");
      assert.equal(item?.session_id, session.session_id);
      assert.equal(item?.desktop_required, true);
      assert.equal(item?.kind, expectedKinds[toolName]);
      const bypass = await postJson(
        `${server.baseUrl}/api/approvals/${encodeURIComponent(approvalId)}/approve`,
        {},
      );
      assert.equal(bypass.status, 409, `${approvalId}: ${JSON.stringify(bypass.body)}`);
      assert.equal(bypass.body.code, "desktop_attestation_required");
    }
  } finally {
    await server.close();
  }
});

test("Artifact create tools reject invalid arguments before any Desktop approval", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Validate artifact tool arguments", created_by: "test" });
  const cases: Array<{ name: string; arguments: Record<string, unknown> }> = [
    {
      name: "document_create",
      arguments: { output_name: "report.docx", title: "Report", content_markdown: "# Report" },
    },
    {
      name: "document_create",
      arguments: { idempotency_key: "doc-bad-ext", output_name: "report.pdf", title: "Report", content_markdown: "# Report" },
    },
    {
      name: "pdf_create",
      arguments: { idempotency_key: "pdf-bad-ext", output_name: "report.docx", title: "Report", content_markdown: "# Report" },
    },
    {
      name: "pdf_create",
      arguments: { idempotency_key: "pdf-empty-content", output_name: "report.pdf", title: "Report", content_markdown: "  " },
    },
    {
      name: "spreadsheet_create",
      arguments: { idempotency_key: "sheet-bad-ext", output_name: "report.xls", title: "Report", sheet: { columns: ["A"], rows: [[1]] } },
    },
    {
      name: "spreadsheet_create",
      arguments: { idempotency_key: "sheet-empty-columns", output_name: "report.xlsx", title: "Report", sheet: { columns: [], rows: [[1]] } },
    },
    {
      name: "spreadsheet_create",
      arguments: { idempotency_key: "sheet-bad-rows", output_name: "report.xlsx", title: "Report", sheet: { columns: ["A"], rows: ["not-a-row"] } },
    },
  ];
  for (const testCase of cases) {
    const result = await executeConversationTool({
      session,
      call: { id: `invalid-${testCase.arguments.idempotency_key || "missing-key"}`, name: testCase.name, arguments: testCase.arguments },
    });
    assert.equal(result.is_error, true, `${testCase.name} ${JSON.stringify(testCase.arguments)}`);
    assert.equal(result.content.code, "invalid_arguments");
  }
});

test("Artifact create failures preserve worker diagnostics and redact unknown errors", async (t) => {
  resetTestRoot();
  const session = createSession({ initial_message: "Create artifacts", created_by: "test" });
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-artifact-errors-"));
  t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-artifact-errors",
    capabilityId: "artifact-errors-approval",
    rootPath: workspaceRoot,
    access: "sandbox-write",
    scope: "session",
  });
  const workerMessage = "Artifact Worker image my-mate-artifact-worker:0.2.0 is not available locally.";
  for (const tool of ARTIFACT_CREATE_TOOLS) {
    for (const known of [true, false]) {
      const fail = async () => {
        if (known) throw new ArtifactWorkerError("artifact_worker_image_unavailable", workerMessage);
        throw new Error("private backend detail");
      };
      const extension = tool.tool === "spreadsheet_create" ? "xlsx" : tool.tool === "pdf_create" ? "pdf" : "docx";
      const result = await executeConversationTool({
        session,
        call: {
          id: `${tool.tool}-${known}`,
          name: tool.tool,
          arguments: {
            idempotency_key: `${tool.tool}-${known}`,
            output_name: `report.${extension}`,
            title: "Report",
            ...(tool.tool === "spreadsheet_create"
              ? { sheet: { columns: ["Name"], rows: [["Report"]] } }
              : { content_markdown: "# Report" }),
          },
        },
        createSpreadsheetArtifact: fail,
        createDocumentArtifact: fail,
        createPdfArtifact: fail,
        onDesktopCapability: async (request) => {
          const action = getConversationAction(session.session_id, request.action_id);
          assert.ok(action);
          markConversationActionApproved(action);
        },
      });
      const expectedCode = known ? "artifact_worker_image_unavailable" : "tool_execution_failed";
      assert.equal(result.is_error, true);
      assert.equal(result.content.code, expectedCode);
      assert.equal(result.content.message, known ? workerMessage : "The Conversation tool could not complete safely.");
      const action = getConversationAction(session.session_id, result.action_id!);
      assert.equal(action?.status, "failed");
      assert.equal(action?.error_code, expectedCode);
      assert.deepEqual(action?.result, result.content);
    }
  }
});

test("Artifact create tools run end-to-end through the governed Artifact Worker", async () => {
  resetTestRoot();
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-artifact-create-"));
  const workerInputs: Array<Record<string, unknown>> = [];
  let cancelWorker: AbortController | null = null;
  let workerObservedCancellation = false;
  const approvalRequests: Array<Record<string, unknown>> = [];
  let pendingToolUse: {
    callId: string;
    toolName: string;
    input: Record<string, unknown>;
    finalText: string;
    round: number;
  } | null = null;
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n", "ascii");
  const zip = Buffer.from(zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/document.xml": strToU8("<document><p>content</p></document>"),
  }));
  const mimeTypes: Record<string, string> = {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pdf: "application/pdf",
  };
  const sseResponse = (events: string[]) => new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const exposedToolNames = Array.isArray(body.tools)
      ? body.tools.map((tool: Record<string, any>) => tool.name || tool.function?.name)
      : [];
    if (pendingToolUse && pendingToolUse.round === 0 && !exposedToolNames.includes(pendingToolUse.toolName)) {
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: `${pendingToolUse.callId}-search`,
            name: "tool_search",
            input: { query: `${pendingToolUse.toolName} create artifact` },
          },
        })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n',
      ]);
    }
    if (pendingToolUse && pendingToolUse.round === 0 && exposedToolNames.includes(pendingToolUse.toolName)) {
      const toolUse = pendingToolUse;
      toolUse.round += 1;
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: toolUse.callId, name: toolUse.toolName },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(toolUse.input) },
        })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":80}}\n\n',
      ]);
    }
    return sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: pendingToolUse?.finalText || "Done." },
      })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ]);
  };
  const server = await startTestServer({
    desktopBridgeToken: "artifact-create-approval",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      run: async (input) => {
        assert.ok(input.signal, "Artifact Worker must receive the live turn cancellation signal");
        if (cancelWorker) {
          const cancelled = new Promise<never>((_resolve, reject) => {
            input.signal!.addEventListener("abort", () => {
              workerObservedCancellation = true;
              reject(input.signal!.reason);
            }, { once: true });
          });
          cancelWorker.abort(new Error("test artifact turn cancelled"));
          return cancelled;
        }
        workerInputs.push({ outputName: input.outputName, title: input.title, content: input.content });
        const extension = input.outputName.toLocaleLowerCase().split(".").pop() || "";
        return {
          outputName: input.outputName,
          mimeType: mimeTypes[extension] || "application/octet-stream",
          content: extension === "pdf" ? pdf : zip,
          extractedText: "extracted artifact text",
          previewPdf: pdf,
          sha256: createHash("sha256").update(extension === "pdf" ? pdf : zip).digest("hex"),
          workerVersion: "test-worker",
          validation: { page_count: 1 },
        };
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-create-glm",
      name: "Artifact Create GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-create-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-create-glm/test`, {});

    const markdown = "# Quarterly Review\n\nExecutive summary.\n\n## Details\n\n- one\n- two";
    const sheet = { columns: ["Metric", "Value"], rows: [["Revenue", 120], ["Cost", 80]] };
    const sheets = [{ name: "Summary", ...sheet }, { name: "Fees", columns: ["ID", "Cents"], rows: [["F001", 27]] }];
    const turns: Array<{ toolName: string; outputName: string; toolInput: Record<string, unknown>; cancel?: boolean }> = [
      {
        toolName: "document_create",
        outputName: "quarterly-review.docx",
        toolInput: {
          idempotency_key: "document-create-e2e-1",
          output_name: "quarterly-review.docx",
          title: "Quarterly Review",
          content_markdown: markdown,
        },
      },
      {
        toolName: "spreadsheet_create",
        outputName: "quarterly-metrics.xlsx",
        toolInput: {
          idempotency_key: "spreadsheet-create-e2e-1",
          output_name: "quarterly-metrics.xlsx",
          title: "Quarterly Metrics",
          sheet,
        },
      },
      {
        toolName: "pdf_create",
        outputName: "quarterly-review.pdf",
        toolInput: {
          idempotency_key: "pdf-create-e2e-1",
          output_name: "quarterly-review.pdf",
          title: "Quarterly Review",
          content_markdown: markdown,
        },
      },
    ];
    turns.push({ toolName: "spreadsheet_create", outputName: "multi.xlsx", toolInput: {
      idempotency_key: "multi-sheet-e2e", output_name: "multi.xlsx", title: "Multi", sheets,
    } });
    turns.push({ ...turns[0]!, cancel: true });
    let pdfSessionId = "";
    for (const turn of turns) {
      cancelWorker = turn.cancel ? new AbortController() : null;
      const created = await postJson(`${server.baseUrl}/api/sessions`, {
        initial_message: "Prepare the quarterly review material.",
        provider_connection_id: "artifact-create-glm",
        model: "glm-5.2",
        defer_conversation_reply: true,
      });
      const sessionId = String(created.body.session.session_id);
      registerWorkspaceBinding({
        workspaceId: "default",
        sessionId,
        desktopInstanceId: "desktop-artifact-create",
        capabilityId: "artifact-create-approval",
        rootPath: workspaceRoot,
        access: "sandbox-write",
        scope: "session",
      });
      pendingToolUse = {
        callId: `${turn.toolName}-call`,
        toolName: turn.toolName,
        input: turn.toolInput,
        finalText: `现在生成文件。 Created ${turn.outputName} as a governed Task artifact.`,
        round: 0,
      };
      await server.app.locals.streamConversationTurn({
        signal: cancelWorker?.signal,
        sessionId,
        content: "Prepare the quarterly review material.",
        providerConnectionId: "artifact-create-glm",
        model: "glm-5.2",
        onDelta: () => {},
        onDesktopCapability: async (request: {
          session_id: string;
          action_id: string;
          capability_id?: string;
        }) => {
          approvalRequests.push({ session_id: request.session_id, capability_id: request.capability_id });
          const response = await postJson(
            `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
            { status: "approved", capability_id: request.capability_id },
            { authorization: "Bearer artifact-create-approval" },
          );
          assert.equal(response.status, 200);
        },
      });
      pendingToolUse = null;

      const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
      const toolReceipt = listConversationActions(sessionId).find(action => action.tool_name === turn.toolName);
      assert.equal(toolReceipt?.workspace_authorization?.owner_session_id, sessionId);
      const artifacts = (detail.body.messages as Array<Record<string, any>>)
        .filter((message) => message.kind === "artifact_card");
      if (turn.cancel) {
        assert.equal(workerObservedCancellation, true, "turn cancellation must reach the running Artifact Worker");
        assert.equal(artifacts.length, 0, "a cancelled render must not publish an artifact");
        continue;
      }
      assert.deepEqual(artifacts.map((message) => message.content?.name), [turn.outputName]);
      assert.doesNotMatch(String(detail.body.messages.at(-1)?.content?.text), /本轮保持未完成/);
      assert.equal(detail.body.task_checkpoint?.provider_state?.completion_contract?.status, "satisfied");
      const download = await fetch(`${server.baseUrl}${artifacts[0]?.content?.storage_uri}`);
      assert.equal(download.status, 200);
      if (turn.toolName === "pdf_create") {
        pdfSessionId = sessionId;
        const workerCount = workerInputs.length;
        pendingToolUse = { callId: "pdf-recovery-new-key", toolName: turn.toolName,
          input: { ...turn.toolInput, idempotency_key: "recovery-changed-key" },
          finalText: "The requested PDF is available.", round: 0 };
        await server.app.locals.streamConversationTurn({ sessionId, content: "Continue the unfinished deliverable using the saved work.",
          providerConnectionId: "artifact-create-glm", model: "glm-5.2", onDelta: () => {} });
        pendingToolUse = null;
        assert.equal(workerInputs.length, workerCount, "an unchanged artifact must not render again when the model changes its key");
        const recovered = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
        assert.equal(recovered.body.messages.filter((message: Record<string, any>) => message.kind === "artifact_card").length, 1);
        const receipts = listConversationActions(sessionId).filter(action => action.tool_name === "pdf_create");
        assert.equal(receipts.at(-1)?.result?.original_action_id, receipts[0]?.action_id);
      }
      if (turn.toolName === "spreadsheet_create") {
        const preview = await getJson(`${server.baseUrl}${String(artifacts[0]?.content?.storage_uri).replace(/\/download$/u, "")}`);
        assert.equal(preview.body.preview_kind, "table");
        if (turn.outputName === "multi.xlsx") assert.deepEqual(preview.body.table_preview.sheets.map((item: { sheetName: string }) => item.sheetName), ["Summary", "Fees"]);
        else assert.deepEqual(preview.body.table_preview.rows, sheet.rows);
      }
    }

    assert.deepEqual(
      approvalRequests.map((request) => request.capability_id),
      [],
    );
    assert.equal(workerInputs.length, 4);
    assert.equal(workerInputs[0]?.outputName, "quarterly-review.docx");
    assert.equal(workerInputs[0]?.content, markdown, "document_create must pass the Markdown source verbatim");
    assert.equal(workerInputs[1]?.outputName, "quarterly-metrics.xlsx");
    assert.deepEqual(JSON.parse(String(workerInputs[1]?.content)), sheet, "spreadsheet_create must pass the sheet as JSON");
    assert.equal(workerInputs[2]?.outputName, "quarterly-review.pdf");
    assert.equal(workerInputs[2]?.content, markdown, "pdf_create must pass the Markdown source verbatim");
    assert.deepEqual(JSON.parse(String(workerInputs[3]?.content)), { sheets });
    const pdfInput = turns.find(turn => turn.toolName === "pdf_create")!.toolInput;
    cancelWorker = null;
    for (const [index, variant] of [
      { text: "Continue the deliverable.", content: `${markdown}\n\nRevised content.` },
      { text: "Regenerate without changing the content.", content: markdown },
    ].entries()) {
      const count: number = workerInputs.length;
      pendingToolUse = { callId: `pdf-revision-${index}`, toolName: "pdf_create", round: 0,
        input: { ...pdfInput, content_markdown: variant.content, idempotency_key: `explicit-revision-${index}` }, finalText: "Done." };
      await server.app.locals.streamConversationTurn({ sessionId: pdfSessionId, content: variant.text,
        providerConnectionId: "artifact-create-glm", model: "glm-5.2", onDelta: () => {} });
      pendingToolUse = null;
      assert.equal(workerInputs.length, count + 1, "changed content and an explicit regeneration must still render");
    }
  } finally {
    pendingToolUse = null;
    await server.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
