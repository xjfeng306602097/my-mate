import assert from "node:assert/strict";
import test from "node:test";
import { providerInstructionText, resetTestRoot } from "./helpers.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { generateProviderConversationReply, streamProviderConversationReply, compactToolResultContent, reduceWebToolResultsForFinalization } from "../src/conversation-provider.js";
import { compactWeatherEvidence } from "../src/web-weather-evidence.js";
import { registerWebSources, annotateWebResult, resolveWebCitations } from "../src/web-source-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";

for (const streaming of [false, true]) test(`search explanations use connection facts without a missing-source alert (${streaming ? "stream" : "nonstream"})`, async () => {
  resetTestRoot();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const model = "deepseek-v4-pro";
  const connection = upsertProviderConnection({ connection_id: "deepseek-fixture", name: "DeepSeek", agent_runtime: "codex", provider: "deepseek",
    protocol: "openai-compatible", base_url: "https://api.deepseek.com", models: [model], default_model: model,
    credential_source: "managed", api_key: "fixture-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "Fixture", duration_ms: 1, model });
  const question = "当前这个会话的web search是用模型本身自带的搜索吗";
  const session = createSession({ initial_message: question, created_by: "test", provider_connection_id: connection.connection_id, model });
  const messages = [createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: question } })];
  const projection = projectConversationCapabilities({ message: question, mode: "direct", requiresDag: false });
  let requests = 0;
  const reply = await (streaming ? streamProviderConversationReply : generateProviderConversationReply)({ session, messages,
    allowedToolNames: projection.allowed_tool_names || undefined, onDelta() {},
    capabilityProjection: projection, completionContext: { schema_version: 1, source_user_request: question, capability_projection: projection },
    fetchImpl: async (_url, init) => {
      requests += 1;
      const body = JSON.parse(String(init?.body));
      const system = providerInstructionText(body);
      assert.match(system, /provider_native_web_search_enabled=false/u);
      assert.match(system, /official DeepSeek API/u);
      assert.match(system, /not intrinsic model ability/u);
      assert.doesNotMatch(system, /Current-turn evidence contract:/u);
      const text = "当前会话没有启用原生搜索，使用平台提供的外部工具。";
      if (!streaming) return Response.json({ model, choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] });
      return new Response(`data: ${JSON.stringify({ model, choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(requests, 1);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  assert.equal(reply.evidence.completion_contract.evidence_warnings, undefined);
});

function weatherReceipt() {
  return { ok: true, url: "https://wttr.in/Shenzhen?format=j1", fetched_at: "2026-10-10T16:58:37Z", truncated: false,
    content: JSON.stringify({ current_condition: [{ observation_time: "04:48 PM", temp_C: "25", FeelsLikeC: "28", humidity: "78", uvIndex: "0", weatherDesc: [{ value: "Clear" }] }],
      nearest_area: [{ areaName: [{ value: "Ma Tso Lung" }], country: [{ value: "Hong Kong" }], latitude: "22.533", longitude: "114.083" }],
      weather: [{ date: "2026-10-11", mintempC: "25", maxtempC: "30", uvIndex: "9", hourly: [
        { time: "600", weatherDesc: [{ value: "Smoky haze" }], humidity: "82", chanceofrain: "10", chanceoffog: "0", FeelsLikeC: "27" },
      ] }], irrelevant: "raw payload ".repeat(3000) }) };
}

test("weather projection separates geography, observations and forecasts while retaining citation identity", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "今天广州天气如何？比深圳如何？", created_by: "test" });
  const raw = weatherReceipt();
  const running = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "weather", toolName: "web_fetch", arguments: { url: raw.url }, riskLevel: "T0" });
  const saved = completeConversationAction({ action: running, result: raw });
  const registered = registerWebSources({ session, action: saved });
  const labeled = annotateWebResult(raw, registered.sources);
  const compacted = compactToolResultContent(labeled, "web_fetch", { sessionId: session.session_id, actionId: saved.action_id });
  assert.equal(compacted.source_label, "S1");
  const weather = compacted.weather_evidence as { requested_location: string; returned_location: { country: string };
    current_observation: { humidity_percent: number; uv_index: number; timezone: string };
    forecasts: Array<{ date: string; uv_index: number; hourly: Array<{ condition: string; fog_probability_percent: number }> }> };
  assert.equal(weather.requested_location, "Shenzhen");
  assert.equal(weather.returned_location.country, "Hong Kong");
  assert.equal(weather.current_observation.humidity_percent, 78);
  assert.equal(weather.current_observation.uv_index, 0);
  assert.match(weather.current_observation.timezone, /Not specified/u);
  assert.equal(weather.forecasts[0]?.date, "2026-10-11");
  assert.equal(weather.forecasts[0]?.uv_index, 9);
  assert.equal(weather.forecasts[0]?.hourly[0]?.condition, "Smoky haze");
  assert.equal(weather.forecasts[0]?.hourly[0]?.fog_probability_percent, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) < 5 * 1024);
  const reduced = reduceWebToolResultsForFinalization([{ tool_call_id: "weather", tool_name: "web_fetch", action_id: saved.action_id, is_error: false, content: labeled }]);
  assert.equal(reduced[0]?.content.source_label, "S1");
  assert.deepEqual(reduced[0]?.content.weather_evidence, weather);
  const resolved = resolveWebCitations(session, { text: `第三方预报 [S1] ${raw.url}` });
  assert.equal((resolved.citation_check as Record<string, unknown>).cited, 2);
  assert.deepEqual((resolved.citation_check as Record<string, unknown>).unregistered_urls, []);
  const shortened = resolveWebCitations(session, { text: "https://wttr.in/Shenzhen" });
  assert.deepEqual((shortened.citation_check as Record<string, unknown>).unregistered_urls, ["https://wttr.in/Shenzhen"], "query parameters retain their evidence identity");
});

test("weather parsing falls back safely while search projections retain source labels", () => {
  const raw = weatherReceipt();
  for (const content of [ { ...raw, url: "https://other.example/Shenzhen?format=j1" }, { ...raw, ok: false },
    { ...raw, truncated: true }, { ...raw, content: "invalid JSON" }, { ...raw, content: "{}" } ]) assert.equal(compactWeatherEvidence(content), null);
  const search = compactToolResultContent({ ok: true, search_status: "results", results: [{ url: "https://example.test", title: "Forecast", description: "Source text", source_label: "S2", source_id: "source-2" }] }, "web_search");
  assert.equal((search.results as Array<Record<string, unknown>>)[0]?.source_label, "S2");
});
