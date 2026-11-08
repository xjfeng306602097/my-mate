import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot, providerInstructionText } from "./helpers.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { listWebSources, resolveWebCitations } from "../src/web-source-store.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { generateProviderConversationReply, streamProviderConversationReply, webEvidenceIsSufficient, compactToolResultContent } from "../src/conversation-provider.js";
import { createConversationWebTurnState, restoreConversationWebTurnState, readClock } from "../src/conversation-tools.js";
import { readNativeWebSearchReceipt, nativeWebSearchEnabled, conversationWebRuntimeContext } from "../src/provider-native-web-search.js";

const model = "native-search-fixture";
const url = "https://weather.example/guangzhou";
const answer = "广州今天28°C，多云。";

function responseBody(options: { status?: string; citations?: boolean; calls?: number; text?: string } = {}) {
  const text = options.text || answer;
  return { id: "resp_weather", model, status: "completed", output: [
    ...Array.from({ length: options.calls || 1 }, (_, index) => ({ type: "web_search_call", id: `search_${index}`,
      status: options.status || "completed", action: { type: "search", queries: ["广州今天的天气"] } })),
    { type: "message", role: "assistant", content: [{ type: "output_text", text,
      annotations: options.citations === false ? [] : [{ type: "url_citation", url, title: "Guangzhou forecast", start_index: 0, end_index: text.length }] }] },
  ], usage: { input_tokens: 100, output_tokens: 30 } };
}

function setup(enabled = true, maxToolCalls?: number) {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "native-search", name: "Native search", agent_runtime: "codex",
    provider: "openai", protocol: "openai-responses", base_url: "https://provider.example", models: [model], default_model: model,
    max_tool_rounds: 8, credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret",
    status: "active", metadata: { native_web_search: enabled } });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1 });
  const query = "今天广州天气如何";
  const session = createSession({ initial_message: query, provider_connection_id: connection.connection_id, model });
  const projection = projectConversationCapabilities({ message: query, mode: "direct", requiresDag: false });
  return { session, messages: listSessionMessages(session.session_id), allowedToolNames: ["web_search", "web_fetch"],
    capabilityProjection: projection, maxToolCalls,
    completionContext: { schema_version: 1 as const, source_user_request: query, capability_projection: projection, requires_web_evidence: true } };
}

function transport(body: Record<string, unknown>, stream: boolean) {
  if (!stream) return Response.json(body);
  const message = (body.output as Array<{ type: string; content?: Array<{ text?: string }> }>).find(item => item.type === "message");
  const delta = message?.content?.[0]?.text || "";
  const events = [
    { type: "response.web_search_call.searching", output_index: 0 },
    ...(delta ? [{ type: "response.output_text.delta", delta }] : []),
    { type: "response.completed", response: body },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

for (const mode of ["generate", "stream"] as const) {
test(`${mode}: a relay that drops every server receipt cannot publish its guessed answer`, async () => {
  const input = setup();
  let requests = 0;
  let emitted = "";
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ ...input,
    onDelta: delta => { emitted += delta; },
    fetchImpl: async () => {
      requests += 1;
      return transport({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text",
        text: requests === 1 ? "UNVERIFIED_NATIVE_WEATHER 28°C" : "No verified weather evidence is available." }] }],
        usage: { input_tokens: 100, output_tokens: 30 } }, mode === "stream");
    },
  });
  assert.equal(requests, 2);
  assert.doesNotMatch(emitted + reply.text, /UNVERIFIED_NATIVE_WEATHER/u);
  assert.equal(reply.evidence.completion_contract.status, "incomplete");
});

test(`${mode}: invalid native receipt usage is counted before local recovery`, async () => {
  const input = setup();
  let requests = 0;
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ ...input, onDelta() {},
    fetchImpl: async () => {
      requests += 1;
      const body = responseBody({ citations: false });
      if (requests > 1) body.output = body.output.filter(item => item.type !== "web_search_call");
      return transport(body, mode === "stream");
    },
  });
  assert.equal(requests, 2);
  assert.equal(reply.evidence.usage.input_tokens_reported, 200);
  assert.equal(reply.evidence.usage.input_tokens_estimated, 0);
  assert.equal(reply.evidence.usage.output_tokens, 60);
});

test(`${mode}: unsupported native search stays downgraded in another session`, async () => {
  const input = setup();
  let offered = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    if (request.tools?.some((tool: Record<string, unknown>) => tool.type === "web_search")) {
      offered += 1;
      return Response.json({ error: { message: "Unsupported tool type: web_search" } }, { status: 400 });
    }
    return transport({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "No current evidence." }] }] }, mode === "stream");
  };
  const run = mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply;
  await run({ ...input, fetchImpl, onDelta() {} });
  const session = createSession({ initial_message: "今天广州天气如何", provider_connection_id: "native-search", model });
  await run({ ...input, session, messages: listSessionMessages(session.session_id), fetchImpl, onDelta() {} });
  assert.equal(offered, 1);
});

test(`${mode}: native search answers in one request with durable citations and no local search`, async () => {
  const input = setup(true, 3);
  let requests = 0;
  let activity = 0;
  let emitted = "";
  const progress: string[] = [];
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ ...input,
    onDelta: delta => { emitted += delta; }, onReasoningActivity: () => { activity += 1; },
    onToolProgress: item => { progress.push(item.status); },
    toolExecutor: async () => { throw new Error("Local tools must not execute after native success"); },
    fetchImpl: async (_url, init) => {
      requests += 1;
      const request = JSON.parse(String(init?.body));
      assert.match(providerInstructionText(request), /Trusted host clock:.*local_date.*timezone/u);
      assert.equal(request.max_tool_calls, 3);
      assert.ok(request.tools.some((tool: Record<string, unknown>) => tool.type === "web_search"));
      assert.ok(!request.tools.some((tool: Record<string, unknown>) => tool.type === "function" && tool.name === "web_search"));
      assert.ok(request.tools.some((tool: Record<string, unknown>) => tool.name === "web_fetch"));
      return transport(responseBody({ calls: 2 }), mode === "stream");
    },
  });
  assert.equal(requests, 1);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  assert.equal(reply.evidence.round_timings?.[0]?.tool_calls, 2);
  assert.ok(reply.text.includes(url));
  if (mode === "stream") { assert.equal(emitted, reply.text); assert.ok(activity > 0); }
  assert.deepEqual(progress, ["succeeded"]);
  const actions = listConversationActions(input.session.session_id);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.result?.native_search_call_count, 2);
  const sources = listWebSources(input.session.session_id);
  assert.equal(sources[0]!.kind, "native_search");
  assert.equal(sources[0]!.usability, "snippet_only");
  const cited = resolveWebCitations(input.session, { text: reply.text });
  assert.equal((cited.citations as unknown[]).length, 1);
  const state = createConversationWebTurnState();
  restoreConversationWebTurnState(input.session, [actions[0]!.action_id], state);
  assert.equal(state.search_calls, 2);
  const result = { tool_call_id: "search", tool_name: "web_search", action_id: actions[0]!.action_id,
    is_error: false, content: actions[0]!.result! };
  assert.equal(webEvidenceIsSufficient([result], "今天广州天气如何"), true);
  assert.equal(webEvidenceIsSufficient([result], "读取官方原始数据表"), false);
  assert.equal(webEvidenceIsSufficient([{ ...result, content: compactToolResultContent(result.content, "web_search") }], "今天广州天气如何"), true);
});

test(`${mode}: unsupported native tool falls back once to ordinary source reads`, async () => {
  const input = setup();
  let requests = 0;
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ ...input, onDelta: () => {},
    fetchImpl: async (_url, init) => {
      requests += 1;
      const request = JSON.parse(String(init?.body));
      if (requests === 1) return Response.json({ error: { message: mode === "stream"
        ? "Unsupported parameter: max_tool_calls" : "Unsupported tool type: web_search" } }, { status: 400 });
      assert.ok(!request.tools?.some((tool: Record<string, unknown>) => tool.type === "web_search"));
      const body = requests === 2 ? { model, status: "completed", output: [{ type: "function_call", call_id: "fetch_weather",
        name: "web_fetch", arguments: JSON.stringify({ url }) }] } :
        { model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: `${answer} ${url}` }] }] };
      return transport(body, mode === "stream");
    },
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: "weather_action", is_error: false,
      content: { ok: true, url, content: answer } }),
  });
  assert.equal(requests, 3);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  assert.equal(reply.evidence.provider_compatibility_retries, 1);
});

test(`${mode}: no citations causes a bounded local recovery and cannot verify a fabricated answer`, async () => {
  const input = setup();
  let requests = 0;
  const reply = await (mode === "stream" ? streamProviderConversationReply : generateProviderConversationReply)({ ...input, onDelta: () => {},
    fetchImpl: async (_url, init) => {
      requests += 1;
      const request = JSON.parse(String(init?.body));
      if (requests === 1) return transport(responseBody({ citations: false, text: "原生未验证数据：广州28°C，晴。" }), mode === "stream");
      assert.ok(!request.tools.some((tool: Record<string, unknown>) => tool.type === "web_search"));
      return transport({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "广州28°C，晴。" }] }] }, mode === "stream");
    },
  });
  assert.equal(requests, 2);
  assert.equal(reply.evidence.completion_contract.status, "incomplete");
  assert.doesNotMatch(reply.text, /原生未验证数据/u);
  assert.equal(listWebSources(input.session.session_id).length, 0);
});
}

test("native search is opt-in, validates configuration and honors tool denial", async () => {
  const input = setup(false);
  assert.equal(nativeWebSearchEnabled({ protocol: "openai-compatible", metadata: { native_web_search: true } }), false);
  assert.throws(() => upsertProviderConnection({ connection_id: "invalid", name: "Invalid", agent_runtime: "codex",
    protocol: "openai-compatible", metadata: { native_web_search: true } }), /requires an OpenAI Responses/u);
  assert.throws(() => upsertProviderConnection({ connection_id: "invalid", name: "Invalid", agent_runtime: "codex",
    protocol: "openai-responses", metadata: { native_web_search: "true" } }), /boolean/u);
  for (const allowed of [["web_search", "web_fetch"], []]) {
    await generateProviderConversationReply({ ...input, allowedToolNames: allowed, fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(!body.tools?.some((tool: Record<string, unknown>) => tool.type === "web_search"));
      assert.equal(body.max_tool_calls, undefined);
      return Response.json({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "无法联网核实天气。" }] }] });
    } });
  }
  const enabled = setup(true);
  await generateProviderConversationReply({ ...enabled, allowedToolNames: [], fetchImpl: async (_url, init) => {
    assert.ok(!JSON.parse(String(init?.body)).tools?.some((tool: Record<string, unknown>) => tool.type === "web_search"));
    return Response.json({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "无法联网核实天气。" }] }] });
  } });
});

test("official DeepSeek Responses cannot opt into an ignored server search tool", () => {
  const connection = { protocol: "openai-responses" as const, base_url: "https://api.deepseek.com/v1", metadata: { native_web_search: true } };
  assert.equal(nativeWebSearchEnabled(connection), false);
  assert.throws(() => upsertProviderConnection({ ...connection, connection_id: "unsupported-deepseek", name: "DeepSeek", agent_runtime: "codex" }), /official DeepSeek API does not support/u);
  const context = conversationWebRuntimeContext(connection, true);
  assert.match(context, /provider_native_web_search_enabled=false/u);
  assert.match(context, /Responses API ignores built-in web_search/u);
  assert.match(context, /not intrinsic model ability/u);
  assert.match(conversationWebRuntimeContext({ ...connection, base_url: "https://gateway.example/v1" }, false), /platform_function_tools_enabled=false/u);
  assert.equal(nativeWebSearchEnabled({ ...connection, base_url: "https://gateway.example/v1" }), true);
});

test("receipt parser rejects invented links and malformed annotations", () => {
  assert.equal(readNativeWebSearchReceipt({ output: [{ type: "message", content: [{ type: "output_text", text: `28°C ${url}` }] }] }), undefined);
  const body = responseBody();
  const message = body.output.at(-1)!;
  assert.ok("content" in message);
  const content = message.content[0]!;
  content.annotations.push({ type: "url_citation", url: "javascript:alert(1)", title: "Invalid", start_index: 0, end_index: 1 });
  content.annotations.push({ type: "url_citation", url, title: "Invalid range", start_index: 0, end_index: 50000 });
  assert.equal(readNativeWebSearchReceipt(body)!.citations.length, 1);
});

test("unsolicited native search and a provider budget overrun cannot be accepted as a completed task", async () => {
  const denied = setup(true);
  await assert.rejects(generateProviderConversationReply({ ...denied, allowedToolNames: [],
    fetchImpl: async () => Response.json(responseBody()) }), /outside the current capability projection/u);
  assert.equal(listConversationActions(denied.session.session_id).length, 0);
  const limited = setup(true, 1);
  await assert.rejects(generateProviderConversationReply({ ...limited,
    fetchImpl: async () => Response.json(responseBody({ calls: 2 })) }), /exceeded the authorized native search call budget/u);
  assert.equal(listConversationActions(limited.session.session_id)[0]!.result?.native_search_call_count, 2);
});

test("native search budget overruns remain hidden before the retained receipt is rejected", async () => {
  const input = setup(true, 1);
  let emitted = "";
  await assert.rejects(streamProviderConversationReply({ ...input, onDelta: delta => { emitted += delta; },
    fetchImpl: async () => transport(responseBody({ calls: 2 }), true),
  }), /exceeded/u);
  assert.equal(emitted, "");
  assert.equal(listConversationActions(input.session.session_id).length, 1);
});

test("ordinary chat does not poison native search support", async () => {
  const input = setup();
  let requests = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests += 1;
    const request = JSON.parse(String(init?.body));
    assert.ok(request.tools.some((tool: Record<string, unknown>) => tool.type === "web_search"));
    return Response.json({ model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hello!" }] }] });
  };
  const projection = projectConversationCapabilities({ message: "Hello", mode: "direct", requiresDag: false });
  const chat = { ...input, capabilityProjection: projection, completionContext: { schema_version: 1 as const, source_user_request: "Hello", capability_projection: projection } };
  await generateProviderConversationReply({ ...chat, fetchImpl });
  await generateProviderConversationReply({ ...chat, fetchImpl });
  assert.equal(requests, 2);
});

test("an interrupted native SSE reply remains hidden and does not create a permanent downgrade", async () => {
  const input = setup();
  let emitted = "";
  await assert.rejects(streamProviderConversationReply({ ...input, onDelta: delta => { emitted += delta; },
    fetchImpl: async () => new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "UNVERIFIED_PARTIAL" })}\n\n`,
      { headers: { "content-type": "text/event-stream" } }),
  }));
  assert.equal(emitted, "");
  const reply = await generateProviderConversationReply({ ...input, fetchImpl: async (_url, init) => {
    assert.ok(JSON.parse(String(init?.body)).tools.some((tool: Record<string, unknown>) => tool.type === "web_search"));
    return Response.json(responseBody());
  } });
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
});

test("current lookups use the host local date across UTC midnight", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    const clock = readClock(new Date("2026-10-10T16:01:00.000Z"));
    assert.equal(clock.local_date, "2026-10-11");
    assert.equal(clock.iso_utc, "2026-10-10T16:01:00.000Z");
    assert.equal(clock.timezone, "Asia/Shanghai");
    assert.equal(clock.utc_offset, "+08:00");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
