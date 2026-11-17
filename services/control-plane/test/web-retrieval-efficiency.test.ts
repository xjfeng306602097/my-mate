import assert from "node:assert/strict";
import test from "node:test";
import { fetchWeb, findWebEvidence, searchWeb, setWebRequestForTests } from "../src/web-capabilities.js";
import { unavailableWebPage } from "../src/web-page-status.js";
import { WebNetworkError } from "../src/web-network.js";
import { conversationWebRuntimeContext } from "../src/provider-native-web-search.js";
import { generateProviderConversationReply, isNonBlockingObservationFailure } from "../src/conversation-provider.js";
import { createConversationWebTurnState, executeConversationTool, restoreConversationWebTurnState } from "../src/conversation-tools.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession, saveSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { listWebSources, registerWebSources } from "../src/web-source-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { resetTestRoot } from "./helpers.js";

function page(url: string, body: string, title = "Forecast") {
  return { url, status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(`<html><head><title>${title}</title></head><body><main><p>${body}</p></main></body></html>`) };
}

function verifiedWebProvider() {
  const connection = upsertProviderConnection({ name: "Retrieval fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://provider.example", models: ["retrieval-fixture"], default_model: "retrieval-fixture",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model: "retrieval-fixture", detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
  return connection;
}

test("HTTP 200 challenge and missing pages are unavailable observations, not task failures", async () => {
  for (const fixture of [
    { title: "Client Challenge", content: "A required part of this site couldn’t load. This may be due to a browser extension, network issues, or browser settings.", code: "web_fetch_challenge" },
    { title: "WEB 应用防火墙", content: "当前正在对访问请求进行人机识别检测，请稍等片刻，即将为您加载访问页面", code: "web_fetch_challenge" },
    { title: "Just a moment…", content: "Please verify you are human", code: "web_fetch_challenge" },
    { title: "请稍候 - BOSS直聘", content: "B O S S\n\n正在加载中...\n\n© copyright BOSS直聘 京ICP备14013441号-5", code: "web_fetch_challenge" },
    { title: "DuckDuckGo", content: "DuckDuckGo\n\nUnfortunately, bots use DuckDuckGo too.\n\nPlease complete the following challenge to confirm this search was made by a human.", code: "web_fetch_challenge" },
    { title: "中央气象台-404错误页面", content: "很抱歉，您要访问的页面地址已经失效或者页面不存在。", code: "web_fetch_not_found" },
  ]) {
    setWebRequestForTests(async input => page(String(input.url), fixture.content, fixture.title));
    try {
      for (const format of ["text", "html"] as const) {
        await assert.rejects(fetchWeb({ url: "https://weather.example/forecast", format, max_chars: 1_000 }),
          (error: unknown) => error instanceof WebNetworkError && error.code === fixture.code);
      }
      assert.equal(isNonBlockingObservationFailure("web_fetch", fixture.code), true);
    } finally { setWebRequestForTests(null); }
  }
  assert.equal(unavailableWebPage("How CAPTCHA and HTTP 404 work", "A technical article. ".repeat(200)), null);
  assert.equal(unavailableWebPage("CAPTCHA troubleshooting", 'If the site says "please verify you are human", contact support.'), null);
  assert.equal(unavailableWebPage("Client Challenge", "<html>" + "<!-- filler -->".repeat(300) +
    "A required part of this site couldn’t load.</html>"), "challenge", "historical raw HTML receipts remain unavailable");
  assert.equal(unavailableWebPage("请稍候 - BOSS直聘", "B O S S\n\n正在加载中...\n\n© copyright BOSS直聘 京ICP备14013441号-5"), "challenge");
  assert.equal(unavailableWebPage("DuckDuckGo", "DuckDuckGo (https://html.duckduckgo.com/html/)\n\nUnfortunately, bots use DuckDuckGo too.\n\nPlease complete the following challenge to confirm this search was made by a human.\n\nSelect all squares containing a duck."), "challenge");
  assert.equal(unavailableWebPage("www.zhipin.com", JSON.stringify({ code: 37, message: "您的环境存在异常." })), "challenge");
  assert.equal(unavailableWebPage("Recruiter guide", "A searchable recruiter guide. ".repeat(90) + "正在加载中..."), null);
  setWebRequestForTests(async input => ({ url: String(input.url), status: 200, headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ code: 37, message: "您的环境存在异常." })) }));
  try {
    await assert.rejects(fetchWeb({ url: "https://www.zhipin.com/jobs", format: "text", max_chars: 1_000 }),
      (error: unknown) => error instanceof WebNetworkError && error.code === "web_fetch_challenge");
  } finally { setWebRequestForTests(null); }
});

test("task page cache coalesces reads, preserves full authorized views, expires and isolates scopes", async context => {
  let requests = 0;
  let now = 100_000;
  context.mock.method(Date, "now", () => now);
  setWebRequestForTests(async input => {
    requests += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    return { ...page(String(input.url), "Detailed forecast. ".repeat(300)), network_timings: { elapsed_ms: 8, dns_ms: 1, request_count: 1, connect_ms: 1, tls_ms: 1, first_byte_ms: 4, download_ms: 1 } };
  });
  try {
    const input = { url: "https://weather.example/forecast", format: "text" as const, max_chars: 1_000, cache_scope: "workspace:task" };
    const [short, full] = await Promise.all([fetchWeb(input), fetchWeb({ ...input, max_chars: 20_000, find: "forecast" })]);
    assert.equal(requests, 1);
    assert.equal(String(short.content).length, 1_000);
    assert.equal(short.truncated, true);
    assert.ok(String(full.content).length > 1_000);
    assert.equal(full.truncated, false);
    assert.equal(full.find_match, true);
    assert.equal(full.cache_hit, true);
    assert.equal(full.network_timings, undefined);
    assert.equal((full.source_network_timings as { request_count: number }).request_count, 1);
    full.title = "Modified by caller";
    assert.equal((await fetchWeb(input)).title, "Forecast");
    await fetchWeb({ ...input, cache_scope: "another-workspace:task" });
    await fetchWeb({ ...input, cache_scope: "workspace:another-task" });
    assert.equal(requests, 3);
    now += 60_001;
    await fetchWeb(input);
    assert.equal(requests, 4);
  } finally { setWebRequestForTests(null); }
});

test("HTTP and HTTPS reads share only a verified redirect, including overlapping requests", async () => {
  let requests = 0;
  setWebRequestForTests(async input => {
    requests += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    return page(String(input.url).replace(/^http:/u, "https:"), "Forecast data. ".repeat(100));
  });
  try {
    const input = { url: "http://weather.example/forecast", format: "text" as const, max_chars: 2_000, cache_scope: "redirect-task" };
    const [plain, secure] = await Promise.all([fetchWeb(input), fetchWeb({ ...input, url: input.url.replace(/^http:/u, "https:") })]);
    assert.equal(requests, 1);
    assert.equal(plain.url, secure.url);
    assert.equal(secure.cache_hit, true);
  } finally { setWebRequestForTests(null); }
  requests = 0;
  setWebRequestForTests(async input => { requests += 1; return page(String(input.url), "Scheme-specific content. ".repeat(100)); });
  try {
    const input = { url: "http://weather.example/forecast", format: "text" as const, max_chars: 2_000, cache_scope: "separate-task" };
    const [plain, secure, repeated] = await Promise.all([fetchWeb(input), fetchWeb({ ...input, url: input.url.replace(/^http:/u, "https:") }), fetchWeb({ ...input, url: input.url.replace(/^http:/u, "https:") })]);
    assert.equal(requests, 2);
    assert.notEqual(plain.url, secure.url);
    assert.equal(repeated.cache_hit, true);
  } finally { setWebRequestForTests(null); }
});

test("failed page reads are not cached as success or reused after recovery", async () => {
  let requests = 0;
  setWebRequestForTests(async input => {
    requests += 1;
    return requests === 1 ? page(String(input.url), "Verification", "WEB 应用防火墙") : page(String(input.url), "Recovered forecast. ".repeat(100));
  });
  try {
    const input = { url: "https://weather.example/forecast", format: "text" as const, max_chars: 2_000, cache_scope: "recovery-task" };
    await assert.rejects(fetchWeb(input), /verification/u);
    assert.equal((await fetchWeb(input)).ok, true);
    assert.equal(requests, 2);
  } finally { setWebRequestForTests(null); }
});

test("search infrastructure cooldowns cross queries without treating off-topic results as an outage", async context => {
  const previous = new Map(["MY_MATE_WEB_SEARCH_PROVIDER", "BRAVE_SEARCH_API_KEY", "TAVILY_API_KEY"].map(key => [key, process.env[key]]));
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
  let now = 100_000;
  context.mock.method(Date, "now", () => now);
  const requested: string[] = [];
  setWebRequestForTests(async input => {
    const url = String(input.url);
    requested.push(new URL(url).hostname);
    if (url.includes("so.com")) return { ...page(url, "Complete the security check to continue", "访问异常页面"), network_timings: { elapsed_ms: 8, dns_ms: 1, request_count: 1, connect_ms: 1, tls_ms: 1, first_byte_ms: 4, download_ms: 1 } };
    if (url.includes("duckduckgo")) throw new WebNetworkError("web_request_timeout", "Fixture timeout");
    return page(url, '<li class="b_algo"><h2><a href="https://example.org/city">城市百科</a></h2></li>');
  });
  try {
    const first = await searchWeb("广州未来天气", 5);
    assert.equal(first.ok, false);
    assert.equal(requested.length, 3);
    assert.equal((first.attempts as Array<{ network_timings?: { request_count: number } }>)[0]?.network_timings?.request_count, 1);
    const second = await searchWeb("深圳未来天气", 5);
    assert.equal(requested.length, 4);
    assert.equal(requested.at(-1), "www.bing.com");
    assert.equal((second.attempts as Array<{ skipped?: boolean }>).filter(attempt => attempt.skipped).length, 2);
    now += 60_001;
    await searchWeb("北京未来天气", 5);
    assert.equal(requested.length, 7);
  } finally {
    setWebRequestForTests(null);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("Main and Sub Agents share authorized page reads without allowing denied tools", async () => {
  resetTestRoot();
  const registry = getCapabilityRegistry();
  const host = getCapabilityPluginHost();
  host.resetForTests();
  registry.clear();
  let requests = 0;
  setWebRequestForTests(async input => { requests += 1; return page(String(input.url), "Verified forecast. ".repeat(100)); });
  try {
    host.discover();
    const connection = verifiedWebProvider();
    const parent = createSession({ initial_message: "Compare cities", created_by: "test" });
    const child = createSession({ initial_message: "Research city", created_by: "test", provider_connection_id: connection.connection_id, model: "retrieval-fixture" });
    child.metadata = { ...child.metadata, parent_session_id: parent.session_id, subagent: true };
    saveSession(child);
    const call = { id: "parent-read", name: "web_fetch", arguments: { url: "https://weather.example/forecast", max_chars: 2_000 } };
    const webTurnState = createConversationWebTurnState();
    const main = await executeConversationTool({ session: parent, call, allowedToolNames: ["web_fetch"], webTurnState });
    for (const find of ["forecast", "missing phrase"]) {
      const view = await executeConversationTool({ session: parent, call: { ...call, id: `find-${find}`, arguments: { ...call.arguments, find } }, allowedToolNames: ["web_fetch"], webTurnState });
      assert.equal(view.content.find, find);
      assert.equal(view.content.find_match, find === "forecast");
    }
    const sub = await executeConversationTool({ session: child, call: { ...call, id: "child-read" }, allowedToolNames: ["web_fetch"] });
    assert.equal(main.is_error, false);
    assert.equal(sub.is_error, false);
    assert.equal(sub.content.cache_hit, true);
    assert.equal(requests, 1);
    let rounds = 0;
    await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id), allowedToolNames: ["web_search"],
      fetchImpl: async (_url, init) => {
        rounds += 1;
        if (rounds === 2) {
          const request = JSON.parse(String(init?.body));
          const denied = request.messages.find((message: { role: string }) => message.role === "tool");
          assert.equal(JSON.parse(denied.content).code, "tool_not_allowed");
        }
        return Response.json({ model: "retrieval-fixture", choices: [{ message: rounds === 1
          ? { role: "assistant", content: null, tool_calls: [{ id: "denied-read", type: "function", function: { name: "web_fetch", arguments: JSON.stringify(call.arguments) } }] }
          : { role: "assistant", content: "The requested tool is not authorized." }, finish_reason: rounds === 1 ? "tool_calls" : "stop" }] });
      } });
    assert.equal(rounds, 2);
    assert.equal(requests, 1);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("DNS failures cool down across queries but HTTP 400 does not disable a search engine", async () => {
  const previous = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "duckduckgo";
  try {
    for (const code of ["web_redirect_limit", "web_dns_failed", "web_dns_empty", "web_dns_timeout", "web_fake_ip_resolution_failed", "web_response_read_failed", "web_search_http_error"]) {
      let requests = 0;
      setWebRequestForTests(async () => { requests += 1; throw new WebNetworkError(code, "Search returned HTTP 503."); });
      await searchWeb("Guangzhou weather", 3);
      const second = await searchWeb("Shenzhen weather", 3);
      assert.equal(requests, 1, code);
      assert.equal((second.attempts as Array<{ skipped?: boolean }>)[0]?.skipped, true);
    }
    let requests = 0;
    setWebRequestForTests(async input => { requests += 1; return { ...page(String(input.url), "Bad query"), status: 400 }; });
    await searchWeb("Bad query", 3);
    await searchWeb("Another query", 3);
    assert.equal(requests, 2);
  } finally {
    setWebRequestForTests(null);
    if (previous === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER; else process.env.MY_MATE_WEB_SEARCH_PROVIDER = previous;
  }
});

test("a challenge does not poison another endpoint on the same host or block resumed work", async () => {
  resetTestRoot();
  const registry = getCapabilityRegistry();
  const host = getCapabilityPluginHost();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async input => String(input.url).includes("/web/") ? page(String(input.url), "当前正在对访问请求进行人机识别检测", "WEB 应用防火墙") : page(String(input.url), "Verified API forecast. ".repeat(100)));
  try {
    host.discover();
    const session = createSession({ initial_message: "Weather", created_by: "test" });
    const state = createConversationWebTurnState();
    const challenge = await executeConversationTool({ session, call: { id: "blocked-page", name: "web_fetch", arguments: { url: "https://weather.example/web/forecast" } }, allowedToolNames: ["web_fetch"], webTurnState: state });
    assert.equal(challenge.content.code, "web_fetch_challenge");
    assert.equal(state.blocked_hosts.has("weather.example"), false);
    restoreConversationWebTurnState(session, [challenge.action_id], state);
    assert.equal(state.blocked_hosts.has("weather.example"), false);
    const result = await executeConversationTool({ session, call: { id: "api-page", name: "web_fetch", arguments: { url: "https://weather.example/api/forecast" } }, allowedToolNames: ["web_fetch"], webTurnState: state });
    assert.equal(result.is_error, false);
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("Main and Sub Agent loops finish naturally after unavailable pages and a valid alternative", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async input => {
    const url = String(input.url);
    if (url.endsWith("/challenge")) return page(url, "Please verify you are human", "WEB 应用防火墙");
    if (url.endsWith("/missing")) return page(url, "您要访问的页面地址已经失效或者页面不存在。", "中央气象台-404错误页面");
    return page(url, "Verified forecast: 28°C, cloudy. ".repeat(20));
  });
  try {
    host.discover();
    const connection = verifiedWebProvider();
    const parent = createSession({ initial_message: "Read the forecast from an available source.", provider_connection_id: connection.connection_id, model: "retrieval-fixture" });
    const child = createSession({ initial_message: "Read the forecast from an available source.", provider_connection_id: connection.connection_id, model: "retrieval-fixture" });
    child.metadata = { ...child.metadata, parent_session_id: parent.session_id, subagent: true };
    saveSession(child);
    for (const session of [parent, child]) {
      let rounds = 0;
      const paths = ["challenge", "missing", "forecast"];
      const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), allowedToolNames: ["web_fetch"],
        fetchImpl: async () => {
          const path = paths[rounds++];
          return Response.json({ model: "retrieval-fixture", choices: [{ message: path
            ? { role: "assistant", content: null, tool_calls: [{ id: `read-${path}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: `https://weather.example/${path}` }) } }] }
            : { role: "assistant", content: "28°C, cloudy. Source: https://weather.example/forecast . The other two sources were unavailable." }, finish_reason: path ? "tool_calls" : "stop" }] });
        } });
      assert.equal(rounds, 4);
      assert.equal(reply.evidence.tool_rounds, 3);
      assert.equal(reply.evidence.semantic_repair_rounds, 0);
      assert.equal(reply.evidence.completion_contract.status, "satisfied");
      assert.equal(reply.evidence.completion_contract.failed_action_ids.length, 2);
      assert.equal(reply.evidence.completion_contract.successful_action_ids.length, 1);
    }
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("historical HTTP 200 error pages cannot be registered as usable sources", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Weather", created_by: "test" });
  for (const [title, content, usability] of [
    ["WEB 应用防火墙", "当前正在对访问请求进行人机识别检测", "login_or_challenge"],
    ["中央气象台-404错误页面", "很抱歉，您要访问的页面地址已经失效或者页面不存在。".repeat(50), "empty"],
  ]) {
    const running = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: title!, toolName: "web_fetch", arguments: { url: `https://weather.example/${encodeURIComponent(title!)}` }, riskLevel: "T0" });
    const action = completeConversationAction({ action: running, result: { ok: true, status: 200, title, content } });
    const registered = registerWebSources({ session, action });
    assert.equal(registered.sources[0]?.usability, usability);
  }
  assert.equal(listWebSources(session.session_id, { usability: "usable" }).length, 0);
});

test("shared retrieval guidance does not require search or change native-search authorization", () => {
  for (const protocol of ["openai-compatible", "openai-responses"] as const) {
    const guidance = conversationWebRuntimeContext({ protocol, metadata: {} }, true);
    assert.match(guidance, /web_search is source discovery, not a mandatory first step/u);
    assert.match(guidance, /Main and Sub Agents follow the same retrieval strategy/u);
    assert.match(guidance, /provider_native_web_search_enabled=false/u);
  }
});


test("find tolerates heading layout while retaining literal passages and offsets", () => {
  const source = "Header\n\n## Requires\n\nPython >=3.10\n\n## Provides Extra";
  const found = findWebEvidence(source, "Requires: Python");
  assert.equal(found.find_match, true);
  assert.equal(found.find_match_kind, "layout_normalized");
  assert.equal(found.find_offset, source.indexOf("Requires"));
  assert.equal(found.find_excerpt, source);
  assert.equal(findWebEvidence(source, "Requires: Ruby").find_match, false);
  assert.equal(findWebEvidence("Requires unrelated Python", "Requires: Python").find_match, false);
  assert.equal(findWebEvidence("Requires\n\nPython then Requires: Python", "Requires: Python").find_match_kind, "literal");
  assert.equal(findWebEvidence("Label\n\nC++", "Label: C++").find_match, true);
});

test("full cached text remains memory-bounded and still serves recent page views", async () => {
  let requests = 0;
  setWebRequestForTests(async input => {
    requests++;
    return { url: String(input.url), status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("x".repeat(1_500_000) + "TAIL_FACT") };
  });
  try {
    const read = (index: number) => fetchWeb({ url: `https://source.example/cache-budget/${index}`, format: "text", max_chars: 1000, find: "TAIL_FACT", cache_scope: "budget-fixture" });
    for (let i = 0; i < 6; i++) assert.equal((await read(i)).find_match, true);
    assert.equal((await read(5)).cache_hit, true);
    assert.equal(requests, 6);
    assert.equal((await read(0)).cache_hit, undefined, "The oldest full page must leave the bounded cache");
    assert.equal(requests, 7);
  } finally { setWebRequestForTests(null); }
});


test("new views reuse verified turn receipts after the shared network cache expires", async context => {
  resetTestRoot();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const session = createSession({ initial_message: "Read package metadata" });
  let requests = 0;
  let now = 100_000;
  context.mock.method(Date, "now", () => now);
  setWebRequestForTests(async input => { requests++; return { ...page(String(input.url), "# Package 1.2.3 " + "intro ".repeat(200) + " Requires Python >=3.10 " + "tail ".repeat(2000)),
    network_timings: { elapsed_ms: 8, dns_ms: 1, request_count: 1, connect_ms: 1, tls_ms: 1, first_byte_ms: 4, download_ms: 1 } }; });
  const read = (state: ReturnType<typeof createConversationWebTurnState>, args: Record<string, unknown>) => executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
    call: { id: `view-${requests}`, name: "web_fetch", arguments: { url: "https://source.example/package", ...args } } });
  try {
    const state = createConversationWebTurnState();
    const first = await read(state, {});
    now += 60_001;
    const focused = await read(state, { find: "Requires Python", max_chars: 1000 });
    assert.equal(focused.content.cache_hit, true);
    assert.equal(focused.content.network_timings, undefined);
    assert.equal(focused.content.find_match, true);
    assert.match(String(focused.content.find_excerpt), />=3\.10/u);
    assert.equal(requests, 1);
    assert.equal(first.content.find, undefined, "Creating a new view cannot mutate its original receipt");
    const negative = await read(state, { find: "NONEXISTENT", max_chars: 1000 });
    assert.equal(negative.content.find_match, false);
    assert.equal(negative.content.find_source_truncated, false);
    assert.equal(requests, 1);
    await read(createConversationWebTurnState(), {});
    assert.equal(requests, 2, "A later turn can refresh the source");
  } finally { setWebRequestForTests(null); }
});
