import assert from "node:assert/strict";
import test from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import { ArtifactWorkerError } from "../src/artifact-worker-runner.js";
import { guardConversationArtifactClaims } from "../src/app.js";
import { detectConversationFileDeliverableIntent, requestedOutputFileName } from "../src/conversation-file-deliverable-intent.js";
import { resolveConversationFileDeliverable } from "../src/conversation-artifact-resolution.js";
import { requestedArtifactExtensions } from "../src/conversation-artifact-naming.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { createSessionAttachment } from "../src/session-attachment-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { listUserSchedules } from "../src/user-schedule-store.js";
import { enqueueScheduleExecution, saveScheduleExecution } from "../src/user-schedule-execution-store.js";
import { getJson, postJson, resetTestRoot, startTestServer, providerInstructionText } from "./helpers.js";

test("a new file's output language does not require an existing translation source", async () => {
  resetTestRoot();
  const session = createSession({ title: "Fresh localized documents" });
  for (const userText of [
    "【备用模型 PDF 功能验收 2026-11-11】本次只验证 OpenCode Go / deepseek-v4.1-flash 的真实文件交付，不作为原 DeepSeek Flash 的速度对照。请直接调用 pdf_create 生成中文 PDF memory-runtime-benchmark-20261111.pdf，并返回工具产生的真实下载链接。不要创建 DAG，不要联网，不要保存长期记忆。内容：标题为 Memory 检索优化本地合成基准；对照表为 1000条热查询21.21ms→0.77ms，10000条257.40ms→0.80ms，50000条1237.11ms→0.78ms。说明异步检索有超时、SQLite修订与到期使缓存失效，50000条冷检索仍约8秒，不能声称冷检索加速。每组仅3个样本，不是生产p95。控制在2页，未生成文件必须明确说明失败原因。",
    "请直接调用 pdf_create 生成中文 PDF memory-runtime-benchmark-20261111.pdf。内容：1000条热查询21.21ms→0.77ms，50000条冷检索仍约8秒。每组仅3个样本。",
    "Create an English PDF file benchmark.pdf with a table of these measurements: 21ms to 1ms.",
    "生成一份中文 Word 文档 benchmark.docx，内容是本地性能测试结果。",
    "生成中文 PDF report.pdf，内容包括加速、加载与加密的区别。",
    "Create an English PDF file benchmark.pdf about credit limits and address fields.",
  ]) {
    assert.equal(detectConversationFileDeliverableIntent(userText)?.operation, "transform");
    const result = await resolveConversationFileDeliverable({ session, sessionId: session.session_id, userText });
    assert.equal(result?.kind, "request");
    if (result?.kind === "request") assert.equal(result.request.sourceSelectionSource, "none");
  }
  for (const userText of ["给这个文件加一个目录", "文件加两条说明", "Edit the source file guide.md", "Append a summary to the document"]) {
    assert.equal(detectConversationFileDeliverableIntent(userText)?.operation, "modify");
  }
  for (const userText of ["把这个文件翻译成中文并生成 PDF", "Translate the source file to English and export PDF", "Generate a French version and export it as guide-fr.md"]) {
    assert.equal(detectConversationFileDeliverableIntent(userText)?.operation, "translate");
    const result = await resolveConversationFileDeliverable({ session, sessionId: session.session_id, userText });
    assert.equal(result?.kind, "clarification");
  }
});

test("fresh document creation can include additions without an existing source", async () => {
  resetTestRoot();
  const session = createSession({ title: "New document with content instructions" });
  for (const userText of [
    '请直接生成一份一页中文 PDF，文件名 pdf-delivery-smoke.pdf，标题“PDF交付功能验收”。正文写明“这是功能验收测试，不是薪酬研究结果。”，加入一个两行表格：验收项/要求，中文/可读，文件/可下载。最后写访问日期2026-11-16与公开参考链接https://example.com。',
    "Create a PDF report.pdf, add a table to its content and include the test date.",
  ]) {
    const resolution = await resolveConversationFileDeliverable({ session, sessionId: session.session_id, userText });
    assert.equal(resolution?.kind, "request");
    if (resolution?.kind === "request") assert.equal(resolution.request.sourceSelectionSource, "none");
  }
  for (const userText of ["请生成PDF，在这个文件的内容中加入一个表格。", "Create a PDF from the existing document, add a table to its content."]) {
    assert.equal((await resolveConversationFileDeliverable({ session, sessionId: session.session_id, userText }))?.kind, "clarification");
  }
});

test("file revisions select the requested output name instead of the source name", () => {
  for (const request of [
    "请读取上一轮实际生成的 single-agent-report.md 内容，在原方案基础上补充2条隐私边界，生成新的 single-agent-report-v2.md 可下载文件。",
    "Read source.md, add privacy checks and write result.md. Base the result on source.md.",
  ]) {
    const expected = request.startsWith("Read") ? "result.md" : "single-agent-report-v2.md";
    assert.equal(requestedOutputFileName(request), expected);
    assert.equal(detectConversationFileDeliverableIntent(request)?.requestedOutputName, expected);
  }
});

test("artifact claim guard accepts a real generated artifact owned by another Agent session", () => {
  resetTestRoot();
  const source = createSession({ title: "Sub Agent artifact" });
  const target = createSession({ title: "Main Agent synthesis" });
  const artifact = createSessionAttachment({
    sessionId: source.session_id,
    request: {
      name: "result.md",
      storage_uri: "memory://result.md",
      kind: "generated_output",
      metadata: {
        source: "conversation_generated_output",
        generated_text_content: "verified result",
      },
    },
  });
  const uri = `/api/sessions/${source.session_id}/artifacts/${artifact.attachment_id}/download`;
  const guarded = guardConversationArtifactClaims(target.session_id, `Verified artifact: [result.md](${uri})`);
  assert.equal(guarded.rejected, false);
  assert.equal(guarded.text.includes(uri), true);
});

test("a follow-up document request uses the Session topic instead of a connective phrase as its filename", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", content: [{ type: "text", text: "OK" }], usage: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const outputName = /Output file name:\s*([^\n]+)/u.exec(providerInstructionText((body || {}) as Record<string, unknown>))?.[1]?.trim() || "sales-analysis.docx";
    return new Response(JSON.stringify({ model: "glm-5.2", content: [{ type: "text", text: `<my-mate-file name="${outputName}"># Sales analysis</my-mate-file>` }], usage: {} }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    desktopBridgeToken: "topic-name-approval",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, { connection_id: "topic-name-fixture", name: "Topic name fixture", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: "https://provider.example", models: ["glm-5.2"], default_model: "glm-5.2", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "topic-name-secret", status: "active", metadata: {} });
    assert.equal(connection.status, 201);
    const connectionTest = await postJson(`${server.baseUrl}/api/registry/provider-connections/topic-name-fixture/test`, {});
    assert.equal(connectionTest.status, 200, JSON.stringify(connectionTest.body));
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "2026年销售数据分析", provider_connection_id: "topic-name-fixture", model: "glm-5.2", defer_conversation_reply: true });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const result = await server.app.locals.streamConversationTurn({
      sessionId: String(created.body.session.session_id),
      content: "或者晚点帮我生成一个word文档也可以",
      providerConnectionId: "topic-name-fixture",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer topic-name-approval" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.match(String(result.assistantMessage.content.text), /2026年销售数据分析\.docx/u);
    const distinctTopic = await server.app.locals.streamConversationTurn({
      sessionId: String(created.body.session.session_id),
      content: "另外帮我生成一份Word文档，内容是预算汇总",
      providerConnectionId: "topic-name-fixture",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer topic-name-approval" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.match(String(distinctTopic.assistantMessage.content.text), /预算汇总\.docx/u);
  } finally {
    await server.close();
  }
});

test("a polite request tail does not become the generated filename", async () => {
  resetTestRoot();
  const workerNames: string[] = [];
  const docx = Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types/>"), "word/document.xml": strToU8("<document/>") }));
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const outputName = /Output file name:\s*([^\n]+)/u.exec(providerInstructionText((body || {}) as Record<string, unknown>))?.[1]?.trim() || "topic.docx";
    return new Response(JSON.stringify({ model: "glm-5.2", content: [{ type: "text", text: `<my-mate-file name="${outputName}"># Solar terms</my-mate-file>` }], usage: {} }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    desktopBridgeToken: "polite-name-approval",
    doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch },
    artifactWorker: { run: async (input) => { workerNames.push(input.outputName); return { outputName: input.outputName, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", content: docx, extractedText: "Solar terms", previewPdf: Buffer.from("%PDF-1.4\n%%EOF\n"), sha256: "polite-name", workerVersion: "test", validation: { paragraph_count: 1 } }; } },
  });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, { connection_id: "polite-name-fixture", name: "Polite name fixture", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: "https://provider.example", models: ["glm-5.2"], default_model: "glm-5.2", credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "polite-name-secret", status: "active", metadata: {} });
    assert.equal(connection.status, 201);
    await postJson(`${server.baseUrl}/api/registry/provider-connections/polite-name-fixture/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "中国二十四节气蔬菜指南", provider_connection_id: "polite-name-fixture", model: "glm-5.2", defer_conversation_reply: true });
    const result = await server.app.locals.streamConversationTurn({ sessionId: String(created.body.session.session_id), content: "能帮我生成一个word吗？我可以保留下来", providerConnectionId: "polite-name-fixture", model: "glm-5.2", onDelta: () => {}, onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
      const response = await postJson(`${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`, { status: "approved", capability_id: request.capability_id }, { authorization: "Bearer polite-name-approval" });
      assert.equal(response.status, 200);
    } });
    assert.match(String(result.assistantMessage.content.text), /中国二十四节气蔬菜指南\.docx/u);
  } finally { await server.close(); }
});

test("long pasted report content is not misclassified as a file generation request", () => {
  const report = `${"研报正文。".repeat(500)} 生成 word 文件并导出报告`;
  assert.equal(detectConversationFileDeliverableIntent(report), null);
  const explicit = `帮我生成一份 Word 文档\n${"研报正文。".repeat(500)}`;
  assert.equal(detectConversationFileDeliverableIntent(explicit)?.outputFormat, "worker");
});

test("long pasted report content with incidental conversion language stays on analysis path", () => {
  const report = `${"这是研报正文，包含图片、文档和历史数据。".repeat(500)}后续转换结果仅指文中数据口径。`;
  assert.equal(detectConversationFileDeliverableIntent(report), null);
});

test("a new PDF from pasted Markdown does not inherit edit intent or XLSX format from its report", () => {
  const lead = "这是上一轮修复的追加回归：7 个 Agent 的 DAG 和 XLSX 已经验收，不要新建或重跑工作流、不要委派 Agent、不要再读取 CSV 或重新对账。仅使用下列已审核的完整 Markdown，原样调用 pdf_create 创建 report.pdf。目的是验证标题和表格不分离的分页修复；生成后给出真实下载链接。";
  for (const repeat of [1, 60]) {
    const intent = detectConversationFileDeliverableIntent(lead + "\n\n# 对账报告\n\n" +
      "数据范围：north.csv、fees.csv 仅只读访问，未作任何修改，也不作为交付物。".repeat(repeat));
    assert.equal(intent?.operation, "transform");
    assert.equal(intent?.outputFormat, "worker");
    assert.equal(intent?.requestedOutputName, "report.pdf");
    assert.deepEqual(requestedArtifactExtensions(lead + "\n\n# 对账报告\n\n已存在 report.xlsx。"), []);
  }
});

test("explicit Markdown conversion is a downloadable text deliverable, while an ordinary report is not", () => {
  const markdown = detectConversationFileDeliverableIntent("帮我转成 Markdown 吧");
  assert.equal(markdown?.operation, "transform");
  assert.equal(markdown?.outputFormat, "text");
  assert.equal(markdown?.requestedExtension, "md");
  assert.equal(detectConversationFileDeliverableIntent("导出一份调研报告")?.requestedExtension, "md");
  assert.equal(detectConversationFileDeliverableIntent("帮我生成一份调研报告"), null);
  assert.equal(detectConversationFileDeliverableIntent("请把调研结果汇总成一份报告"), null);
  assert.equal(detectConversationFileDeliverableIntent("帮我生成一份 DOCX 报告")?.requestedExtension, "docx");
  assert.equal(detectConversationFileDeliverableIntent("请输出 PDF")?.requestedExtension, "pdf");
  assert.equal(detectConversationFileDeliverableIntent("汇总成简短 Markdown 答案。不要创建文件。输出 JSON 对象。"), null);
  assert.equal(detectConversationFileDeliverableIntent("Return a Markdown answer; do not create a file."), null);
  assert.equal(detectConversationFileDeliverableIntent("No web lookup or files are required. Let both workers reply naturally, not JSON. Do not create a Reviewer or a separate synthesis child. Give one short combined Markdown answer."), null);
  assert.equal(detectConversationFileDeliverableIntent("Do not create a Reviewer. Export a Markdown report file.")?.requestedExtension, "md");
  assert.equal(detectConversationFileDeliverableIntent("不要创建文件。另请导出一份 Markdown 报告")?.requestedExtension, "md");
});

test("Markdown conversion without an attachment creates a real downloadable file", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", content: [{ type: "text", text: "OK" }], usage: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const outputName = /Output file name:\s*([^\n]+)/u.exec(providerInstructionText((body || {}) as Record<string, unknown>))?.[1]?.trim() || "report.md";
    return new Response(JSON.stringify({
      model: "glm-5.2",
      content: [{ type: "text", text: `<my-mate-file name="${outputName}"># 四城人口调研报告\n\n这是 Markdown 文件内容。</my-mate-file>` }],
      usage: {},
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "markdown-conversion-glm",
      name: "Markdown Conversion GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "markdown-conversion-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/markdown-conversion-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "四城人口年龄结构调研报告",
      provider_connection_id: "markdown-conversion-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "帮我转成 Markdown 吧",
      provider_connection_id: "markdown-conversion-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201, JSON.stringify(turn.body));
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const artifact = (detail.body.messages as Array<Record<string, any>>).find(
      (message) => message.kind === "artifact_card" && String(message.content?.name || "").toLowerCase().endsWith(".md"),
    );
    assert.ok(artifact, "Markdown conversion must persist an artifact card");
    assert.match(String(artifact?.content?.storage_uri || ""), /\/download$/u);
    const download = await fetch(`${server.baseUrl}${artifact?.content?.storage_uri}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "# 四城人口调研报告\n\n这是 Markdown 文件内容。");
  } finally {
    await server.close();
  }
});

test("unknown artifact extensions are not treated as supported Worker output", () => {
  const request = "请生成研报.bin";
  const intent = detectConversationFileDeliverableIntent(request);
  assert.equal(intent, null);
});

test("attachment translation repairs acknowledgement-only replies and returns a downloadable file", async () => {
  resetTestRoot();
  const providerRequests: Array<Record<string, unknown>> = [];
  let conversationCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    providerRequests.push(body);
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationCalls += 1;
    if (conversationCalls === 1) {
      return new Response(JSON.stringify({ error: "temporary upstream failure" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    const system = providerInstructionText((body || {}) as Record<string, unknown>);
    const wantsFrench = /Target language: French\./u.test(system);
    const modifiesChinese = /Modify the complete source file guide-zh\.md/u.test(system);
    const modifiesFrench = /Modify the complete source file guide-fr\.md/u.test(system);
    const text = modifiesChinese
      ? [
          '<my-mate-file name="guide-zh.md">',
          "# \u4e2d\u6587\u6307\u5357",
          "",
          "## \u76ee\u5f55",
          "",
          "- [\u5b8c\u6574\u7ffb\u8bd1\u5185\u5bb9](#\u5b8c\u6574\u7ffb\u8bd1\u5185\u5bb9)",
          "",
          "## \u5b8c\u6574\u7ffb\u8bd1\u5185\u5bb9",
          "",
          "\u8fd9\u662f\u5b8c\u6574\u7ffb\u8bd1\u5185\u5bb9\u3002",
          "</my-mate-file>",
        ].join("\n")
      : modifiesFrench
        ? [
            '<my-mate-file name="guide-fr.md">',
            "# Guide fran\u00e7ais",
            "",
            "## Sommaire",
            "",
            "- [Document complet](#document-complet)",
            "",
            "## Document complet",
            "",
            "Ceci est le document traduit complet.",
            "</my-mate-file>",
          ].join("\n")
      : wantsFrench
      ? [
          '<my-mate-file name="guide-fr.md">',
          "# Guide fran\u00e7ais",
          "",
          "Ceci est le document traduit complet.",
          "</my-mate-file>",
        ].join("\n")
      : conversationCalls === 2
        ? "好的，我来把完整的中文翻译生成为文件给你。"
        : [
            '<my-mate-file name="guide-zh.md">',
            "# 中文指南",
            "",
            "这是完整翻译内容。",
            "</my-mate-file>",
          ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":40}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: conversationCalls === 2 ? 20 : 80 } })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "file-deliverable-glm",
      name: "File Deliverable GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "file-deliverable-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/file-deliverable-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "请你告诉我当前广州的天气如何",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "guide-en.md",
      storage_uri: "studio-upload://guide-en.md",
      mime_type: "text/markdown",
      size_bytes: 64,
      kind: "context",
      metadata: {
        source: "studio_conversation_upload",
        relative_path: "guide-en.md",
        uploaded_text_content: "# English guide\n\nThis is the complete source document.",
      },
    });

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "能帮我把这个文件翻译成中文，并生成文件给我吗？",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(conversationCalls, 3);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /semantic repair round 2/i);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "completed");
    assert.equal(detail.body.session.latest_run_id, null);
    assert.ok(detail.body.task_checkpoint.long_task_runtime.cumulative_input_tokens > 0);
    assert.ok(detail.body.task_checkpoint.long_task_runtime.cumulative_output_tokens > 0);
    assert.ok(detail.body.task_checkpoint.long_task_runtime.elapsed_ms >= 0);
    const messages = detail.body.messages as Array<Record<string, any>>;
    const assistant = messages.find(
      (message) => message.role === "orchestrator" &&
        message.kind === "text" &&
        message.content?.deliverable_status === "returned",
    );
    assert.match(String(assistant?.content?.text || ""), /guide-zh\.md/);
    assert.equal(assistant?.content?.semantic_continuation_rounds, 2);
    assert.doesNotMatch(String(assistant?.content?.text || ""), /\u6211\u6765/);
    const artifact = messages.find((message) => message.kind === "artifact_card");
    assert.ok(artifact);
    assert.equal(artifact?.content?.name, "guide-zh.md");
    assert.match(String(artifact?.content?.storage_uri || ""), /\/download$/);

    const inputs = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`);
    assert.deepEqual(
      (inputs.body.items as Array<Record<string, unknown>>).map((item) => item.name),
      ["guide-en.md"],
    );
    const protectedDelete = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/attachments/${artifact?.content?.artifact_id}`,
      { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" },
    );
    assert.equal(protectedDelete.status, 409);

    const download = await fetch(`${server.baseUrl}${artifact?.content?.storage_uri}`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition") || "", /guide-zh\.md/);
    assert.equal(await download.text(), "# 中文指南\n\n这是完整翻译内容。");
    const preview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${artifact?.content?.artifact_id}`,
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.body.artifact.name, "guide-zh.md");
    assert.equal(preview.body.artifact.version, 1);
    assert.equal(preview.body.preview_kind, "markdown");
    assert.equal(preview.body.previous_artifact_id, null);
    assert.equal(preview.body.versions.length, 1);

    const frenchTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Generate a French version and export it as guide-fr.md",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
    });
    assert.equal(frenchTurn.status, 201);
    assert.equal(conversationCalls, 4);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Transform the complete source file guide-zh\.md/);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /File: guide-zh\.md/);

    const frenchDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const frenchMessages = frenchDetail.body.messages as Array<Record<string, any>>;
    const frenchArtifact = [...frenchMessages]
      .reverse()
      .find((message) => message.kind === "artifact_card" && message.content?.name === "guide-fr.md");
    assert.ok(frenchArtifact);
    assert.equal(frenchArtifact?.content?.source_attachment_id, artifact?.content?.artifact_id);
    assert.match(String(frenchArtifact?.content?.storage_uri || ""), /\/download$/);

    const frenchDownload = await fetch(`${server.baseUrl}${frenchArtifact?.content?.storage_uri}`);
    assert.equal(frenchDownload.status, 200);
    assert.match(frenchDownload.headers.get("content-disposition") || "", /guide-fr\.md/);
    assert.equal(
      await frenchDownload.text(),
      "# Guide fran\u00e7ais\n\nCeci est le document traduit complet.",
    );
    const frenchPreview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${frenchArtifact?.content?.artifact_id}`,
    );
    assert.equal(frenchPreview.status, 200);
    assert.equal(frenchPreview.body.artifact.name, "guide-fr.md");
    assert.equal(frenchPreview.body.artifact.source_attachment_id, artifact?.content?.artifact_id);
    assert.equal(frenchPreview.body.preview_kind, "markdown");
    assert.equal(frenchPreview.body.content, "# Guide fran\u00e7ais\n\nCeci est le document traduit complet.");

    const inputsAfterFrench = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`);
    assert.deepEqual(
      (inputsAfterFrench.body.items as Array<Record<string, unknown>>).map((item) => item.name),
      ["guide-en.md"],
    );

    const modificationTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u6211\u60f3\u4f60\u4fee\u6539\u4e2d\u6587\u7684\u90a3\u4e2a\u6587\u4ef6\uff0c\u52a0\u4e00\u4e2a\u76ee\u5f55\u7d22\u5f15",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
    });
    assert.equal(modificationTurn.status, 201);
    assert.equal(conversationCalls, 5);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-zh\.md/);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Output file name: guide-zh\.md/);
    assert.doesNotMatch(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-fr\.md/);
    assert.doesNotMatch(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Target language:/);

    const modifiedDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const modifiedMessages = modifiedDetail.body.messages as Array<Record<string, any>>;
    const modifiedArtifact = [...modifiedMessages]
      .reverse()
      .find((message) => message.kind === "artifact_card" && message.content?.name === "guide-zh_v1.md");
    assert.ok(modifiedArtifact);
    assert.notEqual(modifiedArtifact?.content?.artifact_id, artifact?.content?.artifact_id);
    assert.equal(modifiedArtifact?.content?.source_attachment_id, artifact?.content?.artifact_id);
    const nextArtifactId = String(modifiedArtifact?.content?.artifact_id);
    const nextPreview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${nextArtifactId}`,
    );
    assert.equal(nextPreview.body.artifact.version, 2);
    assert.equal(nextPreview.body.previous_artifact_id, artifact?.content?.artifact_id);
    assert.equal(nextPreview.body.versions.length, 2);
    assert.match(String(nextPreview.body.content || ""), /## \u76ee\u5f55/u);

    const modifiedDownload = await fetch(`${server.baseUrl}${modifiedArtifact?.content?.storage_uri}`);
    assert.equal(modifiedDownload.status, 200);
    assert.match(await modifiedDownload.text(), /## \u76ee\u5f55/u);

    const comparison = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${nextArtifactId}/compare`,
    );
    assert.equal(comparison.status, 200);
    assert.equal(comparison.body.base.version, 1);
    assert.equal(comparison.body.target.version, 2);
    assert.equal(comparison.body.changed, true);
    assert.ok(comparison.body.additions > 0);
    assert.equal(comparison.body.deletions, 0);

    const explicitTargetTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u8bf7\u4fee\u6539\u6cd5\u6587\u7684\u90a3\u4e2a\u6587\u4ef6\uff0c\u4f46\u4ee5\u6211\u660e\u786e\u9009\u4e2d\u7684\u7248\u672c\u4e3a\u51c6\uff0c\u52a0\u4e00\u4e2a\u76ee\u5f55\u7d22\u5f15",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
      target_artifact_id: artifact?.content?.artifact_id,
    });
    assert.equal(explicitTargetTurn.status, 201);
    assert.equal(conversationCalls, 6);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-zh\.md/);
    assert.doesNotMatch(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-fr\.md/);

    const explicitDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const explicitMessages = explicitDetail.body.messages as Array<Record<string, any>>;
    const explicitArtifact = [...explicitMessages]
      .reverse()
      .find((message) => message.kind === "artifact_card" && message.content?.name === "guide-zh_v2.md");
    assert.ok(explicitArtifact);
    assert.equal(explicitArtifact?.content?.source_attachment_id, artifact?.content?.artifact_id);
    assert.equal(explicitArtifact?.content?.source_selection_source, "explicit");
    assert.equal(explicitArtifact?.content?.source_selection_confidence, 1);
    const explicitPreview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${explicitArtifact?.content?.artifact_id}`,
    );
    assert.equal(explicitPreview.body.artifact.source_attachment_id, artifact?.content?.artifact_id);
    assert.equal(explicitPreview.body.artifact.source_selection_source, "explicit");
    assert.equal(explicitPreview.body.artifact.source_selection_confidence, 1);

    const frenchTocTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u5e2e\u6211\u7ed9\u6cd5\u8bed\u7684\u6587\u4ef6\u4e5f\u65b0\u589e\u4e00\u4e2a\u6cd5\u8bed\u7684\u989d\u76ee\u5f55\uff0c\u8c22\u8c22",
      provider_connection_id: "file-deliverable-glm",
      model: "glm-5.2",
    });
    assert.equal(frenchTocTurn.status, 201);
    assert.equal(conversationCalls, 7);
    assert.match(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-fr\.md/);
    assert.doesNotMatch(providerInstructionText((providerRequests.at(-1) || {}) as Record<string, unknown>), /Modify the complete source file guide-zh\.md/);

    const frenchTocDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const frenchTocMessages = frenchTocDetail.body.messages as Array<Record<string, any>>;
    const frenchTocArtifact = [...frenchTocMessages]
      .reverse()
      .find((message) => message.kind === "artifact_card" && message.content?.name === "guide-fr_v1.md");
    assert.ok(frenchTocArtifact);
    assert.notEqual(frenchTocArtifact?.content?.artifact_id, frenchArtifact?.content?.artifact_id);
    assert.equal(frenchTocArtifact?.content?.source_attachment_id, frenchArtifact?.content?.artifact_id);
    assert.equal(frenchTocArtifact?.content?.source_selection_source, "language");
    assert.equal(frenchTocArtifact?.content?.source_selection_confidence, 0.98);
    const frenchTocPreview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${frenchTocArtifact?.content?.artifact_id}`,
    );
    assert.equal(frenchTocPreview.body.artifact.version, 2);
    assert.match(String(frenchTocPreview.body.content || ""), /## Sommaire/u);

    const inputsAfterModification = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`);
    assert.deepEqual(
      (inputsAfterModification.body.items as Array<Record<string, unknown>>).map((item) => item.name),
      ["guide-en.md"],
    );
  } finally {
    await server.close();
  }
});

test("ambiguous file targets use a structured model decision and inject only the selected source", async () => {
  resetTestRoot();
  let selectedAttachmentId = "";
  const providerSystems: string[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const system = providerInstructionText((body || {}) as Record<string, unknown>);
    providerSystems.push(system);
    if (system.includes("SOURCE_FILE_SELECTION")) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{
          type: "text",
          text: JSON.stringify({
            source_attachment_id: selectedAttachmentId,
            confidence: 0.91,
            reason: "The latest instruction refers to the second document.",
          }),
        }],
        usage: { input_tokens: 40, output_tokens: 24 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const text = [
      '<my-mate-file name="beta.md">',
      "# Beta",
      "",
      "## Summary",
      "",
      "Selected source updated.",
      "</my-mate-file>",
    ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":40}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "file-target-model",
      name: "File Target Model",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "file-target-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/file-target-model/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare two source documents",
      provider_connection_id: "file-target-model",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "alpha.md",
      storage_uri: "studio-upload://alpha.md",
      mime_type: "text/markdown",
      kind: "context",
      metadata: { source: "studio_conversation_upload", uploaded_text_content: "# Alpha\n\nFirst source." },
    });
    const beta = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "beta.md",
      storage_uri: "studio-upload://beta.md",
      mime_type: "text/markdown",
      kind: "context",
      metadata: { source: "studio_conversation_upload", uploaded_text_content: "# Beta\n\nSecond source." },
    });
    selectedAttachmentId = String(beta.body.attachment.attachment_id);

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u5e2e\u6211\u4fee\u6539\u90a3\u4e2a\u6587\u6863\uff0c\u52a0\u5165\u6458\u8981\u7d22\u5f15",
      provider_connection_id: "file-target-model",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(providerSystems.length, 2);
    assert.match(providerSystems[0] || "", /SOURCE_FILE_SELECTION/);
    assert.match(providerSystems[1] || "", /Modify the complete source file beta\.md/);
    assert.match(providerSystems[1] || "", /File: beta\.md/);
    assert.doesNotMatch(providerSystems[1] || "", /File: alpha\.md/);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const messages = detail.body.messages as Array<Record<string, any>>;
    const artifact = [...messages].reverse().find((message) => message.kind === "artifact_card");
    assert.ok(artifact);
    assert.equal(artifact?.content?.source_attachment_id, selectedAttachmentId);
    assert.equal(artifact?.content?.source_selection_source, "model");
    assert.equal(artifact?.content?.source_selection_confidence, 0.91);
  } finally {
    await server.close();
  }
});

test("file language falls back to structured model intent when wording is outside the action lexicon", async () => {
  resetTestRoot();
  const providerSystems: string[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const system = providerInstructionText((body || {}) as Record<string, unknown>);
    providerSystems.push(system);
    if (system.includes("FILE_OPERATION_CLASSIFICATION")) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{
          type: "text",
          text: JSON.stringify({
            operation: "modify",
            target_language_code: null,
            requested_output_name: null,
            confidence: 0.93,
            reason: "The user wants the existing French document restructured with a complete table of contents.",
          }),
        }],
        usage: { input_tokens: 32, output_tokens: 24 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const text = [
      '<my-mate-file name="notes-fr.md">',
      "# Notes fran\u00e7aises",
      "",
      "## Sommaire",
      "",
      "- [Contenu](#contenu)",
      "",
      "## Contenu",
      "",
      "Texte complet.",
      "</my-mate-file>",
    ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":40}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "file-intent-model",
      name: "File Intent Model",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "file-intent-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/file-intent-model/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare French notes",
      provider_connection_id: "file-intent-model",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const attachment = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "notes-fr.md",
      storage_uri: "studio-upload://notes-fr.md",
      mime_type: "text/markdown",
      kind: "context",
      metadata: {
        source: "studio_conversation_upload",
        target_language_code: "fr",
        uploaded_text_content: "# Notes fran\u00e7aises\n\nTexte complet.",
      },
    });

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u8ba9\u8fd9\u4e2a\u6cd5\u8bed\u6587\u4ef6\u66f4\u9002\u5408\u6d4f\u89c8\uff0c\u76ee\u5f55\u8981\u5b8c\u6574",
      provider_connection_id: "file-intent-model",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(providerSystems.length, 2);
    assert.match(providerSystems[0] || "", /FILE_OPERATION_CLASSIFICATION/);
    assert.doesNotMatch(providerSystems[0] || "", /File: notes-fr\.md/);
    assert.match(providerSystems[1] || "", /Modify the complete source file notes-fr\.md/);
    assert.match(providerSystems[1] || "", /File: notes-fr\.md/);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const messages = detail.body.messages as Array<Record<string, any>>;
    const artifact = [...messages].reverse().find((message) => message.kind === "artifact_card");
    assert.ok(artifact);
    assert.equal(artifact?.content?.source_attachment_id, attachment.body.attachment.attachment_id);
    assert.equal(artifact?.content?.name, "notes-fr.md");
  } finally {
    await server.close();
  }
});

test("web URLs are not misclassified as file extensions before the conversation turn", async () => {
  resetTestRoot();
  const providerSystems: string[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerSystems.push(providerInstructionText((body || {}) as Record<string, unknown>));
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "I will read the requested public webpage." }],
      usage: { input_tokens: 20, output_tokens: 12 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "url-read-glm",
      name: "URL Read GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "url-read-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/url-read-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Read a public page",
      provider_connection_id: "url-read-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "读取这个页面并告诉我标题和主要内容：https://zhuanlan.zhihu.com/p/7991262961",
      provider_connection_id: "url-read-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(providerSystems.length, 1, "A normal stop must not trigger a hidden semantic retry or file classification.");
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const reply = [...detail.body.messages].reverse().find((message: { content?: Record<string, unknown> }) => message.content?.response_source === "provider");
    assert.ok(reply?.content.completion_contract.evidence_warnings?.length, "missing retrieved facts must remain visible as evidence limitations");
    assert.equal(providerSystems.every((system) => !/FILE_OPERATION_CLASSIFICATION|SOURCE_FILE_SELECTION/u.test(system)), true);
  } finally {
    await server.close();
  }
});

test("model version identifiers do not turn a cron request into an Artifact Worker request", async () => {
  resetTestRoot();
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRound += 1;
    return new Response(JSON.stringify(conversationRound === 1 ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: "schedule-version-regression",
        name: "schedule_create",
        input: {
          name: "Version-safe cron",
          prompt: "Reply exactly CRON_E2E_TRIGGERED.",
          cron_expression: "0 9 * * *",
          timezone: "UTC",
          provider_connection_id: "cron-version-glm",
          model: "cron-version-glm/glm-5.2",
          autonomy_mode: "assisted",
        },
      }],
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The schedule was created with its verified id." }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "cron-version-glm",
      name: "Cron Version GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "cron-version-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/cron-version-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Set up a scheduled task",
      provider_connection_id: "cron-version-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Create a real enabled cron schedule using cron-version-glm / glm-5.2 in Assisted mode. Create it now with the schedule tool.",
      provider_connection_id: "cron-version-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(listUserSchedules("default").length, 1);
    assert.equal(listUserSchedules("default")[0]?.model, "glm-5.2");
    assert.deepEqual(
      listConversationActions(sessionId).map((action) => action.tool_name),
      ["schedule_create"],
    );
  } finally {
    await server.close();
  }
});

test("deferred Excel requests create a one-time schedule before file generation", async () => {
  resetTestRoot();
  let conversationRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (JSON.stringify(body).includes("INTENT_ROUTER_V1")) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ intent: "capture_goal", confidence: 1, directive_text: "5 minutes later, create an Excel document listing vegetables for the twelve solar terms." }) }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationRound += 1;
    return new Response(JSON.stringify(conversationRound === 1 ? {
      model: "glm-5.2",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "schedule-once-excel", name: "schedule_create", input: {
        name: "Twelve solar terms vegetables",
        prompt: "Create an Excel document listing vegetables for the twelve solar terms.",
        run_at: new Date(Date.now() + 300_000).toISOString(),
        timezone: "UTC",
        autonomy_mode: "assisted",
      } }],
    } : {
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The one-time schedule was created; the Excel task will run later." }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "deferred-excel-glm", name: "Deferred Excel GLM", agent_runtime: "glm",
      provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: "https://provider.example",
      models: ["glm-5.2"], default_model: "glm-5.2", credential_source: "managed", credential_env: "GLM_API_KEY",
      api_key: "deferred-excel-secret", status: "active", metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/deferred-excel-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a scheduled document task", provider_connection_id: "deferred-excel-glm", model: "glm-5.2", defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "5 minutes later, create an Excel document listing vegetables for the twelve solar terms.", provider_connection_id: "deferred-excel-glm", model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    const schedules = listUserSchedules("default");
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0]?.recurrence.kind, "once");
    assert.equal(listConversationActions(sessionId).map((action) => action.tool_name).join(","), "schedule_create");
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal((detail.body.messages as Array<Record<string, any>>).some((message) => message.kind === "artifact_card"), false);
  } finally {
    await server.close();
  }
});

test("deferred Excel requests fall back to a one-time schedule when the model only acknowledges", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "I will arrange the spreadsheet task now." }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "deferred-fallback-glm",
      name: "Deferred Fallback GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "deferred-fallback-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/deferred-fallback-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare a scheduled spreadsheet task",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "In 5 minutes, create an Excel document listing vegetables for the twelve solar terms.",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    const schedules = listUserSchedules("default");
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0]?.recurrence.kind, "once");
    assert.equal(schedules[0]?.provider_connection_id, "deferred-fallback-glm");
    assert.equal(listConversationActions(sessionId).length, 0);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const messages = detail.body.messages as Array<Record<string, any>>;
    const reply = [...messages].reverse().find((message) => message.role === "orchestrator" && message.kind === "text");
    assert.match(String(reply?.content?.text || ""), /Schedule ID: schedule_/u);
    assert.equal(messages.some((message) => message.kind === "artifact_card"), false);

    const subAgentCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare an internal review",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const subAgentSessionId = String(subAgentCreated.body.session.session_id);
    const subAgentSession = getSession(subAgentSessionId)!;
    subAgentSession.hidden = true;
    subAgentSession.metadata = { ...(subAgentSession.metadata || {}), subagent: true };
    saveSession(subAgentSession);
    const subAgentTurn = await postJson(`${server.baseUrl}/api/sessions/${subAgentSessionId}/messages`, {
      content: "Revise the containment plan content for a remediation that may be executed later after human approval.",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
    });
    assert.equal(subAgentTurn.status, 201);
    assert.equal(listUserSchedules("default").length, 1);
    const subAgentDetail = await getJson(`${server.baseUrl}/api/sessions/${subAgentSessionId}`);
    const subAgentMessages = subAgentDetail.body.messages as Array<Record<string, any>>;
    const subAgentReply = [...subAgentMessages].reverse().find((message) => message.role === "orchestrator" && message.kind === "text");
    assert.doesNotMatch(String(subAgentReply?.content?.text || ""), /Schedule ID:/u);
    assert.doesNotMatch(String(subAgentReply?.content?.text || ""), /No readable source file/u);

    const scheduledInvocationCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Run a scheduled remediation review",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const scheduledInvocationSessionId = String(scheduledInvocationCreated.body.session.session_id);
    const scheduledInvocationSession = getSession(scheduledInvocationSessionId)!;
    const parentSchedule = listUserSchedules("default")[0]!;
    const parentExecution = enqueueScheduleExecution({ schedule: parentSchedule, scheduledFor: new Date().toISOString(), occurrenceKey: "fixture:scheduled-followup", context: null });
    saveScheduleExecution(parentExecution, { phase: "observing", dispatched: true, run: { ...parentExecution.run, session_id: scheduledInvocationSessionId, status: "running" } });
    scheduledInvocationSession.metadata = {
      ...(scheduledInvocationSession.metadata || {}),
      schedule_invocation: true,
      schedule_id: parentSchedule.schedule_id,
      schedule_run_id: parentExecution.run.run_id,
    };
    saveSession(scheduledInvocationSession);
    const scheduledInvocationTurn = await postJson(`${server.baseUrl}/api/sessions/${scheduledInvocationSessionId}/messages`, {
      content: "Review an assess-only remediation that may be executed later after human approval.",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
    });
    assert.equal(scheduledInvocationTurn.status, 201);
    assert.equal(listUserSchedules("default").length, 1);
    const scheduledInvocationDetail = await getJson(`${server.baseUrl}/api/sessions/${scheduledInvocationSessionId}`);
    const scheduledInvocationMessages = scheduledInvocationDetail.body.messages as Array<Record<string, any>>;
    const scheduledInvocationReply = [...scheduledInvocationMessages].reverse().find((message) => message.role === "orchestrator" && message.kind === "text");
    assert.doesNotMatch(String(scheduledInvocationReply?.content?.text || ""), /Schedule ID:/u);

    const reduceCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Aggregate an internal workflow result",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const reduceSessionId = String(reduceCreated.body.session.session_id);
    const reduceSession = getSession(reduceSessionId)!;
    reduceSession.metadata = { ...(reduceSession.metadata || {}), orchestration_reduce: true };
    saveSession(reduceSession);
    const reduceTurn = await postJson(`${server.baseUrl}/api/sessions/${reduceSessionId}/messages`, {
      content: "Revise the final report content that may be followed up later after human approval.",
      provider_connection_id: "deferred-fallback-glm",
      model: "glm-5.2",
    });
    assert.equal(reduceTurn.status, 201);
    assert.equal(listUserSchedules("default").length, 1);
  } finally {
    await server.close();
  }
});

test("low-confidence model file selection stops for explicit user choice", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{
        type: "text",
        text: JSON.stringify({ source_attachment_id: "unknown", confidence: 0.35, reason: "Ambiguous." }),
      }],
      usage: { input_tokens: 40, output_tokens: 16 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "file-target-low-confidence",
      name: "File Target Low Confidence",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "file-target-low-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/file-target-low-confidence/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Prepare ambiguous sources",
      provider_connection_id: "file-target-low-confidence",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    for (const name of ["one.md", "two.md"]) {
      await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
        name,
        storage_uri: `studio-upload://${name}`,
        mime_type: "text/markdown",
        kind: "context",
        metadata: { source: "studio_conversation_upload", uploaded_text_content: `# ${name}\n\nSource.` },
      });
    }

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u4fee\u6539\u90a3\u4e2a\u6587\u6863\uff0c\u6dfb\u52a0\u76ee\u5f55\u7d22\u5f15",
      provider_connection_id: "file-target-low-confidence",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "waiting_human");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "file_target_clarification");
    const messages = detail.body.messages as Array<Record<string, any>>;
    assert.equal(messages.some((message) => message.kind === "artifact_card"), false);
    const assistant = [...messages].reverse().find(
      (message) => message.role === "orchestrator" && message.kind === "text",
    );
    assert.match(String(assistant?.content?.text || ""), /one\.md/u);
    assert.match(String(assistant?.content?.text || ""), /two\.md/u);
  } finally {
    await server.close();
  }
});

test("document-to-Excel requests create a real XLSX artifact instead of stopping at an acknowledgement", async () => {
  resetTestRoot();
  const providerRequests: Array<Record<string, unknown>> = [];
  let conversationCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerRequests.push(body);
    conversationCalls += 1;
    const text = [
      '<my-mate-file name="guide-zh-summary.xlsx">',
      JSON.stringify({
        sheet_name: "\u6838\u5fc3\u89c2\u70b9",
        columns: ["\u5e8f\u53f7", "\u7ae0\u8282", "\u89c2\u70b9", "\u8be6\u7ec6\u8bf4\u660e", "\u5173\u952e\u8bcd"],
        rows: [
          [1, "\u7b2c 0 \u7ae0", "Agent Platform \u4ece\u804a\u5929\u8d70\u5411\u5b8c\u6210\u5de5\u4f5c", "\u6838\u5fc3\u4ef7\u503c\u662f\u5c06\u610f\u56fe\u8f6c\u5316\u4e3a\u53ef\u9a8c\u8bc1\u7684\u4ea7\u51fa\u3002", "Agent,\u4ea7\u51fa"],
          [2, "\u7b2c 1 \u7ae0", "\u5bb9\u5668\u5316\u662f\u5de5\u7a0b\u5316\u524d\u63d0", "\u6c99\u76d2\u9694\u79bb\u4e3a\u9ad8\u98ce\u9669\u64cd\u4f5c\u63d0\u4f9b\u8fb9\u754c\u3002", "Docker,\u6c99\u76d2"],
        ],
      }),
      "</my-mate-file>",
    ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":40}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":120}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "excel-deliverable-glm",
      name: "Excel Deliverable GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "excel-deliverable-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/excel-deliverable-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Inspect the attached document.",
      provider_connection_id: "excel-deliverable-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    await postJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "guide-zh.md",
      storage_uri: "studio-upload://guide-zh.md",
      mime_type: "text/markdown",
      size_bytes: 128,
      kind: "context",
      metadata: {
        source: "studio_conversation_upload",
        relative_path: "guide-zh.md",
        uploaded_text_content: "# Agent Platform\n\n\u5bb9\u5668\u5316\u3001\u591a Agent \u534f\u4f5c\u548c\u4eba\u5728\u73af\u4e2d\u662f\u6587\u6863\u7684\u6838\u5fc3\u4e3b\u9898\u3002",
      },
    });

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u80fd\u9488\u5bf9\u4e2d\u6587\u7684\u6587\u6863\u751f\u6210\u4e00\u4e2aexcel\u8868\u683c\u5217\u51fa\u6765\u8868\u8fbe\u7684\u89c2\u70b9\u5417",
      provider_connection_id: "excel-deliverable-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(conversationCalls, 1);
    assert.match(providerInstructionText((providerRequests[0] || {}) as Record<string, unknown>), /server will create the XLSX binary/i);
    assert.doesNotMatch(JSON.stringify(turn.body), /\u6211\u73b0\u5728\u5f00\u59cb\u751f\u6210/u);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "completed");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "deliver_file");
    const messages = detail.body.messages as Array<Record<string, any>>;
    const artifact = messages.find((message) => message.kind === "artifact_card");
    assert.equal(artifact?.content?.name, "guide-zh-summary.xlsx");
    assert.equal(
      artifact?.content?.mime_type,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );

    const download = await fetch(`${server.baseUrl}${artifact?.content?.storage_uri}`);
    assert.equal(download.status, 200);
    assert.equal(
      download.headers.get("content-type"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    const bytes = new Uint8Array(await download.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b]);
    const workbookFiles = unzipSync(bytes);
    assert.ok(workbookFiles["[Content_Types].xml"]);
    assert.ok(workbookFiles["xl/workbook.xml"]);
    assert.ok(workbookFiles["xl/styles.xml"]);
    assert.ok(workbookFiles["xl/worksheets/sheet1.xml"]);
    assert.match(strFromU8(workbookFiles["xl/workbook.xml"]!), /name="\u6838\u5fc3\u89c2\u70b9"/u);
    assert.match(strFromU8(workbookFiles["xl/worksheets/sheet1.xml"]!), /Agent Platform/u);

    const preview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${artifact?.content?.artifact_id}`,
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview_kind, "table");
    assert.deepEqual(preview.body.table_preview.columns, ["\u5e8f\u53f7", "\u7ae0\u8282", "\u89c2\u70b9", "\u8be6\u7ec6\u8bf4\u660e", "\u5173\u952e\u8bcd"]);
    assert.equal(preview.body.table_preview.rows.length, 2);
  } finally {
    await server.close();
  }
});

test("new Excel requests without attachments create a real XLSX artifact", async () => {
  resetTestRoot();
  const providerRequests: Array<Record<string, unknown>> = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerRequests.push(body);
    const text = [
      '<my-mate-file name="十二节气.xlsx">',
      JSON.stringify({
        sheet_name: "\u5341\u4e8c\u8282\u6c14",
        columns: ["\u5e8f\u53f7", "\u8282\u6c14", "\u5b63\u8282", "\u5927\u81f4\u65e5\u671f"],
        rows: [
          [1, "\u7acb\u6625", "\u6625", "2\u67083-5\u65e5"],
          [2, "\u60ca\u86f0", "\u6625", "3\u67085-7\u65e5"],
          [3, "\u6e05\u660e", "\u6625", "4\u67084-6\u65e5"],
          [4, "\u7acb\u590f", "\u590f", "5\u67085-7\u65e5"],
          [5, "\u8292\u79cd", "\u590f", "6\u67085-7\u65e5"],
          [6, "\u5c0f\u6691", "\u590f", "7\u67086-8\u65e5"],
          [7, "\u7acb\u79cb", "\u79cb", "8\u67087-9\u65e5"],
          [8, "\u767d\u9732", "\u79cb", "9\u67087-9\u65e5"],
          [9, "\u5bd2\u9732", "\u79cb", "10\u67088-9\u65e5"],
          [10, "\u7acb\u51ac", "\u51ac", "11\u67087-8\u65e5"],
          [11, "\u5927\u96ea", "\u51ac", "12\u67086-8\u65e5"],
          [12, "\u5c0f\u5bd2", "\u51ac", "1\u67085-7\u65e5"],
        ],
      }),
      "</my-mate-file>",
    ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":40}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":180}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "new-excel-glm",
      name: "New Excel GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "new-excel-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/new-excel-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a spreadsheet",
      provider_connection_id: "new-excel-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u5e2e\u6211\u751f\u6210\u4e00\u4e2aexcel\u6587\u6863\uff0c\u8bb0\u5f55\u5341\u4e8c\u8282\u6c14",
      provider_connection_id: "new-excel-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.equal(providerRequests.length, 1);
    assert.match(providerInstructionText((providerRequests[0] || {}) as Record<string, unknown>), /Create a complete new file/i);
    assert.match(providerInstructionText((providerRequests[0] || {}) as Record<string, unknown>), /server will create the XLSX binary/i);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "completed");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "deliver_file");
    const artifact = (detail.body.messages as Array<Record<string, any>>).find(
      (message) => message.kind === "artifact_card" && message.content?.name === "十二节气.xlsx",
    );
    assert.ok(artifact);
    const preview = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/artifacts/${artifact?.content?.artifact_id}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview_kind, "table");
    assert.equal(preview.body.table_preview.rows.length, 12);
    assert.equal(preview.body.table_preview.rows[0][1], "\u7acb\u6625");
    const download = await fetch(`${server.baseUrl}${artifact?.content?.storage_uri}`);
    assert.equal(download.status, 200);
    const bytes = new Uint8Array(await download.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b]);
    const invocations = await getJson(
      `${server.baseUrl}/api/skill-host/invocations?session_id=${encodeURIComponent(sessionId)}`,
    );
    const spreadsheetInvocation = (invocations.body.items as Array<Record<string, any>>)
      .find((item) => item.skill_id === "artifact-spreadsheet");
    assert.equal(spreadsheetInvocation?.status, "completed", JSON.stringify(invocations.body));
    assert.equal(spreadsheetInvocation?.verification_status, "passed");

    const duplicateTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "帮我生成一个excel文档，记录十二节气",
      provider_connection_id: "new-excel-glm",
      model: "glm-5.2",
    });
    assert.equal(duplicateTurn.status, 201);
    const versionedDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const versionedNames = (versionedDetail.body.messages as Array<Record<string, any>>)
      .filter((message) => message.kind === "artifact_card")
      .map((message) => message.content?.name);
    assert.deepEqual(versionedNames, ["十二节气.xlsx", "十二节气_v1.xlsx"]);

    const providerRequestCountBeforePdf = providerRequests.length;
    const pdfTurn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "\u80fd\u5e2e\u6211\u8f6c\u6210PDF\u5417",
      provider_connection_id: "new-excel-glm",
      model: "glm-5.2",
    });
    assert.equal(pdfTurn.status, 201);
    assert.equal(providerRequests.length, providerRequestCountBeforePdf);
    const pdfDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(pdfDetail.body.session.status, "waiting_human");
    assert.equal(pdfDetail.body.session.metadata.latest_orchestrator_intent, "artifact_worker_approval_required");
    assert.equal(pdfDetail.body.session.metadata.requested_artifact_name, "十二节气_v1.pdf");
    assert.equal(pdfDetail.body.session.metadata.requested_artifact_worker_status, "pending_approval");
    const pdfReply = (pdfDetail.body.messages as Array<Record<string, any>>)
      .filter((message) => message.role === "orchestrator" && message.kind === "text")
      .at(-1)?.content?.text;
    assert.match(String(pdfReply), /Desktop/u);
    assert.equal(
      (pdfDetail.body.messages as Array<Record<string, any>>).some(
        (message) => message.kind === "artifact_card" && message.content?.name === "十二节气_v1.pdf",
      ),
      false,
    );
  } finally {
    await server.close();
  }
});

test("one natural-language turn generates both Excel and PDF artifacts before completing", async () => {
  resetTestRoot();
  const generationSystems: string[] = [];
  const workerInputs: Array<Record<string, unknown>> = [];
  const approvalArguments: Array<Record<string, unknown>> = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const system = providerInstructionText((body || {}) as Record<string, unknown>);
    generationSystems.push(system);
    const isSpreadsheet = /Output file name: 二十四节气和对应要吃的时蔬\.xlsx/u.test(system);
    const outputName = /Output file name:\s*([^\n]+)/u.exec(system)?.[1]?.trim() || "二十四节气和对应要吃的时蔬.pdf";
    const text = isSpreadsheet
      ? [
          '<my-mate-file name="二十四节气和对应要吃的时蔬.xlsx">',
          JSON.stringify({
            sheet_name: "二十四节气",
            columns: ["\u5e8f\u53f7", "\u8282\u6c14", "\u542b\u4e49"],
            rows: [
              [1, "\u7acb\u6625", "\u6625\u5b63\u5f00\u59cb"],
              [2, "\u60ca\u86f0", "\u6625\u96f7\u60ca\u9192\u86f0\u866b"],
            ],
          }),
          "</my-mate-file>",
        ].join("\n")
      : [
          `<my-mate-file name="${outputName}">`,
          "# 二十四节气和对应要吃的时蔬",
          "",
          "1. \u7acb\u6625 - \u6625\u5b63\u5f00\u59cb",
          "2. \u60ca\u86f0 - \u6625\u96f7\u60ca\u9192\u86f0\u866b",
          "</my-mate-file>",
        ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n", "ascii");
  const docx = Buffer.from(zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/document.xml": strToU8("<document><p>二十四节气和对应时蔬</p></document>"),
  }));
  const server = await startTestServer({
    desktopBridgeToken: "multi-artifact-approval",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      run: async (input) => {
        workerInputs.push(input as unknown as Record<string, unknown>);
        const isDocx = input.outputName.toLocaleLowerCase().endsWith(".docx");
        return {
          outputName: input.outputName,
          mimeType: isDocx
            ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            : "application/pdf",
          content: isDocx ? docx : pdf,
          extractedText: "二十四节气和对应要吃的时蔬\n1. 立春\n2. 雨水",
          previewPdf: pdf,
          sha256: isDocx ? "shared-docx-digest" : "multi-pdf-digest",
          workerVersion: "test-worker",
          validation: { page_count: 1 },
        };
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "multi-artifact-glm",
      name: "Multi Artifact GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "multi-artifact-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/multi-artifact-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create multiple files",
      provider_connection_id: "multi-artifact-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "帮我生成两个文档，一个是excel，一个是PDF，记录二十四节气和对应要吃的时蔬",
      providerConnectionId: "multi-artifact-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: {
        session_id: string;
        action_id: string;
        capability_id?: string;
        arguments?: Record<string, unknown>;
      }) => {
        approvalArguments.push(request.arguments || {});
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer multi-artifact-approval" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.match(String(result.assistantMessage.content.text), /二十四节气和对应要吃的时蔬\.pdf/u);
    assert.equal(generationSystems.length, 2);
    assert.equal(workerInputs.length, 1);
    assert.equal(workerInputs[0]?.outputName, "二十四节气和对应要吃的时蔬.pdf");
    assert.equal(approvalArguments.length, 1);
    assert.equal(approvalArguments[0]?.batch, true);
    assert.deepEqual(
      (approvalArguments[0]?.outputs as Array<Record<string, unknown>>).map((item) => item.output_name),
      ["二十四节气和对应要吃的时蔬.pdf"],
    );

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "completed");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "deliver_files");
    assert.deepEqual(detail.body.session.metadata.completed_artifact_names, [
      "二十四节气和对应要吃的时蔬.xlsx",
      "二十四节气和对应要吃的时蔬.pdf",
    ]);
    assert.deepEqual(detail.body.session.metadata.mission_requested_outputs, [
      "二十四节气和对应要吃的时蔬.xlsx",
      "二十四节气和对应要吃的时蔬.pdf",
    ]);
    assert.deepEqual(detail.body.session.metadata.missing_artifact_names, []);
    assert.equal(detail.body.task_checkpoint.status, "completed");
    const artifacts = (detail.body.messages as Array<Record<string, any>>)
      .filter((message) => message.kind === "artifact_card");
    const artifactNames = artifacts.map((message) => message.content?.name);
    assert.deepEqual(artifactNames, [
      "二十四节气和对应要吃的时蔬.xlsx",
      "二十四节气和对应要吃的时蔬.pdf",
    ]);
    for (const artifact of artifacts) {
      const download = await fetch(`${server.baseUrl}${artifact.content?.storage_uri}`);
      assert.equal(download.status, 200);
    }

    const generationCountBeforeSharedBatch = generationSystems.length;
    const workerCountBeforeSharedBatch = workerInputs.length;
    const sharedCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create Word and PDF",
      provider_connection_id: "multi-artifact-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sharedSessionId = String(sharedCreated.body.session.session_id);
    const sharedDeltas: string[] = [];
    await server.app.locals.streamConversationTurn({
      sessionId: sharedSessionId,
      content: "能帮我生成两个文件？\n一个word文档\n一个pdf文档\n两个都记录二十四节气和对应的时蔬使用建议",
      providerConnectionId: "multi-artifact-glm",
      model: "glm-5.2",
      onDelta: (delta: string) => {
        sharedDeltas.push(delta);
      },
      onDesktopCapability: async (request: {
        session_id: string;
        action_id: string;
        capability_id?: string;
      }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer multi-artifact-approval" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.equal(
      generationSystems.length - generationCountBeforeSharedBatch,
      1,
      "Word and PDF with the same business content must share one Provider generation.",
    );
    assert.equal(workerInputs.length - workerCountBeforeSharedBatch, 2);
    assert.equal(workerInputs.at(-2)?.outputName, "二十四节气和对应的时蔬使用建议.docx");
    assert.equal(workerInputs.at(-1)?.outputName, "二十四节气和对应的时蔬使用建议.pdf");
    assert.equal(workerInputs.at(-2)?.content, workerInputs.at(-1)?.content);
    assert.equal(sharedDeltas.length, 2, "Each completed artifact must stream to Desktop immediately.");
    assert.match(sharedDeltas[0], /\.docx/u);
    assert.match(sharedDeltas[1], /\.pdf/u);
    const sharedDetail = await getJson(`${server.baseUrl}/api/sessions/${sharedSessionId}`);
    assert.equal(sharedDetail.body.session.status, "completed");
    assert.deepEqual(sharedDetail.body.session.metadata.completed_artifact_names, [
      "二十四节气和对应的时蔬使用建议.docx",
      "二十四节气和对应的时蔬使用建议.pdf",
    ]);
  } finally {
    await server.close();
  }
});

test("a completeness follow-up resumes only the missing artifact and keeps the Task open until then", async () => {
  resetTestRoot();
  let spreadsheetGenerations = 0;
  let workerAttempts = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const system = providerInstructionText((body || {}) as Record<string, unknown>);
    const isFileGeneration = /Output file name:/u.test(system);
    const isSpreadsheet = /Output file name: 二十四节气和对应要吃的时蔬\.xlsx/u.test(system);
    if (isSpreadsheet) spreadsheetGenerations += 1;
    const text = !isFileGeneration
      ? "你好，缺失的文件仍需要继续生成。"
      : isSpreadsheet
      ? [
          '<my-mate-file name="二十四节气和对应要吃的时蔬.xlsx">',
          JSON.stringify({
            sheet_name: "二十四节气",
            columns: ["序号", "节气", "时蔬"],
            rows: [[1, "立春", "春笋"]],
          }),
          "</my-mate-file>",
        ].join("\n")
      : [
          '<my-mate-file name="二十四节气和对应要吃的时蔬.pdf">',
          "# 二十四节气和对应要吃的时蔬",
          "1. 立春 - 春笋",
          "</my-mate-file>",
        ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n", "ascii");
  const server = await startTestServer({
    desktopBridgeToken: "missing-artifact-approval",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      run: async (input) => {
        workerAttempts += 1;
        if (workerAttempts === 1) {
          throw new ArtifactWorkerError("artifact_worker_docker_unavailable", "Docker Desktop is not running.");
        }
        return {
          outputName: input.outputName,
          mimeType: "application/pdf",
          content: pdf,
          extractedText: "二十四节气和对应要吃的时蔬\n1. 立春 - 春笋",
          previewPdf: pdf,
          sha256: "continued-pdf-digest",
          workerVersion: "test-worker",
          validation: { page_count: 1 },
        };
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "missing-artifact-glm",
      name: "Missing Artifact GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "missing-artifact-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/missing-artifact-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create two seasonal-term files",
      provider_connection_id: "missing-artifact-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const approve = async (request: { session_id: string; action_id: string; capability_id?: string }) => {
      assert.notEqual(getSession(request.session_id)?.status, "completed", "registering an existing filename must not complete a turn before its Worker approval");
      const response = await postJson(
        `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
        { status: "approved", capability_id: request.capability_id },
        { authorization: "Bearer missing-artifact-approval" },
      );
      assert.equal(response.status, 200);
    };

    await server.app.locals.streamConversationTurn({
      sessionId,
      content: "帮我生成两个文档，一个是excel，一个是PDF，记录二十四节气和对应要吃的时蔬",
      providerConnectionId: "missing-artifact-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    const incomplete = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(incomplete.body.session.status, "waiting_human");
    assert.deepEqual(incomplete.body.session.metadata.requested_artifact_names, [
      "二十四节气和对应要吃的时蔬.xlsx",
      "二十四节气和对应要吃的时蔬.pdf",
    ]);
    assert.deepEqual(incomplete.body.session.metadata.completed_artifact_names, ["二十四节气和对应要吃的时蔬.xlsx"]);
    assert.deepEqual(incomplete.body.session.metadata.missing_artifact_names, ["二十四节气和对应要吃的时蔬.pdf"]);
    assert.equal(incomplete.body.task_checkpoint.status, "waiting_human");

    await server.app.locals.streamConversationTurn({
      sessionId,
      content: "hi",
      providerConnectionId: "missing-artifact-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    const stillIncomplete = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(stillIncomplete.body.session.status, "waiting_human");
    assert.deepEqual(stillIncomplete.body.session.metadata.missing_artifact_names, ["二十四节气和对应要吃的时蔬.pdf"]);
    assert.equal(stillIncomplete.body.task_checkpoint.status, "waiting_human");

    await server.app.locals.streamConversationTurn({
      sessionId,
      content: "为什么不是生成一份xlsx，一份pdf?",
      providerConnectionId: "missing-artifact-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    const completed = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(completed.body.session.status, "completed");
    assert.deepEqual(completed.body.session.metadata.missing_artifact_names, []);
    assert.equal(completed.body.task_checkpoint.status, "completed");
    assert.equal(spreadsheetGenerations, 1, "The completed XLSX must not be generated again.");
    assert.equal(workerAttempts, 2);
    const artifactNames = (completed.body.messages as Array<Record<string, any>>)
      .filter((message) => message.kind === "artifact_card")
      .map((message) => message.content?.name);
    assert.deepEqual(artifactNames, [
      "二十四节气和对应要吃的时蔬.xlsx",
      "二十四节气和对应要吃的时蔬.pdf",
    ]);
    assert.equal(artifactNames.includes("为什么不是.pdf"), false);
  } finally {
    await server.close();
  }
});

test("Desktop approval runs the Artifact Worker for DOCX creation and source-preserving PDF conversion", async () => {
  resetTestRoot();
  let generationCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    assert.equal(body.tools, undefined, "approved Worker content preparation must not run another file tool");
    generationCalls += 1;
    const text = '<my-mate-file name="report.docx"># Quarterly report\n\nVerified worker content.\n</my-mate-file>';
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const docx = Buffer.from(zipSync({
    "[Content_Types].xml": strToU8("<Types/>") ,
    "word/document.xml": strToU8("<document><p>Verified worker content.</p></document>"),
  }));
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n", "ascii");
  const workerInputs: Array<Record<string, unknown>> = [];
  const server = await startTestServer({
    desktopBridgeToken: "artifact-worker-approval",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      run: async (input) => {
        workerInputs.push(input as unknown as Record<string, unknown>);
        const isPdf = input.outputName.endsWith(".pdf");
        return {
          outputName: input.outputName,
          mimeType: isPdf
            ? "application/pdf"
            : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          content: isPdf ? pdf : docx,
          extractedText: "Quarterly report\nVerified worker content.",
          previewPdf: pdf,
          sha256: isPdf ? "pdf-digest" : "docx-digest",
          workerVersion: "test-worker",
          validation: isPdf ? { page_count: 1 } : { paragraph_count: 2 },
        };
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-worker-glm",
      name: "Artifact Worker GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-worker-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-worker-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a report",
      provider_connection_id: "artifact-worker-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const approve = async (request: { session_id: string; action_id: string; capability_id?: string }) => {
      const response = await postJson(
        `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
        { status: "approved", capability_id: request.capability_id },
        { authorization: "Bearer artifact-worker-approval" },
      );
      assert.equal(response.status, 200);
      assert.notEqual(getSession(request.session_id)?.status, "completed", "an existing filename must not complete the new turn before Worker execution");
    };
    const first = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "Generate report.docx and export the complete Word file",
      providerConnectionId: "artifact-worker-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    assert.match(String(first.assistantMessage.content.text), /Download report\.docx/u);
    assert.equal(generationCalls, 1);
    assert.match(String(workerInputs[0]?.content), /Verified worker content/u);
    const firstDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const docxArtifact = (firstDetail.body.messages as Array<Record<string, any>>).find(
      (message) => message.kind === "artifact_card" && message.content?.name === "report.docx",
    );
    assert.ok(docxArtifact);
    const docxPreview = await getJson(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${docxArtifact.content.artifact_id}`,
    );
    assert.equal(docxPreview.body.preview_kind, "pdf");
    const previewResponse = await fetch(`${server.baseUrl}${docxPreview.body.preview_uri}`);
    assert.equal(previewResponse.status, 200);
    assert.equal(Buffer.from(await previewResponse.arrayBuffer()).subarray(0, 5).toString("ascii"), "%PDF-");
    const docxDownload = await fetch(`${server.baseUrl}${docxArtifact.content.storage_uri}`);
    assert.deepEqual([...Buffer.from(await docxDownload.arrayBuffer()).subarray(0, 2)], [0x50, 0x4b]);

    const converted = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "Convert it to PDF",
      providerConnectionId: "artifact-worker-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    assert.match(String(converted.assistantMessage.content.text), /Download report\.pdf/u);
    assert.equal(generationCalls, 1, "A deterministic format conversion must not call the model again.");
    assert.equal(workerInputs[1]?.preferSourceConversion, true);
    assert.equal((workerInputs[1]?.sourceContent as Buffer).subarray(0, 2).toString("ascii"), "PK");
    const convertedDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const pdfArtifact = (convertedDetail.body.messages as Array<Record<string, any>>).find(
      (message) => message.kind === "artifact_card" && message.content?.name === "report.pdf",
    );
    assert.ok(pdfArtifact);
    const pdfDownload = await fetch(`${server.baseUrl}${pdfArtifact.content.storage_uri}`);
    assert.equal(Buffer.from(await pdfDownload.arrayBuffer()).subarray(0, 5).toString("ascii"), "%PDF-");

    const generationCallsBeforeRepair = generationCalls;
    const repaired = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "为什么里面的内容都是乱码？",
      providerConnectionId: "artifact-worker-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    assert.match(String(repaired.assistantMessage.content.text), /report_v1\.pdf/u);
    assert.equal(generationCalls, generationCallsBeforeRepair, "A rendering repair with extractable source text must not call the model.");
    assert.equal(workerInputs[2]?.outputName, "report.pdf");
    assert.equal(workerInputs[2]?.preferSourceConversion, false);
    assert.match(String(workerInputs[2]?.content), /Verified worker content/u);

    const regenerated = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "帮我重新生成了吗",
      providerConnectionId: "artifact-worker-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    assert.match(String(regenerated.assistantMessage.content.text), /report_v2\.pdf/u);
    assert.equal(generationCalls, generationCallsBeforeRepair, "Regenerating the latest verified artifact must not call the model.");
    assert.equal(workerInputs[3]?.outputName, "report_v1.pdf");
    const repairedDetail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.notEqual(repairedDetail.body.session.current_goal, "帮我重新生成了吗");

    const uploadedSession = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Convert an uploaded document",
      provider_connection_id: "artifact-worker-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const uploadedSessionId = String(uploadedSession.body.session.session_id);
    const uploaded = await postJson(`${server.baseUrl}/api/sessions/${uploadedSessionId}/attachments`, {
      name: "uploaded.docx",
      storage_uri: "browser-file://uploaded.docx",
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size_bytes: docx.byteLength,
      kind: "context",
      metadata: {
        source: "studio_conversation_upload",
        uploaded_binary_content_base64: docx.toString("base64"),
        encoding: "base64",
      },
    });
    assert.equal(uploaded.status, 201);
    await server.app.locals.streamConversationTurn({
      sessionId: uploadedSessionId,
      content: "Convert the attached document to PDF",
      providerConnectionId: "artifact-worker-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: approve,
    });
    assert.equal(generationCalls, 1, "Uploaded binary conversion must not call the model.");
    assert.equal(workerInputs[4]?.sourceName, "uploaded.docx");
    assert.equal((workerInputs[4]?.sourceContent as Buffer).subarray(0, 2).toString("ascii"), "PK");
    assert.equal(workerInputs[4]?.preferSourceConversion, true);
    const staleContract = getSession(sessionId)!;
    staleContract.metadata = { ...staleContract.metadata, requested_artifact_names: ["stale.xlsx", "stale.md"], mission_requested_outputs: ["stale.xlsx", "stale.md"] };
    saveSession(staleContract);
    const literal = "# 原样报告\n\n金额 133604 分。revenue_cents 保留下划线。";
    const literalResult = await server.app.locals.streamConversationTurn({
      sessionId,
      content: `请将下列 Markdown 原样生成 literal.pdf。\n\n${literal}`,
      providerConnectionId: "artifact-worker-glm", model: "glm-5.2",
      onDelta: () => {}, onDesktopCapability: approve,
    });
    assert.match(String(literalResult.assistantMessage.content.text), /literal\.pdf/u);
    assert.equal(generationCalls, 1, "Verbatim supplied Markdown needs Worker approval, not another model generation.");
    assert.equal(workerInputs[5]?.content, literal);
    assert.deepEqual(getSession(sessionId)?.metadata.requested_artifact_names, ["literal.pdf"], "a fresh file request must not inherit missing files from an older scope");
  } finally {
    await server.close();
  }
});

test("handwritten PDF payloads are rejected and repaired before the Artifact Worker runs", async () => {
  resetTestRoot();
  let generationCalls = 0;
  const generationSystems: string[] = [];
  const workerContents: string[] = [];
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    assert.equal(body.tools, undefined, "content repair must remain within the already approved Worker action");
    generationCalls += 1;
    generationSystems.push(providerInstructionText((body || {}) as Record<string, unknown>));
    const text = generationCalls === 1
      ? [
          '<my-mate-file name="solar-terms.pdf">',
          "%PDF-1.7",
          "1 0 obj <</Type /Catalog>> endobj",
          "xref",
          "0 2",
          "trailer <</Root 1 0 R>>",
          "startxref",
          "42",
          "%%EOF",
          "</my-mate-file>",
        ].join("\n")
      : [
          '<my-mate-file name="solar-terms.pdf">',
          "# \u5341\u4e8c\u8282\u6c14",
          "",
          "\u7acb\u6625\u3001\u60ca\u86f0\u3001\u6e05\u660e\u3001\u7acb\u590f\u3001\u8292\u79cd\u3001\u5c0f\u6691\u3001\u7acb\u79cb\u3001\u767d\u9732\u3001\u5bd2\u9732\u3001\u7acb\u51ac\u3001\u5927\u96ea\u3001\u5c0f\u5bd2\u3002",
          "</my-mate-file>",
        ].join("\n");
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":80}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n", "ascii");
  const server = await startTestServer({
    desktopBridgeToken: "artifact-worker-pdf-repair",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      run: async (input) => {
        workerContents.push(String(input.content || ""));
        return {
          outputName: input.outputName,
          mimeType: "application/pdf",
          content: pdf,
          extractedText: "\u5341\u4e8c\u8282\u6c14\n\u7acb\u6625",
          previewPdf: pdf,
          sha256: "pdf-repair-digest",
          workerVersion: "test-worker",
          validation: { page_count: 1, embedded_font_count: 1, render_ink_pixels: 500 },
        };
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-pdf-repair-glm",
      name: "Artifact PDF Repair GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-pdf-repair-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-pdf-repair-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a PDF",
      provider_connection_id: "artifact-pdf-repair-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "\u751f\u6210\u4e00\u4e2a\u5341\u4e8c\u8282\u6c14\u7684 solar-terms.pdf \u6587\u4ef6",
      providerConnectionId: "artifact-pdf-repair-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer artifact-worker-pdf-repair" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.match(String(result.assistantMessage.content.text), /solar-terms\.pdf/u);
    assert.equal(generationCalls, 2);
    assert.match(generationSystems[0] || "", /Never handwrite PDF objects/u);
    assert.match(generationSystems[1] || "", /semantic repair round 1/u);
    assert.deepEqual(workerContents.length, 1);
    assert.doesNotMatch(workerContents[0] || "", /^%PDF-/u);
    assert.match(workerContents[0] || "", /\u5341\u4e8c\u8282\u6c14/u);
  } finally {
    await server.close();
  }
});

test("Artifact Worker preflight failure stops before model generation", async () => {
  resetTestRoot();
  let generationCalls = 0;
  let preflightCalls = 0;
  let workerCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    generationCalls += 1;
    return new Response(JSON.stringify({ error: "The provider must not be called." }), { status: 500 });
  };
  const server = await startTestServer({
    desktopBridgeToken: "artifact-worker-preflight",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      preflight: async () => {
        preflightCalls += 1;
        throw new ArtifactWorkerError(
          "artifact_worker_image_unavailable",
          "Artifact Worker image my-mate-artifact-worker:0.1.0 is not available locally.",
        );
      },
      run: async () => {
        workerCalls += 1;
        throw new Error("Worker must not run after a failed preflight.");
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-worker-preflight-glm",
      name: "Artifact Worker Preflight GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-worker-preflight-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-worker-preflight-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a PDF",
      provider_connection_id: "artifact-worker-preflight-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "Generate a PDF about the 12 solar terms",
      providerConnectionId: "artifact-worker-preflight-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer artifact-worker-preflight" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.equal(preflightCalls, 1);
    assert.equal(generationCalls, 0);
    assert.equal(workerCalls, 0);
    assert.match(String(result.assistantMessage.content.text), /not available locally/u);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "waiting_human");
    assert.equal(detail.body.session.metadata.latest_artifact_worker_error_code, "artifact_worker_image_unavailable");
    assert.equal(detail.body.wait_state.category, "workspace_runtime");
    assert.equal(detail.body.wait_state.reason, "artifact_worker_image_unavailable");
    assert.match(detail.body.wait_state.next_action, /Build or install/u);
    assert.doesNotMatch(detail.body.wait_state.next_action, /verify/iu);
  } finally {
    await server.close();
  }
});

test("Artifact Worker execution failure clears the delivery contract and fails the Task", async () => {
  resetTestRoot();
  let generationCalls = 0;
  let preflightCalls = 0;
  let workerCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    generationCalls += 1;
    const text = '<my-mate-file name="report.docx"># Quarterly report\n\nVerified source content.\n</my-mate-file>';
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    desktopBridgeToken: "artifact-worker-run-failure",
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
    artifactWorker: {
      preflight: async () => {
        preflightCalls += 1;
      },
      run: async () => {
        workerCalls += 1;
        throw new ArtifactWorkerError(
          "artifact_worker_execution_failed",
          "Artifact Worker failed while rendering the document.",
        );
      },
    },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-worker-run-failure-glm",
      name: "Artifact Worker Run Failure GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-worker-run-failure-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-worker-run-failure-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a report",
      provider_connection_id: "artifact-worker-run-failure-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "Generate report.docx and export the complete Word file",
      providerConnectionId: "artifact-worker-run-failure-glm",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: { session_id: string; action_id: string; capability_id?: string }) => {
        const response = await postJson(
          `${server.baseUrl}/api/internal/desktop/sessions/${request.session_id}/conversation-actions/${request.action_id}/result`,
          { status: "approved", capability_id: request.capability_id },
          { authorization: "Bearer artifact-worker-run-failure" },
        );
        assert.equal(response.status, 200);
      },
    });
    assert.match(String(result.assistantMessage.content.text), /failed while rendering/u);
    assert.equal(preflightCalls, 1);
    assert.equal(generationCalls, 1);
    assert.equal(workerCalls, 1);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "failed");
    assert.equal(detail.body.task_checkpoint.status, "failed");
    assert.equal(detail.body.task_checkpoint.reason, "unrecoverable_error");
    assert.deepEqual(detail.body.session.metadata.missing_artifact_names, []);
    assert.doesNotMatch(detail.body.wait_state.next_action, /Generate and verify the remaining files/iu);
  } finally {
    await server.close();
  }
});

test("artifact progress promises remain incomplete when no verified output exists", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const system = JSON.stringify(providerInstructionText(body as Record<string, unknown>));
    const text = system.includes("FILE_OPERATION_CLASSIFICATION")
      ? '{"operation":"none","output_format":"worker","target_language_code":null,"requested_output_name":null,"confidence":0.99,"reason":"question only"}'
      : "请稍等，正在生成 PDF 文件。";
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-promise-glm",
      name: "Artifact Promise GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-promise-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-promise-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Inspect PDF rendering",
      provider_connection_id: "artifact-promise-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      content: "PDF 文件为什么显示异常？",
      providerConnectionId: "artifact-promise-glm",
      model: "glm-5.2",
      onDelta: () => {},
    });
    assert.match(String(result.assistantMessage.content.text), /本轮保持未完成/u);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "waiting_human");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "artifact_output_incomplete");
    assert.equal(detail.body.task_checkpoint.status, "waiting_human");
    const invocations = await getJson(
      `${server.baseUrl}/api/skill-host/invocations?session_id=${encodeURIComponent(sessionId)}`,
    );
    const invocation = (invocations.body.items as Array<Record<string, any>>)
      .find((item) => item.skill_id === "artifact-pdf");
    assert.equal(invocation?.status, "failed");
    assert.equal(invocation?.verification_status, "failed");
    assert.equal(invocation?.error_code, "skill_artifact_output_unverified");
  } finally {
    await server.close();
  }
});

// Session 8wnm9r: a research worker opened with "我现在开始调研…", ran its tools and
// then delivered a complete report, yet the turn was held as an unfinished
// artifact promise because the guard matched the opening narration.
for (const fixture of [
  { name: "opening narration before a finished answer is not an unfinished artifact promise", incomplete: false,
    closing: "## 上海 AI 工程师薪酬调研\n\n算法工程师月薪中位数为 35K，来源已在下方列出，未取得证据的岗位已标注缺口。" },
  { name: "a closing wait message after tool use still leaves the turn incomplete", incomplete: true,
    closing: "请稍等，我现在开始整理结果。" },
]) test(fixture.name, async () => {
  resetTestRoot();
  let toolRounds = 0;
  const sse = (events: string[]) => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n';
  const textDelta = (text: string, index = 0) =>
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index, delta: { type: "text_delta", text } })}\n\n`;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (JSON.stringify(providerInstructionText(body)).includes("FILE_OPERATION_CLASSIFICATION")) {
      return sse([start, textDelta('{"operation":"none","output_format":"worker","target_language_code":null,"requested_output_name":null,"confidence":0.99,"reason":"question only"}'),
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n']);
    }
    const exposed: string[] = Array.isArray(body.tools) ? body.tools.map((tool: Record<string, any>) => String(tool.name || tool.function?.name)) : [];
    if (toolRounds === 0 && exposed.length) {
      toolRounds += 1;
      const toolName = exposed.includes("web_fetch") ? "web_fetch" : exposed[0];
      return sse([start, textDelta("我现在开始调研上海 AI 工程师的薪酬数据。"),
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "lookup-1", name: toolName } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ url: "https://salary.example/shanghai" }) } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}}\n\n']);
    }
    return sse([start, textDelta(fixture.closing),
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":60}}\n\n']);
  };
  let executedTools = 0;
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch, toolExecutor: async ({ call }) => {
      executedTools += 1;
      return { tool_call_id: call.id, tool_name: call.name, action_id: `action-${call.id}`, is_error: false,
        content: { ok: true, url: "https://salary.example/shanghai", content: "上海算法工程师月薪中位数 35K（2026 年在招职位统计）。" } };
    } },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "narration-glm", name: "Narration GLM", agent_runtime: "glm", provider: "anthropic-compatible",
      protocol: "anthropic-messages", base_url: "https://provider.example", models: ["glm-5.2"], default_model: "glm-5.2",
      credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "narration-secret", status: "active", metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/narration-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "上海算法工程师薪酬", provider_connection_id: "narration-glm", model: "glm-5.2", defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const result = await server.app.locals.streamConversationTurn({
      sessionId, content: "上海算法工程师的月薪中位数是多少？", providerConnectionId: "narration-glm", model: "glm-5.2", onDelta: () => {},
    });
    assert.equal(executedTools, 1, "the fixture must exercise a tool round before the closing text");
    const text = String(result.assistantMessage.content.text);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const intent = detail.body.session.metadata.latest_orchestrator_intent;
    if (fixture.incomplete) {
      assert.match(text, /本轮保持未完成/u);
      assert.equal(intent, "artifact_output_incomplete");
    } else {
      assert.doesNotMatch(text, /本轮保持未完成/u);
      assert.notEqual(intent, "artifact_output_incomplete");
      assert.match(text, /月薪中位数为 35K/u);
    }
  } finally {
    await server.close();
  }
});

test("provider artifact claims are rejected when no generated artifact was persisted", async () => {
  resetTestRoot();
  const fakeArtifactId = "att_20260714T095500000Z_000_frflow";
  let claimedSessionId = "not-created-yet";
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      stop_reason: "end_turn",
      content: [{
        type: "text",
        text: `File created: [Download result.md](http://127.0.0.1:6374/api/sessions/${claimedSessionId}/artifacts/${fakeArtifactId}/download)`,
      }],
      usage: { input_tokens: 20, output_tokens: 30 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });

  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "artifact-claim-glm",
      name: "Artifact Claim GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524_288,
      max_output_tokens: 65_536,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 8,
      max_tool_rounds: 32,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "artifact-claim-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/artifact-claim-glm/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Inspect the current task state.",
      provider_connection_id: "artifact-claim-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    claimedSessionId = sessionId;

    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "What happened in the last step?",
      provider_connection_id: "artifact-claim-glm",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);

    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "waiting_human");
    assert.equal(detail.body.session.metadata.latest_orchestrator_intent, "artifact_claim_rejected");
    assert.deepEqual(detail.body.session.metadata.rejected_artifact_ids, [fakeArtifactId]);
    const messages = detail.body.messages as Array<Record<string, any>>;
    const assistant = [...messages].reverse().find(
      (message) => message.role === "orchestrator" && message.kind === "text",
    );
    assert.match(String(assistant?.content?.text || ""), /no matching server artifact exists/i);
    assert.equal(assistant?.content?.completion_contract?.status, "incomplete");
    assert.doesNotMatch(String(assistant?.content?.text || ""), new RegExp(fakeArtifactId));
    assert.equal(messages.some((message) => message.kind === "artifact_card"), false);
    assert.deepEqual((await getJson(`${server.baseUrl}/api/sessions/${sessionId}/attachments`)).body.items, []);

    const fakeDownload = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/artifacts/${fakeArtifactId}/download`,
    );
    assert.equal(fakeDownload.status, 404);
  } finally {
    await server.close();
  }
});

test("new code files are generated without requiring a source attachment", async () => {
  resetTestRoot();
  let generationSystem = "";
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    generationSystem = providerInstructionText((body || {}) as Record<string, unknown>);
    const text = '<my-mate-file name="Main.java">public class Main { public static void main(String[] args) {} }\n</my-mate-file>';
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "new-code-file",
      name: "New code file",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "fixture-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/new-code-file/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a small Java program",
      provider_connection_id: "new-code-file",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Generate Main.java and export it as a file",
      provider_connection_id: "new-code-file",
      model: "glm-5.2",
    });
    assert.equal(turn.status, 201);
    assert.match(generationSystem, /Create a complete new file/);
    assert.doesNotMatch(generationSystem, /(?:Modify|Transform) the complete source file/);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    const artifact = (detail.body.messages as Array<Record<string, any>>).find(
      (message) => message.kind === "artifact_card" && message.content?.name === "Main.java",
    );
    assert.ok(artifact);
    const preview = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/artifacts/${artifact?.content?.artifact_id}`);
    assert.equal(preview.body.preview_kind, "text");
    assert.match(String(preview.body.content), /public class Main/);
  } finally {
    await server.close();
  }
});

test("binary file requests create a pending Artifact Worker approval instead of accepting an acknowledgement", async () => {
  resetTestRoot();
  let providerCalled = false;
  const server = await startTestServer({
    conversation: {
      fetchImpl: async () => {
        providerCalled = true;
        throw new Error("Provider should not be called for a Worker binary request.");
      },
    },
  });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a report",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const turn = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Generate report.pdf and export the complete file",
    });
    assert.equal(turn.status, 201);
    assert.equal(providerCalled, false);
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.status, "waiting_human");
    assert.equal(detail.body.session.latest_orchestrator_intent, "artifact_worker_approval_required");
    assert.equal(detail.body.session.metadata.requested_artifact_name, "report.pdf");
    const text = (detail.body.messages as Array<Record<string, any>>)
      .filter((message) => message.role === "orchestrator" && message.kind === "text")
      .at(-1)?.content?.text;
    assert.match(String(text), /Artifact Worker/);
    assert.doesNotMatch(String(text), /start generating|稍等/u);

    const unknownCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a custom binary package",
      defer_conversation_reply: true,
    });
    const unknownSessionId = String(unknownCreated.body.session.session_id);
    await postJson(`${server.baseUrl}/api/sessions/${unknownSessionId}/messages`, {
      content: "Generate bundle.acmebin and export the complete file",
    });
    const unknownDetail = await getJson(`${server.baseUrl}/api/sessions/${unknownSessionId}`);
    assert.equal(unknownDetail.body.session.latest_orchestrator_intent, "artifact_worker_approval_required");
    assert.equal(unknownDetail.body.session.metadata.requested_artifact_name, "bundle.acmebin");
    assert.equal(unknownDetail.body.session.metadata.requested_artifact_mime_type, "application/octet-stream");

    const multiCreated = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create multiple reports",
      defer_conversation_reply: true,
    });
    const multiSessionId = String(multiCreated.body.session.session_id);
    await postJson(`${server.baseUrl}/api/sessions/${multiSessionId}/messages`, {
      content: "\u751f\u6210\u5341\u4e8c\u8282\u6c14\u7684 Excel \u548c Word \u6587\u6863",
    });
    const multiDetail = await getJson(`${server.baseUrl}/api/sessions/${multiSessionId}`);
    assert.equal(multiDetail.body.session.status, "waiting_human");
    assert.equal(multiDetail.body.session.latest_orchestrator_intent, "artifact_worker_batch_approval_required");
    assert.deepEqual(multiDetail.body.session.metadata.requested_artifact_names, [
      "十二节气.xlsx",
      "十二节气.docx",
    ]);
    assert.equal(
      (multiDetail.body.messages as Array<Record<string, any>>).some((message) => message.kind === "artifact_card"),
      false,
    );
    assert.equal(providerCalled, false, "HTTP fallback must not generate only the first item in a mixed batch.");
  } finally {
    await server.close();
  }
});
