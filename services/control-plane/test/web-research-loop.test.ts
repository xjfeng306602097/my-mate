import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";

import { getCapabilityRegistry } from "../src/capability-registry.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { setWebRequestForTests } from "../src/web-capabilities.js";
import { resetTestRoot } from "./helpers.js";

const directoryUrl = "https://official.example/growth/";
const workbookUrl = "https://official.example/growth/files/official-growth-table.xlsx";

function xlsxFixture(): Uint8Array {
  return zipSync({
    "xl/workbook.xml": strToU8('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Official table" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Age months</t></is></c><c r="B1" t="inlineStr"><is><t>P50 height cm</t></is></c></row><row r="2"><c r="A2"><v>48</v></c><c r="B2"><v>101.2</v></c></row></sheetData></worksheet>'),
  });
}

function webResponse(url: string, contentType: string, body: string | Uint8Array) {
  return Promise.resolve({
    url,
    status: 200,
    headers: { "content-type": contentType },
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  });
}

test("salary research pivots from a masked HTTP 200 page and accepts the proposal quote schema", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  const rows = [1, 2].map(id => ({ company: `深圳示例科技${id}公司`, position: "大模型算法工程师", city: "深圳",
    salary_range: "20-40K/月", salary_unit: "K/月", quote: "20-40K/月", source_url: `https://employer.example/jobs/detail/${id}`, access_date: "2026-11-15" }));
  const urls: string[] = [];
  setWebRequestForTests(async input => {
    const url = String(input.url); urls.push(url);
    const row = rows.find(item => item.source_url === url);
    return webResponse(url, "text/html", `<main><h1>大模型算法工程师</h1><p>深圳 ${row?.company || "不可读公司"}</p><p>${row?.quote || "**-**元"}</p><p>${"岗位职责与要求：训练推理优化。".repeat(250)}</p><h2>公司介绍</h2><p>公司注册资本由1000万元增加到5000万。</p><h2>工商信息</h2><p>注册资本 5158万元人民币</p><h2>相似职位</h2><p>其他岗位 30-50K/月</p></main>`);
  });
  try {
    host.discover();
    const connection = upsertProviderConnection({ connection_id: "salary-pivot", name: "Salary pivot", agent_runtime: "glm", protocol: "openai-compatible",
      base_url: "https://provider.example/v1", models: ["salary-model"], default_model: "salary-model", api_key: "fixture-key", max_tool_rounds: 8, status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "salary-model" });
    const session = createSession({ initial_message: "调研深圳公开招聘岗位薪资，至少2条网页正文可核验样本。", provider_connection_id: connection.connection_id, model: "salary-model" });
    let rounds = 0;
    const result = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), allowedToolNames: ["web_fetch"],
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (rounds === 1) {
          const failed = JSON.parse(body.messages.filter((message: { role: string }) => message.role === "tool").at(-1).content);
          assert.equal(failed.ok, false);
          assert.equal(failed.code, "web_fetch_required_evidence_missing");
          assert.match(failed.recovery_hint, /different source/u);
          assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === "web_fetch"));
        }
        const url = ["https://masked.example/jobdetail/1", ...rows.map(row => row.source_url)][rounds++];
        return Response.json({ model: "salary-model", choices: [{ message: url
          ? { role: "assistant", content: null, tool_calls: [{ id: `read-${rounds}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url }) } }] }
          : { role: "assistant", content: JSON.stringify({ city: "深圳", samples: rows }) }, finish_reason: url ? "tool_calls" : "stop" }] });
      } });
    assert.equal(rounds, 4);
    assert.equal(urls.length, 3);
    assert.equal(result.evidence.completion_contract.status, "satisfied", result.evidence.completion_contract.reason);
    const actions = listConversationActions(session.session_id).filter(action => action.tool_name === "web_fetch");
    assert.deepEqual(actions.map(action => action.status), ["failed", "succeeded", "succeeded"]);
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("Web research keeps tools after search and fetched pages until the model finishes", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  const requests: Array<Record<string, any>> = [];
  const webRequests: string[] = [];
  const sourceUrl = "https://weather.example/guangzhou";
  const query = "联网研究广州今天的天气，分别核实逐小时变化与预警，并给出活动建议";
  setWebRequestForTests(async input => {
    const url = String(input.url);
    webRequests.push(url);
    if (url.includes("so.com")) return await webResponse(url, "text/html",
      `<ul class="result"><li class="res-list"><h3 class="res-title"><a href="${sourceUrl}" data-mdurl="${sourceUrl}">广州7天天气预报</a></h3><p class="res-desc">5天前发布</p></li></ul>`);
    return await webResponse(url, "text/html", `<main><h1>Guangzhou weather</h1><p>Today: 28°C, cloudy. Updated 2026-10-10.</p></main>`);
  });
  try {
    host.discover();
    const connection = upsertProviderConnection({ connection_id: "normal-web-loop", name: "Normal Web loop", agent_runtime: "glm",
      provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example/v1", models: ["normal-web-model"],
      default_model: "normal-web-model", api_key: "fixture-key", max_tool_rounds: 8, status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      detail: "fixture", duration_ms: 1, model: "normal-web-model" });
    const session = createSession({ initial_message: query, provider_connection_id: connection.connection_id, model: "normal-web-model" });
    const projection = projectConversationCapabilities({ message: query, mode: "direct", requiresDag: false });
    assert.equal(projection.finalization_mode, "agent_loop");
    assert.equal(projection.max_tool_rounds, undefined);
    const calls = [
      { name: "web_search", arguments: { query: "广州天气", limit: 3 } },
      { name: "web_fetch", arguments: { url: sourceUrl } },
      { name: "web_fetch", arguments: { url: `${sourceUrl}/hourly` } },
      { name: "web_fetch", arguments: { url: `${sourceUrl}/warnings` } },
    ];
    const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
      allowedToolNames: projection.allowed_tool_names!, capabilityProjection: projection,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        requests.push(body);
        assert.ok(body.tools?.some((tool: Record<string, any>) => tool.function?.name === "web_fetch"));
        if (requests.length === 2) {
          const searchResult = body.messages.find((message: Record<string, any>) => message.role === "tool");
          const content = JSON.parse(searchResult.content);
          assert.equal(content.results[0].url, sourceUrl);
          assert.equal(content.attempts, undefined);
        }
        const call = calls[requests.length - 1];
        return Response.json({ model: "normal-web-model", choices: [{ message: call
          ? { role: "assistant", content: null, tool_calls: [{ id: `web-step-${requests.length}`, type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
          : { role: "assistant", content: `广州今天28°C，多云，适合散步。来源：${sourceUrl}` }, finish_reason: call ? "tool_calls" : "stop" }] });
      },
    });
    assert.equal(requests.length, 5);
    assert.equal(webRequests.length, 4);
    assert.equal(reply.evidence.tool_rounds, 4);
    assert.equal(reply.evidence.tool_round_limit_reached, false);
    assert.equal(reply.evidence.semantic_repair_rounds, 0);
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.doesNotMatch(String(requests[0].messages[0]?.content || ""), /Skill catalog|Automatic routing means|DOCX\/PDF\/PPTX\/XLSX/u);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

// Integration test: the real Provider loop drives the real Web tool executor;
// no HTTP server, Desktop application, or GUI is started.
test("web research loop follows an extracted official workbook link to document evidence", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  const webRequests: string[] = [];
  const providerRequests: Array<Record<string, unknown>> = [];
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    webRequests.push(url);
    if (url === directoryUrl) {
      return await webResponse(url, "text/html", '<main><h1>Official growth references</h1><a href="files/official-growth-table.xlsx">Download official XLSX table</a></main>');
    }
    if (url === workbookUrl) {
      return await webResponse(url, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsxFixture());
    }
    throw new Error(`Unexpected web URL: ${url}`);
  });
  try {
    host.discover();
    const connection = upsertProviderConnection({
      connection_id: "web-research-loop-provider",
      name: "web-research-loop-provider",
      agent_runtime: "codex",
      provider: "openai-compatible",
      protocol: "openai-compatible",
      base_url: "https://provider.example",
      models: ["web-research-loop-model"],
      default_model: "web-research-loop-model",
      credential_source: "managed",
      credential_env: "OPENAI_API_KEY",
      api_key: "test-secret",
      status: "active",
      metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "web-research-loop-model",
    });
    const userRequest = "Read the official growth table and report the 48 month P50 height.";
    const session = createSession({ initial_message: userRequest, provider_connection_id: connection.connection_id, model: "web-research-loop-model" });
    const webTurnState = createConversationWebTurnState();
    let providerRound = 0;
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      allowedToolNames: ["web_fetch"],
      capabilityProjection: {
        profile: "general_direct",
        confidence: "high",
        allowed_tool_names: ["web_fetch"],
        max_tool_rounds: 3,
        max_tool_calls: 3,
        finalization_mode: "agent_loop",
        reason: "isolated document evidence integration test",
      },
      completionContext: {
        schema_version: 1,
        source_user_request: userRequest,
        capability_projection: {
          profile: "general_direct",
          confidence: "high",
          allowed_tool_names: ["web_fetch"],
          finalization_mode: "agent_loop",
          reason: "isolated document evidence integration test",
        },
      },
      fetchImpl: async (_url, init) => {
        providerRound += 1;
        providerRequests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        const tool = providerRound === 1
          ? { id: "read-directory", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: directoryUrl, format: "html", max_chars: 10_000 }) } }
          : providerRound === 2
            ? { id: "read-workbook", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: workbookUrl, format: "text", max_chars: 10_000 }) } }
            : null;
        return Response.json({
          model: "web-research-loop-model",
          choices: [{
            message: tool ? { role: "assistant", content: null, tool_calls: [tool] } : { role: "assistant", content: `The official workbook reports 48 months P50 height as 101.2 cm: ${workbookUrl}` },
            finish_reason: tool ? "tool_calls" : "stop",
          }],
        });
      },
      toolExecutor: async (input) => await executeConversationTool({ ...input, webTurnState }),
    });

    const actions = listConversationActions(session.session_id).filter((action) => action.tool_name === "web_fetch");
    const directory = actions.find((action) => action.arguments.url === directoryUrl)!;
    const workbook = actions.find((action) => action.arguments.url === workbookUrl)!;
    assert.equal(providerRound, 3);
    assert.deepEqual(webRequests, [directoryUrl, workbookUrl]);
    assert.equal(directory.status, "succeeded");
    assert.deepEqual((directory.result?.links as Array<{ url: string }>).map((link) => link.url), [workbookUrl]);
    assert.equal(workbook.status, "succeeded");
    assert.equal(workbook.result?.evidence_kind, "document");
    assert.equal(workbook.result?.document_format, "xlsx");
    assert.match(String(workbook.result?.content), /P50 height cm|101\.2/u);
    assert.match(JSON.stringify(providerRequests[1]?.messages || []), new RegExp(workbookUrl.replace(/[.?]/gu, "\\$&"), "u"));
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.match(reply.text, /101\.2 cm/u);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Provider checkpoint continuation reuses durable web evidence without another network read", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let webRequests = 0;
  setWebRequestForTests(async (input) => {
    webRequests += 1;
    return await webResponse(String(input.url), "text/html", `<html><body><main>${"Official verified population bulletin: 2484万人. ".repeat(25)}</main></body></html>`);
  });
  try {
    host.discover();
    const connection = upsertProviderConnection({ connection_id: "web-resume-loop", name: "Web resume", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
      base_url: "https://fixture.invalid/v1", api_key: "fixture-key", models: ["web-resume-model"], default_model: "web-resume-model", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "web-resume-model" });
    const session = createSession({ initial_message: "Read and report population", provider_connection_id: connection.connection_id, model: "web-resume-model" });
    const controller = new AbortController();
    const call = { id: "read-once", name: "web_fetch", arguments: { url: "https://example.com/population" } };
    const response = (id: string | null) => Response.json({ model: "web-resume-model", choices: [{ message: id
      ? { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
      : { role: "assistant", content: "Population is 2484万人 according to https://example.com/population." }, finish_reason: id ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
    let initialRounds = 0;
    await assert.rejects(generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), allowedToolNames: ["web_fetch"], signal: controller.signal,
      fetchImpl: async () => {
        initialRounds += 1;
        if (initialRounds === 1) return response(call.id);
        controller.abort(new Error("Simulated provider interruption"));
        throw controller.signal.reason;
      } }), /Simulated provider interruption/);
    const saved = listConversationActions(session.session_id).find((action) => action.tool_name === "web_fetch")!;
    assert.equal(saved.status, "succeeded");
    let resumedRounds = 0;
    const resumed = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), allowedToolNames: ["web_fetch"],
      resumeToolHistory: [{ role: "assistant", content: "", toolCalls: [call] }, { role: "tool_results", results: [{ tool_call_id: call.id, tool_name: call.name, action_id: saved.action_id, is_error: false, content: saved.result! }] }],
      fetchImpl: async () => response(++resumedRounds === 1 ? "read-cached" : null) });
    assert.equal(resumed.evidence.completion_contract.status, "satisfied");
    assert.equal(webRequests, 1);
    assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "web_fetch").at(-1)?.result?.cache_hit, true);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});
