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

for (const status of [403, 500, 429]) test(`HTTP ${status} keeps its appropriate failure scope across resume`, async () => {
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
    assert.equal(state.blocked_hosts.has("public.example"), status === 429);
    const restored = createConversationWebTurnState();
    restoreConversationWebTurnState(session, [first.action_id], restored);
    assert.equal(restored.blocked_hosts.has("public.example"), status === 429);
    assert.equal((await read("other-path", restored)).is_error, status === 429);
    assert.equal(requests, status === 429 ? 1 : 2);
  } finally {
    setWebRequestForTests(null);
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
  }
});
