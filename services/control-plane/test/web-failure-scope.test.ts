import assert from "node:assert/strict";
import test from "node:test";
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { safeWebRequest, WebNetworkError } from "../src/web-network.js";
import { setWebRequestForTests } from "../src/web-capabilities.js";
import { createConversationWebTurnState, executeConversationTool, restoreConversationWebTurnState } from "../src/conversation-tools.js";
import { recordWebInfrastructureFailures } from "../src/conversation-provider.js";
import { completeConversationAction, createConversationAction, getConversationAction } from "../src/conversation-action-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture() {
  resetTestRoot();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  return createSession({ initial_message: "Read independent public sources" });
}

test("a real transport size-limit error remains page-scoped, including restored legacy receipts", async context => {
  const session = fixture();
  let requests = 0;
  let recovered = false;
  context.mock.method(dns, "lookup", (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof dns.lookup);
  context.mock.method(http, "request", (...args: unknown[]) => {
    requests++;
    const url = args[0] as URL;
    const callback = args.at(-1) as (response: IncomingMessage) => void;
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "text/plain" } });
    const request = Object.assign(new EventEmitter(), {
      setTimeout: () => undefined,
      end: () => queueMicrotask(() => {
        callback(response as unknown as IncomingMessage);
        response.end(url.pathname === "/large" && !recovered ? Buffer.alloc(2_048) : "Verified public source content.");
      }),
      destroy: (error: Error) => { response.destroy(); queueMicrotask(() => request.emit("error", error)); },
    });
    return request as unknown as ClientRequest;
  });
  syncBuiltinESMExports();
  let transportFailure: unknown;
  setWebRequestForTests(async input => {
    try { return await safeWebRequest({ ...input, max_bytes: 1_024 }); }
    catch (error) { transportFailure = error; throw error; }
  });
  try {
    const state = createConversationWebTurnState();
    const first = await executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id: "large", name: "web_fetch", arguments: { url: "http://public.example/large" } } });
    assert.equal(first.content.code, "web_response_too_large");
    assert.ok(transportFailure instanceof WebNetworkError);
    assert.equal(transportFailure.network_timings?.request_count, 1);
    assert.equal((first.content.network_timings as { request_count: number }).request_count, 1);
    assert.equal(state.blocked_hosts.size, 0);
    const second = await executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id: "small", name: "web_fetch", arguments: { url: "http://public.example/small" } } });
    assert.equal(second.is_error, false);
    assert.equal(requests, 2);
    const replay = await executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id: "retry-large", name: "web_fetch", arguments: { url: "http://public.example/large#new", format: "html", find: "another field", max_chars: 1000 } } });
    assert.equal(replay.is_error, true);
    assert.equal(replay.content.code, "web_response_too_large");
    assert.equal(replay.content.cached_failure, true);
    assert.equal(replay.content.original_action_id, first.action_id);
    assert.equal(replay.content.network_timings, undefined, "A cache replay must not report a second network request");
    assert.equal((replay.content.source_network_timings as { request_count: number }).request_count, 1);
    assert.deepEqual(getConversationAction(session.session_id, replay.action_id)?.result, replay.content);
    assert.match(String(first.content.recovery_hint), /after download/u);
    assert.equal(requests, 2);
    const resumedCache = createConversationWebTurnState();
    restoreConversationWebTurnState(session, [replay.action_id], resumedCache);
    const resumedReplay = await executeConversationTool({ session, webTurnState: resumedCache, allowedToolNames: ["web_fetch"],
      call: { id: "resumed-cached-failure", name: "web_fetch", arguments: { url: "http://public.example/large", find: "yet another field" } } });
    assert.equal(resumedReplay.content.original_action_id, first.action_id);
    assert.equal((resumedReplay.content.source_network_timings as { request_count: number }).request_count, 1);
    assert.equal(requests, 2);
    recovered = true;
    const fresh = await executeConversationTool({ session, webTurnState: createConversationWebTurnState(), allowedToolNames: ["web_fetch"],
      call: { id: "fresh-turn", name: "web_fetch", arguments: { url: "http://public.example/large" } } });
    assert.equal(fresh.is_error, false, "A new turn must be allowed to fetch a recovered page");
    assert.equal(requests, 3);
    const legacyResult = { ok: false, code: "web_request_failed", message: "Web request to public.example failed: Web response exceeds 2097152 bytes." };
    const legacy = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "legacy", toolName: "web_fetch", arguments: { url: "http://public.example/old-large" }, riskLevel: "T0" }), result: legacyResult, errorCode: "web_request_failed" });
    const restored = createConversationWebTurnState();
    restoreConversationWebTurnState(session, [first.action_id, legacy.action_id], restored);
    const receipt = { tool_call_id: legacy.tool_call_id, action_id: legacy.action_id, tool_name: "web_fetch", is_error: true, content: legacyResult };
    recordWebInfrastructureFailures(restored, [receipt, receipt]);
    assert.equal(restored.blocked_hosts.size, 0);
    assert.equal(restored.budget_exhausted, false);
    assert.equal(legacy.error_code, "web_request_failed", "historical audit receipts are not rewritten");
    const legacyReplay = await executeConversationTool({ session, webTurnState: restored, allowedToolNames: ["web_fetch"],
      call: { id: "legacy-retry", name: "web_fetch", arguments: { url: "http://public.example/old-large", find: "new field" } } });
    assert.equal(legacyReplay.content.code, "web_response_too_large");
    assert.equal(legacyReplay.content.cached_failure, true);
    assert.equal(legacyReplay.content.original_action_id, legacy.action_id);
    assert.equal(requests, 3);
  } finally {
    setWebRequestForTests(null);
    context.mock.restoreAll();
    syncBuiltinESMExports();
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
  }
});

for (const code of ["web_fetch_empty_content", "web_document_unreadable"] as const) test(`${code} is remembered across task continuation without blocking a new task`, async () => {
  const priorProvider = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "duckduckgo";
  const session = fixture();
  session.metadata = { ...session.metadata, subagent: true, agent_task_id: "task-a" };
  const url = "https://www.liepin.com/job/1972342375.shtml";
  const failed = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: `failed-${code}`, toolName: "web_fetch", arguments: { url }, riskLevel: "T0" }),
    result: { ok: false, code, message: "No readable source content." }, errorCode: code,
  });
  const saved = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: `saved-${code}`, toolName: "web_fetch", arguments: { url: "https://public.example/verified" }, riskLevel: "T0" }),
    result: { ok: true, url: "https://public.example/verified", title: "Verified source", format: "text",
      content: "Previously verified source evidence." },
  });
  const failedSearch = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: `search-${code}`, toolName: "web_search", arguments: { query: "广州 AI 岗位薪资" }, riskLevel: "T0" }),
    result: { ok: false, code: "web_search_unavailable", query_refinement_available: true }, errorCode: "web_search_unavailable",
  });
  const failedSearchAgain = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: `search-again-${code}`, toolName: "web_search", arguments: { query: "广州 大模型 算法薪酬" }, riskLevel: "T0" }),
    result: { ok: false, code: "web_search_unavailable", query_refinement_available: true }, errorCode: "web_search_unavailable",
  });
  let requests = 0;
  setWebRequestForTests(async input => {
    requests += 1;
    const requestUrl = String(input.url);
    if (requestUrl.startsWith("https://html.duckduckgo.com/")) {
      return { url: requestUrl, status: 200, headers: { "content-type": "text/html" },
        body: Buffer.from('<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fresult">Verified result</a><a class="result__snippet">Source preview.</a></div>') };
    }
    return { url: String(input.url), status: 200, headers: { "content-type": "text/html" },
      body: Buffer.from(`<html><body><main>${"Verified public source content. ".repeat(30)}</main></body></html>`) };
  });
  try {
    const resumed = createConversationWebTurnState();
    restoreConversationWebTurnState(session, [], resumed);
    const reused = await executeConversationTool({ session, webTurnState: resumed, allowedToolNames: ["web_fetch"],
      call: { id: "reuse-success", name: "web_fetch", arguments: { url: "https://public.example/verified" } } });
    assert.equal(reused.is_error, false);
    assert.equal(reused.content.cache_hit, true);
    assert.ok(saved.action_id);
    const repeated = await executeConversationTool({ session, webTurnState: resumed, allowedToolNames: ["web_fetch"],
      call: { id: "same-task-retry", name: "web_fetch", arguments: { url } } });
    assert.equal(repeated.is_error, true);
    assert.equal(repeated.content.code, code);
    assert.equal(repeated.content.cached_failure, true);
    assert.equal(repeated.content.original_action_id, failed.action_id);
    assert.equal(resumed.search_calls, 0, "historical task attempts do not spend this continuation's search allowance");
    assert.equal(resumed.fetch_calls, 0, "historical task attempts do not spend this continuation's fetch allowance");
    assert.equal(resumed.limits.search, createConversationWebTurnState().limits.search);
    assert.equal(resumed.seen_search_queries.has("广州 ai 岗位薪资"), true, "historical query attempts remain visible for duplicate control");
    assert.equal(resumed.infrastructure_failures.get("web_search_refinement"), 2,
      "only the trailing refinable search failures survive a task continuation");
    assert.equal(requests, 0, "the resumed task must not repeat an unreadable source request");
    assert.ok(failedSearch.action_id);
    assert.ok(failedSearchAgain.action_id);
    const duplicateSearch = await executeConversationTool({ session, webTurnState: resumed, allowedToolNames: ["web_fetch", "web_search"],
      call: { id: "same-query-again", name: "web_search", arguments: { query: "广州  AI 岗位薪资" } } });
    assert.equal(duplicateSearch.content.code, "web_search_duplicate_skipped");
    assert.equal(requests, 0, "an exact query is not sent again after resume");
    const distinctSearch = await executeConversationTool({ session, webTurnState: resumed, allowedToolNames: ["web_fetch", "web_search"],
      call: { id: "new-query", name: "web_search", arguments: { query: "广州 机器学习 职位 招聘" } } });
    assert.equal(distinctSearch.is_error, false, "a distinct query retains its own search opportunity");
    assert.equal(resumed.search_calls, 1);
    assert.equal(requests, 1);

    const freshTask = createSession({ initial_message: "Retry with a different source task", created_by: "test" });
    freshTask.metadata = { ...freshTask.metadata, subagent: true, agent_task_id: "task-b" };
    const freshState = createConversationWebTurnState();
    restoreConversationWebTurnState(freshTask, [], freshState);
    const requestsBeforeFreshTask = requests;
    const retried = await executeConversationTool({ session: freshTask, webTurnState: freshState, allowedToolNames: ["web_fetch"],
      call: { id: "new-task-retry", name: "web_fetch", arguments: { url } } });
    assert.equal(retried.is_error, false);
    assert.equal(requests, requestsBeforeFreshTask + 1, "a different task may retry the same URL");
  } finally {
    setWebRequestForTests(null);
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    if (priorProvider === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER;
    else process.env.MY_MATE_WEB_SEARCH_PROVIDER = priorProvider;
  }
});

test("a successful source read clears the persisted refinable-search failure streak", () => {
  const session = fixture();
  session.metadata = { ...session.metadata, subagent: true, agent_task_id: "task-with-recovery" };
  for (let index = 0; index < 2; index += 1) completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: `failed-search-${index}`, toolName: "web_search", arguments: { query: `distinct query ${index}` }, riskLevel: "T0" }),
    result: { ok: false, code: "web_search_unavailable", query_refinement_available: true }, errorCode: "web_search_unavailable",
  });
  completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "successful-source", toolName: "web_fetch", arguments: { url: "https://public.example/source" }, riskLevel: "T0" }),
    result: { ok: true, url: "https://public.example/source", content: "Verified evidence." },
  });
  const resumed = createConversationWebTurnState();
  restoreConversationWebTurnState(session, [], resumed);
  assert.equal(resumed.infrastructure_failures.has("web_search_refinement"), false);
});

for (const status of [403, 500, 429]) test(`HTTP ${status} keeps its appropriate failure scope across resume`, async () => {
  const blocksHost = status === 429; // path denials and a single 5xx do not establish an origin outage
  const session = fixture();
  let requests = 0;
  setWebRequestForTests(async input => {
    requests++;
    return { url: String(input.url), status: requests === 1 ? status : 200, headers: { "content-type": "text/plain" }, body: Buffer.from("Public document contents.") };
  });
  try {
    const state = createConversationWebTurnState();
    const read = (id: string, webTurnState = state) => executeConversationTool({ session, webTurnState, allowedToolNames: ["web_fetch"],
      call: { id, name: "web_fetch", arguments: { url: `https://public.example/${id}` } } });
    const first = await read("failed-path");
    assert.equal(first.is_error, true);
    assert.equal(state.blocked_hosts.has("public.example"), blocksHost);
    const restored = createConversationWebTurnState();
    restoreConversationWebTurnState(session, [first.action_id], restored);
    assert.equal(restored.blocked_hosts.has("public.example"), blocksHost);
    assert.equal((await read("other-path", restored)).is_error, blocksHost);
    assert.equal(requests, blocksHost ? 1 : 2);
  } finally {
    setWebRequestForTests(null);
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
  }
});
