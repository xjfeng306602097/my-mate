import assert from "node:assert/strict";
import test from "node:test";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { compactToolResultContent, generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { ConversationProgress } from "../src/conversation-progress.js";
import { fetchWeb, setWebRequestForTests } from "../src/web-capabilities.js";
import { resetTestRoot } from "./helpers.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { readClock, type ConversationToolResult } from "../src/conversation-tools.js";

const query = "今天广州天气怎么样？";
const date = () => String(readClock().local_date);
const receipt = (content: string): ConversationToolResult => ({ tool_call_id: "fetch", tool_name: "web_fetch", action_id: "forecast", is_error: false,
  content: { ok: true, url: "https://weather.example/guangzhou", title: "广州天气", content, fetched_at: new Date().toISOString() } });

test("the direct provider receives the shared research output contract and a Web read tool", async () => {
  resetTestRoot();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const model = "research-contract-model";
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "openai", protocol: "openai-compatible",
    base_url: "https://provider.example", models: [model], default_model: model,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-key", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { model, status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1 });
  const request = "读取 https://publisher.example/report 核验指标。不从记忆填值。返回 research_findings JSON。";
  const session = createSession({ provider_connection_id: connection.connection_id, model });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: request } });
  const projection = projectConversationCapabilities({ message: request, mode: "direct", requiresDag: false });
  let observed = false;
  await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    capabilityProjection: projection, allowedToolNames: projection.allowed_tool_names!,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const prompts = JSON.stringify(body.messages);
      assert.match(prompts, /including value even when it contains only digits/u);
      assert.match(prompts, /published observation period or requested document date/u);
      assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === "web_fetch"));
      observed = true;
      return Response.json({ model, choices: [{ message: { role: "assistant", content: '{"research_findings":[]}' }, finish_reason: "stop" }] });
    },
  });
  assert.equal(observed, true);
});

test("compacting an incomplete job page retains the failure reason and source-switch instruction", () => {
  const source = { ok: false, code: "web_fetch_required_evidence_missing", url: "https://jobs.example/jobdetail/1",
    title: "算法工程师", format: "text", content: "岗位职责与要求。".repeat(3000),
    message: "The primary job body hides numeric salary.",
    recovery_hint: "Use a different source; do not repeat this masked page.",
  };
  const compacted = compactToolResultContent(source, "web_fetch");
  assert.equal(compacted.ok, false);
  assert.equal(compacted.code, source.code);
  assert.equal(compacted.message, source.message);
  assert.equal(compacted.recovery_hint, source.recovery_hint);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 5 * 1024);
});

test("short and complex lookups retain the natural loop without inferred hard budgets", () => {
  for (const message of [query, "联网判断这个 SDK 能否替代现有方案，给出迁移路线及风险", "比较广州与深圳今天的天气", "Research the latest exchange rate trends across multiple sources"]) {
    const projection = projectConversationCapabilities({ message, mode: "direct", requiresDag: false });
    assert.equal(projection.max_tool_calls, undefined);
    assert.equal(projection.max_tool_rounds, undefined);
    assert.equal(projection.finalization_mode, "agent_loop");
  }
});

test("relevant facts survive navigation-heavy pages with the original source locator", () => {
  resetTestRoot();
  const fact = `广州天气 ${date()}：气温28°C，降水概率20%。`;
  for (const navigation of ["Navigation menu ", "站点导航菜单，其他页面的内容说明。"]) {
    const original = receipt(navigation.repeat(400) + fact + " Footer ".repeat(400)).content;
    const projected = compactToolResultContent(original, "web_fetch", { query });
    assert.ok(String(projected.content_excerpt).includes(fact));
    assert.equal(projected.url, original.url);
    assert.equal(projected.fetched_at, original.fetched_at);
    assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 5 * 1024);
  }
});

test("a single publication receipt keeps passages for distinct approved metrics", () => {
  const gdp = "地区生产总值为 948.20 亿元。";
  const population = "至年末，全市常住人口为 51.28 万人。";
  const age = "年龄结构：0—14岁占17.8%，15—59岁占60.3%。";
  const unrelated = "本节为其他统计指标，与全文导航无关。".repeat(300);
  const source = { ...receipt(`${gdp}\n${unrelated}\n${population}\n${unrelated}\n${age}`).content,
    source_index_candidates: ["https://weather.example/publication/annex"] };
  const projected = compactToolResultContent(source, "web_fetch", { researchMetrics: ["地区生产总值（当年价）", "常住人口", "年龄结构", "常住人口"] });
  for (const fact of [gdp, population, age]) assert.ok(String(projected.content_excerpt).includes(fact));
  assert.deepEqual(projected.source_index_candidates, source.source_index_candidates);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= 5 * 1024);
});

test("HTML projections use readable facts and links while preserving the original receipt", () => {
  const original = receipt(`<!doctype html><html><head><title>Forecast</title><script>${"irrelevant()".repeat(1000)}</script></head><body><nav>${"menu".repeat(300)}</nav><main><h1>广州天气 ${date()}</h1><p>今日气温28°C，降水概率20%。</p><a href="/hourly">Hourly forecast</a></main></body></html>`).content;
  original.format = "html";
  const raw = original.content;
  const projected = compactToolResultContent(original, "web_fetch", { query });
  assert.match(String(projected.content_excerpt), /28°C/u);
  assert.match(JSON.stringify(projected.links), /https:\/\/weather\.example\/hourly/u);
  assert.doesNotMatch(String(projected.content_excerpt), /irrelevant|<script|<html/u);
  assert.equal(projected.excerpt_representation, "readable_html_text");
  assert.equal(original.content, raw);
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 5 * 1024);
});

for (const cached of [false, true]) test(`find searches beyond the preview and reaches the model without blind paging (cached=${cached})`, async () => {
  const fact = "requires-python = '>=3.10'";
  const source = "Public release metadata. ".repeat(300) + fact + "\nEnd of document.";
  let requests = 0;
  setWebRequestForTests(async input => { requests++; return { url: String(input.url), status: 200,
    headers: { "content-type": "text/plain" }, body: Buffer.from(source) }; });
  try {
    const input = { url: "https://source.example/release", format: "text" as const, max_chars: 1000, ...(cached ? { cache_scope: "find-fixture" } : {}) };
    const preview = await fetchWeb(input);
    const found = await fetchWeb({ ...input, find: "requires-python" });
    assert.equal(String(found.content).includes(fact), false);
    assert.equal(found.find_match, true);
    assert.equal(found.find_offset, source.indexOf("requires-python"));
    assert.equal(found.find_source_chars, source.length);
    assert.equal(found.find_source_truncated, false);
    assert.match(String(found.find_excerpt), />=3\.10/u);
    assert.equal(requests, cached ? 1 : 2);
    const progress = new ConversationProgress();
    progress.observe([{ ...receipt(""), action_id: "preview", content: preview }]);
    const observed = progress.observe([{ ...receipt(""), action_id: "found", content: found }]);
    assert.equal(observed.historyResults[0]?.content.unchanged_evidence, undefined);
    const projected = compactToolResultContent(observed.historyResults[0]!.content, "web_fetch", { query: "Python requirement" });
    assert.match(String(projected.find_excerpt), />=3\.10/u);
    assert.equal(projected.find_offset, found.find_offset);
    assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 5 * 1024);
    assert.equal(compactToolResultContent(found, "tool_result_read"), found, "explicit full-result reads retain their exact content");
  } finally { setWebRequestForTests(null); }
});

test("a cached find reaches metadata beyond the old 100000-character preview", async () => {
  setWebRequestForTests(async input => ({ url: String(input.url), status: 200, headers: { "content-type": "text/plain" },
    body: Buffer.from("x".repeat(110_000) + "TAIL_FACT") }));
  try {
    const result = await fetchWeb({ url: "https://source.example/long", format: "text", max_chars: 1000, find: "TAIL_FACT", cache_scope: "long-fixture" });
    assert.equal(result.find_match, true);
    assert.equal(result.find_offset, 110_000);
    assert.equal(result.find_source_truncated, false);
  } finally { setWebRequestForTests(null); }
});

test("focused evidence stays within the byte budget without cutting the matched term", () => {
  const needle = "事实".repeat(100);
  const content = { ...receipt("preview").content, url: "https://source.example/" + "a".repeat(2000), title: "长标题".repeat(200),
    source_id: "s".repeat(300), source_label: "S".repeat(300), find: needle, find_match: true,
    find_excerpt: "前文".repeat(120) + needle + "后文".repeat(120), find_offset: 2000,
    links: [{ url: "https://source.example/" + "b".repeat(1400), text: "another source" }] };
  const projected = compactToolResultContent(content, "web_fetch");
  assert.ok(String(projected.find_excerpt).includes(needle));
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 5 * 1024);
});

test("changed results count as progress despite repeated arguments and asynchronous status", () => {
  const progress = new ConversationProgress();
  for (let i = 0; i < 12; i++) {
    const result = { ...receipt(""), tool_name: "workspace_status", content: { ok: true, job_id: "same-job", state: "running", completed_steps: i } };
    assert.equal(progress.observe([result]).exhausted, false);
  }
});

test("mirror URLs and transport timestamps do not disguise unchanged observations", () => {
  const progress = new ConversationProgress();
  let warnings = 0;
  for (let i = 0; i < 6; i++) {
    const result = receipt("Navigation: no weather observations. Copyright and membership discount 20%.");
    result.action_id = `read-${i}`;
    result.content.url = `https://mirror-${i}.example/navigation`;
    result.content.fetched_at = new Date(Date.now() + i * 1000).toISOString();
    const observation = progress.observe([result]);
    if (observation.warning) warnings++;
    assert.equal(observation.exhausted, i === 5);
    if (i) assert.equal(observation.historyResults[0]?.content.previous_action_id, "read-0");
  }
  assert.equal(warnings, 1);
  assert.equal(progress.observe([receipt("New source with changed observations.")]).exhausted, false);
});

test("rewritten searches with identical results do not count as new evidence", () => {
  const tracker = new ConversationProgress();
  for (let i = 0; i < 6; i++) {
    const result = { ...receipt(""), tool_name: "web_search", content: { ok: true, query: `rewritten-${i}`,
      results: [{ url: "https://example.com", title: "Same results", description: "Same observation" }] } };
    assert.equal(tracker.observe([result]).exhausted, i === 5);
  }
});

test("different write targets with identical acknowledgements remain distinct work", () => {
  const tracker = new ConversationProgress();
  for (let i = 0; i < 12; i++) {
    const result = { ...receipt(""), tool_name: "workspace_apply_operations", content: { ok: true } };
    assert.equal(tracker.observe([result], [{ id: result.tool_call_id, name: result.tool_name, arguments: { path: `file-${i}` } }]).exhausted, false);
  }
});

for (const scenario of ["progress", "stalled", "budget"] as const) for (const streaming of [false, true]) test(`natural loop: ${scenario} (${streaming ? "stream" : "generate"})`, async () => {
  resetTestRoot();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const model = "latency-fixture";
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "openai", protocol: "openai-compatible",
    base_url: "https://provider.example", models: [model], default_model: model, max_tool_rounds: 32,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { model, status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1 });
  const session = createSession({ initial_message: query, provider_connection_id: connection.connection_id, model });
  const projection = projectConversationCapabilities({ message: query, mode: "direct", requiresDag: false });
  let requests = 0;
  let tools = 0;
  let emitted = "";
  const expectedTools = scenario === "progress" ? 8 : scenario === "stalled" ? 6 : 2;
  const reply = await (streaming ? streamProviderConversationReply : generateProviderConversationReply)({ session, messages: listSessionMessages(session.session_id),
    capabilityProjection: projection, allowedToolNames: projection.allowed_tool_names!, onDelta: delta => { emitted += delta; },
    ...(scenario === "budget" ? { maxToolRounds: 2 } : {}),
    completionContext: { schema_version: 1, source_user_request: query, capability_projection: projection, requires_web_evidence: true },
    fetchImpl: async (_url, init) => {
      requests += 1;
      const body = JSON.parse(String(init?.body));
      const final = requests > expectedTools;
      if (!final || scenario === "progress") assert.ok(body.tools?.length, "evidence and short text cannot disable tools");
      else {
        assert.equal(body.tools, undefined);
        assert.match(JSON.stringify(body), /unfinished requirements/u);
      }
      if (scenario === "stalled" && requests === 4) assert.match(JSON.stringify(body), /Change source or strategy/u);
      const message = !final ? { role: "assistant", content: null, tool_calls: [{ id: `fetch-${requests}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: scenario === "progress" ? "https://weather.example/same" : `https://weather.example/${requests}` }) } }] }
        : { role: "assistant", content: scenario === "progress" ? `广州天气 ${date()}：28°C。 https://weather.example/guangzhou` : "Verified progress is saved; hourly details remain unfinished." };
      if (!streaming) return Response.json({ model, choices: [{ message, finish_reason: !final ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      const delta = !final ? { tool_calls: [{ index: 0, ...message.tool_calls![0] }] } : { content: message.content };
      return new Response(`data: ${JSON.stringify({ model, choices: [{ delta, finish_reason: !final ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async ({ call }) => {
      tools += 1;
      const text = scenario === "stalled" ? `广州天气栏目导航。版权所有 ${date()}。广告折扣20%。没有实时观测数据。` : `广州天气 ${date()}：气温28°C，第${tools}小时降水概率${tools}%。`;
      return { ...receipt(text), tool_call_id: call.id, action_id: `weather-${tools}` };
    },
  });
  assert.equal(requests, expectedTools + 1);
  assert.equal(tools, expectedTools);
  assert.equal(reply.evidence.completion_contract.status, scenario === "progress" ? "satisfied" : "incomplete");
  assert.equal(reply.evidence.repeated_tool_call_limit_reached, scenario === "stalled");
  if (scenario !== "progress") assert.equal(reply.evidence.completion_contract.auto_resume_eligible, false);
  if (streaming && scenario === "progress") assert.ok(emitted.includes("28°C"));
});



test("a negative find still discloses the bounded full-page cache", async () => {
  setWebRequestForTests(async input => ({ url: String(input.url), status: 200, headers: { "content-type": "text/plain" },
    body: Buffer.from("x".repeat(2_200_000) + "TAIL_FACT") }));
  try {
    const result = await fetchWeb({ url: "https://source.example/over-cache-limit", format: "text", max_chars: 1000, find: "TAIL_FACT", cache_scope: "bounded-fixture" });
    assert.equal(result.find_match, false);
    assert.equal(result.find_source_chars, 2 * 1024 * 1024);
    assert.equal(result.find_source_truncated, true);
  } finally { setWebRequestForTests(null); }
});


test("focused evidence retains the page header and the original layout-normalized field", async () => {
  const source = "# Example 1.2.3\n\n" + "Long release notes. ".repeat(10_000) + "\n\n## Requires\n\nPython >=3.10";
  let requests = 0;
  setWebRequestForTests(async input => { requests++; return { url: String(input.url), status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(source) }; });
  try {
    const args = { url: "https://source.example/releases", format: "text" as const, max_chars: 10_000, cache_scope: "long-metadata-fixture" };
    await fetchWeb(args);
    const found = await fetchWeb({ ...args, find: "Requires: Python" });
    const projected = compactToolResultContent(found, "web_fetch");
    assert.equal(found.find_match_kind, "layout_normalized");
    assert.equal(found.find_offset, source.indexOf("Requires"));
    assert.match(String(projected.find_excerpt), /Requires\n\nPython >=3\.10/u);
    assert.match(String(projected.content_excerpt), /Example 1\.2\.3/u);
    assert.equal(projected.find_match_kind, "layout_normalized");
    assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= 5 * 1024);
    assert.equal(requests, 1);
  } finally { setWebRequestForTests(null); }
});
