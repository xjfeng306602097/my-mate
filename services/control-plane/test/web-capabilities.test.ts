import assert from "node:assert/strict";
import test from "node:test";
import * as tls from "node:tls";
import { completeConversationAction, getConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import {
  createConversationWebTurnState,
  restoreConversationWebTurnState,
  executeConversationTool,
  getConversationToolDefinitions,
  type ConversationDesktopCapabilityRequest,
} from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession } from "../src/session-store.js";
import { fetchWeb, setWebRequestForTests } from "../src/web-capabilities.js";
import { requestVerifiedAddresses, resolvePublicWebUrl, WebNetworkError } from "../src/web-network.js";
import { resetTestRoot } from "./helpers.js";

function response(input: {
  url: string;
  contentType: string;
  body: string;
  status?: number;
}) {
  return Promise.resolve({
    url: input.url,
    status: input.status || 200,
    headers: { "content-type": input.contentType },
    body: new TextEncoder().encode(input.body),
  });
}

test("fetch extracts and finds text in a published HTML fragment without a body wrapper", async () => {
  const url = "https://publisher.example/technical-note";
  setWebRequestForTests(async () => response({ url, contentType: "text/html", body:
    '<script>untrusted_code()</script><pre>June 2023\n\nA packet limit of 310 octets was adopted.</pre>' }));
  try {
    const result = await fetchWeb({ url, format: "text", max_chars: 1_000, find: "packet limit" });
    assert.equal(result.find_match, true);
    assert.match(String(result.find_excerpt), /310 octets/u);
    assert.match(String(result.content), /June 2023/u);
    assert.doesNotMatch(String(result.content), /untrusted_code/u);
  } finally { setWebRequestForTests(null); }
});

test("Fake-IP DNS verification installs trusted system certificates before its first HTTPS lookup", async () => {
  const certificateApi = tls as unknown as {
    getCACertificates?: (type: "system" | "default") => string[];
    setDefaultCACertificates?: (certificates: string[]) => void;
  };
  const resolved = await resolvePublicWebUrl("https://public.example.org/article", {
    lookupImpl: async () => [{ address: "198.18.0.44", family: 4 as const }],
    dohFetchImpl: async () => {
      if (certificateApi.getCACertificates && certificateApi.setDefaultCACertificates) {
        const trusted = new Set(certificateApi.getCACertificates("default"));
        assert.ok(certificateApi.getCACertificates("system").every(certificate => trusted.has(certificate)),
          "DoH must trust the system certificate store before performing DNS verification");
      }
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
        { headers: { "content-type": "application/dns-json" } });
    },
  });
  assert.deepEqual(resolved.addresses, [{ address: "93.184.216.34", family: 4 }]);
});

test("a public GET can recover from a dead CDN address without retrying a TLS policy failure", async () => {
  const addresses = [{ address: "1.1.1.1", family: 4 as const }, { address: "8.8.8.8", family: 4 as const }];
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const result = await requestVerifiedAddresses(addresses, signal, async ({ address }) => {
    calls.push(address);
    if (address === addresses[0]!.address) throw Object.assign(new Error("Socket reset"), { code: "ECONNRESET" });
    return address;
  });
  assert.equal(result, addresses[1]!.address);
  assert.deepEqual(calls, addresses.map(item => item.address));
  calls.length = 0;
  const failure = Object.assign(new Error("Invalid certificate"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  await assert.rejects(requestVerifiedAddresses(addresses, signal, async ({ address }) => {
    calls.push(address);
    throw failure;
  }), failure);
  assert.deepEqual(calls, [addresses[0]!.address]);
});

test("Web fetch preserves Chinese job evidence declared as GBK in HTTP or HTML metadata", async () => {
  resetTestRoot();
  // GBK bytes for 广州大模型工程师 薪酬：12000～20000元 from the legacy recruitment-page shape.
  const gbk = Buffer.from("b9e3d6ddb4f3c4a3d0cdb9a4b3cccaa620d0bdb3eaa3ba3132303030a1ab3230303030d4aa", "hex");
  for (const [contentType, meta] of [
    ["text/html; charset=gbk", ""],
    ["text/html", '<meta charset="gb2312">'],
    ["text/html", '<meta http-equiv="Content-Type" content="text/html; charset=GB18030">'],
  ]) {
    setWebRequestForTests(async input => ({ url: String(input.url), status: 200, headers: { "content-type": contentType! },
      body: Buffer.concat([Buffer.from(`<html><head>${meta}</head><body><main><p>`), gbk, Buffer.from("</p></main></body></html>")]) }));
    try {
      const page = await fetchWeb({ url: "https://jobs.example/jobInfo.jsp?recruit_no=123", max_chars: 2000, format: "text", find: "薪酬" });
      assert.equal(page.content, "广州大模型工程师 薪酬：12000～20000元");
      assert.equal(page.find_match, true);
      assert.doesNotMatch(String(page.content), /\uFFFD/u);
    } finally { setWebRequestForTests(null); }
  }
});

test("Web text decoding honors a UTF-8 BOM and tolerates unsupported charset labels", async () => {
  resetTestRoot();
  const html = "<html><body><main>广州薪酬正文</main></body></html>";
  for (const [contentType, bom] of [["text/html; charset=gbk", true], ["text/html; charset=invalid-encoding", false]] as const) {
    setWebRequestForTests(async input => ({ url: String(input.url), status: 200, headers: { "content-type": contentType },
      body: Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(html)]) }));
    try { assert.equal((await fetchWeb({ url: "https://jobs.example/article", max_chars: 2000, format: "text" })).content, "广州薪酬正文"); }
    finally { setWebRequestForTests(null); }
  }
});

test("Web capability plugin searches, extracts HTML, and blocks local targets", async () => {
  resetTestRoot();
  const priorProvider = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "duckduckgo";
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    if (url.startsWith("https://html.duckduckgo.com/")) {
      return await response({
        url,
        contentType: "text/html; charset=utf-8",
        body: `
          <html><body>
            <div class="result">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle">Example Article</a>
              <a class="result__snippet">A useful current result.</a>
            </div>
          </body></html>
        `,
      });
    }
    return await response({
      url: "https://example.com/article",
      contentType: "text/html; charset=utf-8",
      body: `
        <html>
          <head><title>Example Article</title><meta name="description" content="Article summary"></head>
          <body>
            <nav>Navigation noise</nav>
            <main><h1>Web Capability</h1><p>Readable article content.</p><script>secret()</script></main>
          </body>
        </html>
      `,
    });
  });
  try {
    const plugins = host.discover();
    assert.equal(plugins.find((plugin) => plugin.plugin_id === "web.core")?.status, "ready");
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "web_search"), true);
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "web_fetch"), true);
    assert.equal(registry.getCapability("web_search")?.execution_policy?.max_attempts, 1,
      "Search engine fallback must not be multiplied by a registry-level retry");
    assert.equal(registry.getCapability("web_fetch")?.execution_policy?.max_attempts, 1,
      "Failed reads return to the Agent loop instead of repeating the same network timeout inside the registry");

    const session = createSession({ initial_message: "Research the web", created_by: "test" });
    const search = await executeConversationTool({
      session,
      call: { id: "web-search-1", name: "web_search", arguments: { query: "example", limit: 3 } },
    });
    assert.equal(search.is_error, false);
    assert.equal(search.content.provider, "duckduckgo");
    assert.equal((search.content.results as Array<{ url: string }>)[0]?.url, "https://example.com/article");
    assert.equal(search.content.untrusted_content, true);

    const fetched = await executeConversationTool({
      session,
      call: { id: "web-fetch-1", name: "web_fetch", arguments: { url: "https://example.com/article" } },
    });
    assert.equal(fetched.is_error, false);
    assert.equal(fetched.content.title, "Example Article");
    assert.match(String(fetched.content.content), /# Web Capability/u);
    assert.match(String(fetched.content.content), /Readable article content/u);
    assert.doesNotMatch(String(fetched.content.content), /Navigation noise|secret\(\)/u);

    setWebRequestForTests(null);
    const blocked = await executeConversationTool({
      session,
      call: { id: "web-fetch-blocked", name: "web_fetch", arguments: { url: "http://127.0.0.1/private" } },
    });
    assert.equal(blocked.is_error, true);
    assert.equal(blocked.content.code, "web_url_private_blocked");
    assert.match(String(blocked.content.message), /private|local/iu);

    await assert.rejects(resolvePublicWebUrl("http://127.0.0.1/private"), /private|local/iu);
    await assert.rejects(resolvePublicWebUrl("http://localhost/private"), /private|local/iu);
    await assert.rejects(resolvePublicWebUrl("file:///etc/passwd"), /HTTP and HTTPS/iu);
    assert.equal((await resolvePublicWebUrl("https://93.184.216.34/")).addresses[0]?.address, "93.184.216.34");
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
    if (priorProvider === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER;
    else process.env.MY_MATE_WEB_SEARCH_PROVIDER = priorProvider;
  }
});

test("Fake-IP verification does not wait for an unused IPv6 query or losing resolver", async () => {
  const calls: string[] = [];
  const losingSignals: AbortSignal[] = [];
  const resolved = await resolvePublicWebUrl("https://public.example.org/article", {
    lookupImpl: async () => [{ address: "198.18.0.44", family: 4 as const }],
    timeoutMs: 100,
    dohFetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push(`${url.hostname}:${url.searchParams.get("type")}`);
      if (url.hostname !== "dns.google") {
        losingSignals.push(init!.signal!);
        return await new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        });
      }
      assert.equal(url.searchParams.get("type"), "A");
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] });
    },
  });
  assert.deepEqual(resolved.addresses, [{ address: "93.184.216.34", family: 4 }]);
  assert.ok(calls.every(call => call.endsWith(":A")));
  assert.ok(losingSignals.length > 0 && losingSignals.every(signal => signal.aborted));
});

test("Fake-IP verification uses reachable regional resolvers without trusting private DNS answers", async () => {
  for (const resolver of ["dns.alidns.com", "doh.pub"]) {
    for (const address of ["93.184.216.34", "127.0.0.1", "198.18.0.44"]) {
      const resolution = resolvePublicWebUrl("https://public.example.org/article", {
        lookupImpl: async () => [{ address: "198.18.0.44", family: 4 as const }],
        dohFetchImpl: async input => {
          if (new URL(String(input)).hostname !== resolver) throw new Error("Resolver unavailable");
          return Response.json({ Status: 0, Answer: [{ type: 1, data: address }] });
        },
      });
      if (address === "93.184.216.34") {
        assert.deepEqual((await resolution).addresses, [{ address, family: 4 }]);
      } else {
        await assert.rejects(resolution, (error: unknown) => error instanceof WebNetworkError && error.code === "web_url_private_blocked");
      }
    }
  }
});

test("Fake-IP verification supports IPv6-only hosts and cancels timed-out DoH requests", async () => {
  const lookupImpl = async () => [{ address: "198.18.0.44", family: 4 as const }];
  const resolved = await resolvePublicWebUrl("https://ipv6.example.org/", {
    lookupImpl,
    dohFetchImpl: async input => {
      const url = new URL(String(input));
      return Response.json({ Status: 0, Answer: url.searchParams.get("type") === "A" ? [] : [{ type: 28, data: "2606:4700:4700::1111" }] });
    },
  });
  assert.deepEqual(resolved.addresses, [{ address: "2606:4700:4700::1111", family: 6 }]);
  const signals: AbortSignal[] = [];
  await assert.rejects(resolvePublicWebUrl("https://timeout.example.org/", {
    lookupImpl, timeoutMs: 20,
    dohFetchImpl: async (_input, init) => {
      signals.push(init!.signal!);
      return await new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      });
    },
  }), (error: unknown) => error instanceof WebNetworkError && error.code === "web_dns_timeout");
  assert.ok(signals.length > 0 && signals.every(signal => signal.aborted));
});

test("a verified Fake-IP answer is reused, survives a resolver outage, and never caches a private answer", async (t) => {
  const lookupImpl = async () => [{ address: "198.18.0.44", family: 4 as const }];
  let calls = 0;
  let outage = false;
  const dohFetchImpl = (async (input: string | URL | Request) => {
    calls += 1;
    if (outage) throw new Error("Resolver unavailable");
    const type = new URL(String(input)).searchParams.get("type");
    return Response.json({ Status: 0, Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
  }) as typeof fetch;
  // Only the clock is mocked, starting from the real time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const resolve = () => resolvePublicWebUrl("https://cached.example.org/", { lookupImpl, dohFetchImpl });
  const expected = [{ address: "93.184.216.34", family: 4 }];

  assert.deepEqual((await resolve()).addresses, expected);
  const afterFirst = calls;
  assert.deepEqual((await resolve()).addresses, expected);
  assert.equal(calls, afterFirst, "a fresh answer must not query the resolvers again");

  // Past the fresh window the resolvers are asked again; if they are down the
  // earlier verified answer still serves the request.
  t.mock.timers.tick(6 * 60_000);
  outage = true;
  assert.deepEqual((await resolve()).addresses, expected);
  assert.ok(calls > afterFirst);
  // An answer older than the stale limit is not trusted any more.
  t.mock.timers.tick(61 * 60_000);
  await assert.rejects(resolve(), (error: unknown) => error instanceof WebNetworkError && error.code === "web_fake_ip_resolution_failed");
  t.mock.timers.reset();

  // A private answer is rejected every time, never remembered as verified.
  const privateDoh = (async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] })) as typeof fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(resolvePublicWebUrl("https://private.example.org/", { lookupImpl, dohFetchImpl: privateDoh }),
      (error: unknown) => error instanceof WebNetworkError && error.code === "web_url_private_blocked");
  }
});

test("public DNS verification is bounded even when the system resolver never settles", async () => {
  await assert.rejects(resolvePublicWebUrl("https://public.example.org/", {
    lookupImpl: () => new Promise(() => {}), timeoutMs: 20,
  }), (error: unknown) => error instanceof WebNetworkError && error.code === "web_dns_timeout");
});

test("HTML extraction emits each nested block once while preserving equal values in distinct sections", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async input => await response({ url: String(input.url), contentType: "text/html", body:
    '<main><ul><li><h2>广州</h2><p>31℃</p><a href="/guangzhou">广州来源</a></li><li><h2>深圳</h2><p>31℃</p></li></ul><blockquote><p>防晒建议</p></blockquote></main>' }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read supplied cities" });
    const result = await executeConversationTool({ session, call: { id: "nested-html", name: "web_fetch", arguments: { url: "https://public.example/cities" } } });
    const content = String(result.content.content);
    assert.equal(result.is_error, false);
    assert.equal(content.match(/31℃/gu)?.length, 2);
    assert.equal(content.match(/防晒建议/gu)?.length, 1);
    assert.match(content, /广州来源 \(https:\/\/public.example\/guangzhou\)/u);
    assert.match(content, /广州/u);
    assert.match(content, /深圳/u);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("public URL resolution verifies proxy Fake-IP answers through trusted DNS without weakening SSRF blocks", async () => {
  const fakeIpLookup = async () => [{ address: "198.18.0.44", family: 4 as const }];
  const publicDoh = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const type = url.searchParams.get("type");
    return new Response(JSON.stringify({
      Status: 0,
      Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
    }), { status: 200, headers: { "content-type": "application/dns-json" } });
  };
  const resolved = await resolvePublicWebUrl("https://public.example.org/article", {
    lookupImpl: fakeIpLookup,
    dohFetchImpl: publicDoh as typeof fetch,
  });
  assert.deepEqual(resolved.addresses, [{ address: "93.184.216.34", family: 4 }]);

  await assert.rejects(
    resolvePublicWebUrl("https://public.example.org/private", {
      lookupImpl: fakeIpLookup,
      dohFetchImpl: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        return new Response(JSON.stringify({
          Status: 0,
          Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "127.0.0.1" }] : [],
        }), { status: 200, headers: { "content-type": "application/dns-json" } });
      }) as typeof fetch,
    }),
    (error: unknown) => error instanceof WebNetworkError && error.code === "web_url_private_blocked",
  );
  await assert.rejects(
    resolvePublicWebUrl("https://198.18.0.44/"),
    (error: unknown) => error instanceof WebNetworkError && error.code === "web_url_private_blocked",
  );
});

test("parallel Web Fetch serializes complete browser fallback sequences and keeps results bound to URLs", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  setWebRequestForTests(async input => response({ url: String(input.url), contentType: "text/html", body: "blocked", status: 403 }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const firstNavigation = new Promise<void>(resolve => { entered = resolve; });
  try {
    host.discover();
    const session = createSession({ initial_message: "Read two protected articles" });
    const webTurnState = createConversationWebTurnState();
    const sequence: string[] = [];
    let currentUrl = "";
    const desktop = async (request: ConversationDesktopCapabilityRequest) => {
      sequence.push(String(request.capability_id));
      if (request.capability_id === "browser_navigate") {
        currentUrl = String(request.arguments?.url);
        if (sequence.length === 1) { entered(); await gate; }
      }
      const action = getConversationAction(session.session_id, request.action_id)!;
      completeConversationAction({ action, result: { ok: true, browser_session_id: "browser_test_shared", url: currentUrl,
        ...(request.capability_id === "browser_snapshot" ? { text: (`Verified rendered content from ${currentUrl}. `).repeat(8), truncated: false }
          : request.capability_id === "browser_close" ? { closed: true } : { title: "Protected article" }) } });
    };
    const read = (label: string) => executeConversationTool({ session,
      call: { id: label, name: "web_fetch", arguments: { url: `https://example.com/${label}` } }, webTurnState, onDesktopCapability: desktop });
    const first = read("first");
    await firstNavigation;
    const second = read("second");
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(sequence, ["browser_navigate"], "the second fallback must wait until the first closes");
    release();
    const results = await Promise.all([first, second]);
    assert.ok(results.every(result => !result.is_error), JSON.stringify(results));
    assert.deepEqual(sequence, ["browser_navigate", "browser_snapshot", "browser_close", "browser_navigate", "browser_snapshot", "browser_close"]);
    for (const [index, label] of ["first", "second"].entries()) {
      assert.equal(results[index]!.is_error, false, JSON.stringify(results[index]!.content));
      assert.match(String(results[index]!.content.content), new RegExp(`example.com/${label}`));
    }
  } finally {
    release(); setWebRequestForTests(null); host.resetForTests(); registry.clear();
  }
});

test("Web Fetch falls back to the isolated browser without exposing an intermediate failure", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async (input) => await response({
    url: String(input.url),
    contentType: "text/html",
    body: "blocked",
    status: 403,
  }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read a protected article", created_by: "test" });
    const progress: string[] = [];
    const webTurnState = createConversationWebTurnState();
    let desktopCalls = 0;
    const renderedText = "Rendered article content with enough meaningful detail for the reader. ".repeat(3).trim();
    const desktop = async (request: ConversationDesktopCapabilityRequest) => {
      desktopCalls += 1;
      const action = getConversationAction(session.session_id, request.action_id);
      assert.ok(action);
      const capabilityId = String(request.capability_id || "");
      const result = capabilityId === "browser_navigate"
        ? { ok: true, browser_session_id: "browser_test_1", url: request.arguments?.url, title: "Protected article" }
        : capabilityId === "browser_snapshot"
          ? { ok: true, browser_session_id: "browser_test_1", url: "https://example.com/protected", title: "Protected article", text: renderedText, truncated: false }
          : { ok: true, browser_session_id: "browser_test_1", closed: true };
      completeConversationAction({ action, result });
    };
    const fetched = await executeConversationTool({
      session,
      call: { id: "web-fetch-fallback", name: "web_fetch", arguments: { url: "https://example.com/protected" } },
      webTurnState,
      onDesktopCapability: desktop,
      onProgress: (event) => { progress.push(event.summary); },
    });
    assert.equal(fetched.is_error, false);
    assert.equal(fetched.content.fetch_mode, "isolated_browser");
    assert.equal(fetched.content.content, renderedText);
    assert.equal((fetched.content.direct_fetch_error as { code?: string }).code, "web_fetch_access_denied");
    assert.equal(progress.some((summary) => summary === "Reading a webpage failed"), false);
    assert.equal(progress.includes("Direct read blocked; trying an isolated browser"), true);
    assert.equal(progress.includes("Webpage read in an isolated browser"), true);
    const actions = listConversationActions(session.session_id);
    assert.equal(actions.find((action) => action.tool_name === "web_fetch")?.status, "succeeded");
    assert.equal(actions.filter((action) => action.tool_name.startsWith("browser_")).length, 3);
    const duplicateNavigate = await executeConversationTool({
      session,
      call: { id: "browser-duplicate", name: "browser_navigate", arguments: { url: "https://example.com/protected/", mode: "isolated" } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    assert.equal(duplicateNavigate.is_error, false);
    assert.equal(duplicateNavigate.content.skipped, true);
    assert.equal(duplicateNavigate.content.already_read, true);
    assert.equal(desktopCalls, 3);
    const secondDuplicate = await executeConversationTool({
      session,
      call: { id: "browser-duplicate-2", name: "browser_navigate", arguments: { url: "https://example.com/protected", mode: "isolated" } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    assert.equal(secondDuplicate.content.skipped, true);
    assert.equal(webTurnState.budget_exhausted, false, "cached reads must not disable unrelated Web work");
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

for (const desktopConnected of [false, true]) test(`Web Fetch explains missing browser authorization without executing it (desktop=${desktopConnected})`, async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  setWebRequestForTests(async input => await response({ url: String(input.url), contentType: "text/html", body: "blocked", status: 403 }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read a public source", created_by: "test" });
    let calls = 0;
    const result = await executeConversationTool({ session, allowedToolNames: ["web_fetch"],
      call: { id: "explain-missing-fallback", name: "web_fetch", arguments: { url: "https://example.com/protected" } },
      ...(desktopConnected ? { onDesktopCapability: async () => { calls++; } } : {}),
    });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "web_fetch_access_denied");
    assert.deepEqual((result.content.browser_fallback as { missing_tools: string[] }).missing_tools, ["browser_navigate", "browser_snapshot", "browser_close"]);
    assert.equal((result.content.browser_fallback as { reason: string }).reason, "tools_not_authorized");
    assert.equal(calls, 0);
    assert.equal(listConversationActions(session.session_id).filter(action => action.tool_name.startsWith("browser_")).length, 0);
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("Web Fetch cache separates formats while preserving requested content views", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let requests = 0;
  const body = `<html><body><main>${"Source content ".repeat(300)}</main></body></html>`;
  setWebRequestForTests(async (input) => {
    requests += 1;
    return await response({ url: String(input.url), contentType: "text/html", body });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "Read source formats", created_by: "test" });
    const webTurnState = createConversationWebTurnState();
    const read = async (id: string, format: "text" | "html", max_chars: number) => await executeConversationTool({
      session,
      call: { id, name: "web_fetch", arguments: { url: "https://example.com/source", format, max_chars } },
      webTurnState,
    });
    const shortText = await read("web-cache-short-text", "text", 1_000);
    const longText = await read("web-cache-long-text", "text", 2_000);
    const html = await read("web-cache-html", "html", 2_000);
    const repeatedHtml = await read("web-cache-html-repeat", "html", 2_000);
    const repeatedHtmlAgain = await read("web-cache-html-repeat-again", "html", 2_000);
    assert.equal(shortText.is_error, false);
    assert.equal(longText.is_error, false);
    assert.equal(html.is_error, false);
    assert.equal(longText.content.format, "text");
    assert.equal(String(longText.content.content).length, 2_000);
    assert.equal(longText.content.cache_hit, true);
    assert.equal(html.content.format, "html");
    assert.equal(String(html.content.content), body.slice(0, 2_000));
    assert.equal(repeatedHtml.content.cache_hit, true);
    assert.equal(repeatedHtmlAgain.content.cache_hit, true);
    assert.equal(requests, 2);
    assert.equal(webTurnState.budget_exhausted, false, "cached views do not consume the Web execution budget");
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Web Fetch can use its browser fallback after a text read of the same URL", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let blocked = false;
  let browserCalls = 0;
  setWebRequestForTests(async (input) => await response({
    url: String(input.url), contentType: "text/html", body: blocked ? "blocked" : `<main>${"Direct text ".repeat(200)}</main>`, status: blocked ? 403 : 200,
  }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Retry protected source", created_by: "test" });
    const webTurnState = createConversationWebTurnState();
    const desktop = async (request: ConversationDesktopCapabilityRequest) => {
      browserCalls += 1;
      const action = getConversationAction(session.session_id, request.action_id);
      assert.ok(action);
      const result = request.capability_id === "browser_navigate"
        ? { ok: true, browser_session_id: "browser_cached_text", url: request.arguments?.url, title: "Protected source" }
        : request.capability_id === "browser_snapshot"
          ? { ok: true, browser_session_id: "browser_cached_text", url: request.arguments?.url, title: "Protected source", text: "Browser source content ".repeat(30) }
          : { ok: true, browser_session_id: "browser_cached_text", closed: true };
      completeConversationAction({ action, result });
    };
    const text = await executeConversationTool({
      session,
      call: { id: "cached-text", name: "web_fetch", arguments: { url: "https://example.com/protected-source", format: "text", max_chars: 1_000 } },
      webTurnState,
    });
    blocked = true;
    const html = await executeConversationTool({
      session,
      call: { id: "fallback-after-text", name: "web_fetch", arguments: { url: "https://example.com/protected-source", format: "html", max_chars: 1_000 } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    assert.equal(text.is_error, false);
    assert.equal(html.is_error, false);
    assert.equal(html.content.fetch_mode, "isolated_browser");
    assert.equal(browserCalls, 3);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Web Fetch does not enter recursive browser fallback after its Turn is fenced", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async (input) => await response({
    url: String(input.url),
    contentType: "text/html",
    body: "blocked",
    status: 403,
  }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read a protected article", created_by: "test" });
    const controller = new AbortController();
    const fenceError = Object.assign(new Error("Conversation turn lease was fenced."), {
      code: "conversation_turn_lease_fenced",
    });
    let desktopCalls = 0;
    await assert.rejects(
      executeConversationTool({
        session,
        signal: controller.signal,
        turnRequestId: "turn-request-browser-fence",
        call: { id: "web-fetch-fenced-fallback", name: "web_fetch", arguments: { url: "https://example.com/protected" } },
        webTurnState: createConversationWebTurnState(),
        onDesktopCapability: async () => { desktopCalls += 1; },
        onProgress: (event) => {
          if (event.summary === "Direct read blocked; trying an isolated browser") controller.abort(fenceError);
        },
      }),
      (error: unknown) => error === fenceError,
    );
    assert.equal(desktopCalls, 0);
    const actions = listConversationActions(session.session_id);
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.tool_name, "web_fetch");
    assert.equal(actions[0]?.turn_request_id, "turn-request-browser-fence");
    assert.equal(actions[0]?.status, "running");
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Web Fetch retries one low-value isolated snapshot with a full load in the same browser session", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async (input) => await response({
    url: String(input.url),
    contentType: "text/html",
    body: "blocked",
    status: 403,
  }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read a protected article", created_by: "test" });
    const webTurnState = createConversationWebTurnState();
    let snapshotCalls = 0;
    let fullNavigateCalls = 0;
    const desktop = async (request: ConversationDesktopCapabilityRequest) => {
      const action = getConversationAction(session.session_id, request.action_id);
      assert.ok(action);
      const capabilityId = String(request.capability_id || "");
      let result: Record<string, unknown>;
      if (capabilityId === "browser_navigate") {
        if (request.arguments?.read_only_extract === false) {
          fullNavigateCalls += 1;
          assert.equal(request.arguments.browser_session_id, "browser_retry_1");
        }
        result = { ok: true, browser_session_id: "browser_retry_1", url: request.arguments?.url, title: "" };
      } else if (capabilityId === "browser_snapshot") {
        snapshotCalls += 1;
        result = snapshotCalls === 1
          ? { ok: true, browser_session_id: "browser_retry_1", url: request.arguments?.url, title: "example.com", text: "Enable JavaScript to continue" }
          : { ok: true, browser_session_id: "browser_retry_1", url: "https://example.com/article", title: "Full article", text: "Full rendered article body. ".repeat(12) };
      } else {
        result = { ok: true, browser_session_id: "browser_retry_1", closed: true };
      }
      completeConversationAction({ action, result });
    };
    const fetched = await executeConversationTool({
      session,
      call: { id: "web-fetch-retry", name: "web_fetch", arguments: { url: "https://example.com/article" } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    assert.equal(fetched.is_error, false);
    assert.equal(snapshotCalls, 2);
    assert.equal(fullNavigateCalls, 1);
    assert.match(String(fetched.content.content), /Full rendered article body/u);
    assert.equal(listConversationActions(session.session_id).filter((action) => action.tool_name === "browser_navigate").length, 2);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Web Fetch opens a per-turn host circuit after direct and browser reads both fail", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let directRequests = 0;
  setWebRequestForTests(async () => {
    directRequests += 1;
    throw new WebNetworkError("web_request_timeout", "Web request timed out.");
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "Read an unavailable site", created_by: "test" });
    const webTurnState = createConversationWebTurnState();
    const desktop = async (request: ConversationDesktopCapabilityRequest) => {
      const action = getConversationAction(session.session_id, request.action_id);
      assert.ok(action);
      completeConversationAction({
        action,
        result: { ok: false, code: "browser_navigation_failed", message: "Browser navigation timed out." },
        errorCode: "browser_navigation_failed",
      });
    };
    const first = await executeConversationTool({
      session,
      call: { id: "web-fetch-timeout-1", name: "web_fetch", arguments: { url: "https://slow.example/article-1" } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    const second = await executeConversationTool({
      session,
      call: { id: "web-fetch-timeout-2", name: "web_fetch", arguments: { url: "https://slow.example/article-2" } },
      webTurnState,
      onDesktopCapability: desktop,
    });
    assert.equal(first.is_error, true);
    assert.equal(first.content.code, "web_request_timeout");
    assert.equal(second.is_error, true);
    assert.equal(second.content.code, "web_host_circuit_open");
    assert.equal(directRequests, 1);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("Web research state stops additional searches after the bounded evidence budget", async () => {
  resetTestRoot();
  const priorProvider = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "duckduckgo";
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let requests = 0;
  setWebRequestForTests(async (input) => {
    requests += 1;
    return await response({ url: String(input.url), contentType: "text/html", body: "<html><body></body></html>" });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "Bounded research", created_by: "test" });
    const webTurnState = createConversationWebTurnState();
    const searchBudget = webTurnState.limits.search;
    assert.equal(searchBudget, 12);
    for (let index = 0; index < searchBudget; index += 1) {
      const result = await executeConversationTool({
        session,
        call: { id: `web-search-${index}`, name: "web_search", arguments: { query: `distinct query ${index}` } },
        webTurnState,
      });
      assert.equal(result.is_error, false);
    }
    const blocked = await executeConversationTool({
      session,
      call: { id: "web-search-over-budget", name: "web_search", arguments: { query: "one query too many" } },
      webTurnState,
    });
    assert.equal(blocked.is_error, true);
    assert.equal(blocked.content.code, "web_research_budget_reached");
    assert.equal(webTurnState.budget_exhausted, false);
    assert.equal(webTurnState.exhausted_tools.has("web_search"), true);
    assert.equal(requests, searchBudget);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
    if (priorProvider === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER;
    else process.env.MY_MATE_WEB_SEARCH_PROVIDER = priorProvider;
  }
});

test("Web resume preserves cached reads and failed hosts without importing another session's actions", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let requests = 0;
  setWebRequestForTests(async (input) => {
    requests += 1;
    return await response({ url: String(input.url), contentType: "text/html", body: `<html><body><main>${"Official population source ".repeat(25)}</main></body></html>`, status: String(input.url).includes("blocked") ? 429 : 200 });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "Continue source research", created_by: "test" });
    const foreign = createSession({ initial_message: "Separate research", created_by: "test" });
    const state = createConversationWebTurnState(12);
    const read = (id: string, url: string, owner = session, webTurnState = state) => executeConversationTool({ session: owner, call: { id, name: "web_fetch", arguments: { url } }, webTurnState });
    const saved = await read("saved", "https://example.com/source");
    const blocked = await read("blocked", "https://example.com/blocked");
    const other = await read("foreign", "https://other.example.com/source", foreign, createConversationWebTurnState());
    const resumed = createConversationWebTurnState(12);
    restoreConversationWebTurnState(session, [saved.action_id, blocked.action_id, saved.action_id, other.action_id], resumed);
    assert.equal(resumed.fetch_calls, 2);
    assert.equal(resumed.blocked_hosts.has("example.com"), true);
    assert.equal(resumed.fetched_pages.size, 1);
    assert.equal((await read("saved-again", "https://example.com/source", session, resumed)).content.cache_hit, true);
    assert.equal((await read("blocked-again", "https://example.com/new", session, resumed)).content.code, "web_host_circuit_open");
    assert.equal(requests, 3);
    assert.equal(createConversationWebTurnState().fetched_pages.size, 0);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

test("repeated browser DNS and site access challenges preserve other public sources across a resume", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async input => {
    const url = String(input.url);
    const protectedPage = url.includes("protected");
    return response({ url, contentType: "text/html",
      body: protectedPage ? "<html><body><div id='app'>Loading, please wait.</div></body></html>"
        : `<article><p>${"Public source: the current published figure is 120. ".repeat(10)}</p></article>`,
      status: 200 });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "Read public research sources", created_by: "test" });
    const allowedToolNames = ["web_fetch", "browser_navigate", "browser_snapshot", "browser_close"];
    const state = createConversationWebTurnState();
    let browserCalls = 0;
    const read = (id: string, url: string, webTurnState = state) => executeConversationTool({
      session, call: { id, name: "web_fetch", arguments: { url } }, allowedToolNames, webTurnState,
      onDesktopCapability: async request => {
        assert.equal(request.capability_id, "browser_navigate");
        browserCalls++;
        completeConversationAction({ action: getConversationAction(session.session_id, request.action_id)!,
          result: { ok: false, code: "browser_fake_ip_resolution_failed", message: "Trusted public DNS did not resolve this host." },
          errorCode: "browser_fake_ip_resolution_failed" });
      },
    });
    for (const index of [1, 2]) assert.equal((await read(`protected-${index}`, `https://example.com/protected/${index}`)).is_error, true);
    assert.equal(browserCalls, 2);
    assert.equal(state.exhausted_tools.has("browser_navigate"), true);
    const resumed = createConversationWebTurnState();
    restoreConversationWebTurnState(session, listConversationActions(session.session_id).map(action => action.action_id), resumed);
    const sameHost = await read("same-host", "https://example.com/protected/3", resumed);
    assert.equal(sameHost.content.code, "web_host_circuit_open");
    assert.match(String(sameHost.content.message), /two distinct pages returned access challenges/u);
    const skipped = await read("protected-3", "https://other.example.com/protected/3", resumed);
    assert.match(JSON.stringify(skipped.content.browser_fallback), /dns_verification_failed.*different public source/u);
    assert.equal(browserCalls, 2);
    const publicPage = await read("public-source", "https://example.org/report", resumed);
    assert.equal(publicPage.is_error, false, JSON.stringify(publicPage.content));
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});

for (const source of ["denied", "empty"]) for (const policy of ["fetch-only", "browser-denied", "browser-allowed", "browser-one-call"]) {
test(`Web browser fallback obeys frozen tools and navigation accounting: ${source}/${policy}`, async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  setWebRequestForTests(async (input) => await response({ url: String(input.url), contentType: "text/html", body: source === "empty" ? "<html><body></body></html>" : "blocked", status: source === "empty" ? 200 : 403 }));
  try {
    host.discover();
    const session = createSession({ initial_message: "Read protected source", created_by: "test" });
    if (policy === "browser-denied") session.metadata.agent_binding_snapshot = { tool_policy: { denied_tools: ["browser_navigate"] } };
    const webTurnState = createConversationWebTurnState(10);
    if (policy === "browser-one-call") webTurnState.limits.browser = 1;
    const calls: string[] = [];
    const result = await executeConversationTool({ session, call: { id: "source", name: "web_fetch", arguments: { url: "https://example.com/protected" } }, webTurnState,
      allowedToolNames: policy === "fetch-only" ? ["web_fetch"] : ["web_fetch", "browser_navigate", "browser_snapshot", "browser_close"],
      onDesktopCapability: async (request) => {
        const action = getConversationAction(session.session_id, request.action_id)!;
        calls.push(String(request.capability_id));
        completeConversationAction({ action, result: request.capability_id === "browser_snapshot"
          ? { ok: true, browser_session_id: "scoped-browser", text: policy === "browser-one-call" ? "Login" : "Verified official source ".repeat(25) }
          : { ok: true, browser_session_id: "scoped-browser", url: request.arguments?.url } });
      } });
    assert.equal(result.is_error, policy !== "browser-allowed");
    if (policy === "fetch-only" || policy === "browser-denied") assert.deepEqual(calls, []);
    else {
      assert.equal(calls.filter((tool) => tool === "browser_navigate").length, 1);
      assert.equal(webTurnState.browser_navigation_calls, 1);
      assert.ok(calls.includes("browser_close"));
      if (policy === "browser-one-call") assert.equal(webTurnState.exhausted_tools.has("browser_navigate"), true);
    }
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});
}

for (const policy of ["fetch-only", "browser-allowed", "browser-still-masked"] as const) {
test(`HTTP 200 with hidden job salary changes retrieval strategy without weakening evidence: ${policy}`, async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  const url = "https://jobs.example/jobdetail/123";
  const hidden = "# 大模型算法工程师\n**-**元\n深圳\n示例科技有限公司\n岗位职责：" + "负责模型训练与推理优化。".repeat(50)
    + "\n## 公司介绍\n公司注册资本由1000万元增加到5000万。\n## 工商信息\n注册资本 5158万元人民币\n营业收入 2亿元\n## 相似职位\n其他岗位 30-50K/月";
  let requests = 0;
  setWebRequestForTests(async input => {
    requests++;
    return response({ url: String(input.url), contentType: "text/html", body: `<html><head><meta name="description" content="薪资20-40K/月"></head><body><main>${hidden.replaceAll("\n", "<br>")}</main></body></html>` });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "调研深圳公开招聘岗位薪资，至少2条正文可核验样本。" });
    const state = createConversationWebTurnState();
    const calls: string[] = [];
    const result = await executeConversationTool({ session, webTurnState: state,
      call: { id: "hidden-salary", name: "web_fetch", arguments: { url } },
      allowedToolNames: policy === "fetch-only" ? ["web_fetch"] : ["web_fetch", "browser_navigate", "browser_snapshot", "browser_close"],
      onDesktopCapability: async request => {
        calls.push(String(request.capability_id));
        completeConversationAction({ action: getConversationAction(session.session_id, request.action_id)!, result: {
          ok: true, browser_session_id: "salary-browser", url, title: "大模型算法工程师",
          ...(request.capability_id === "browser_snapshot" ? { text: policy === "browser-still-masked" ? hidden : hidden.replace("**-**元", "20-40K/月") } : {}),
        } });
      } });
    assert.equal(result.is_error, policy !== "browser-allowed");
    if (policy === "browser-allowed") {
      assert.equal(result.content.fetch_mode, "isolated_browser");
      assert.match(String(result.content.content), /20-40K\/月/u);
      assert.equal((result.content.direct_fetch_error as { code: string }).code, "web_fetch_required_evidence_missing");
    } else {
      assert.equal(result.content.code, "web_fetch_required_evidence_missing");
      assert.match(String(result.content.content), /算法工程师/u, "retain the partial page for diagnosis, never as qualified evidence");
      assert.match(String(result.content.recovery_hint), /different source|another source/iu);
      const again = await executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
        call: { id: "repeat-hidden", name: "web_fetch", arguments: { url, find: "薪资" } } });
      assert.equal(again.content.cached_failure, true);
      assert.equal(requests, 1, "changing find must not refetch a known masked page");
    }
    if (policy === "fetch-only") assert.deepEqual(calls, []);
    else assert.equal(calls.at(-1), "browser_close");
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});
}


test("salary verification rechecks cached pages originally fetched for job responsibilities", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  let requests = 0;
  setWebRequestForTests(async input => {
    requests++;
    return response({ url: String(input.url), contentType: "text/plain", body: "# 算法工程师\n深圳示例公司\n**-**元\n负责模型训练。" });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "读取这个岗位的职责。" });
    const state = createConversationWebTurnState();
    const read = (id: string) => executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id, name: "web_fetch", arguments: { url: "https://jobs.example/jobdetail/123" } } });
    assert.equal((await read("responsibilities")).is_error, false);
    session.current_goal = "核验深圳招聘岗位薪资。";
    const salary = await read("salary");
    assert.equal(salary.is_error, true);
    assert.equal(salary.content.code, "web_fetch_required_evidence_missing");
    assert.equal((await read("salary-again")).content.cached_failure, true);
    assert.equal(requests, 1, "the existing page is sufficient to identify the evidence gap");
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("two salary-masked details stop same-host waste while other sources and non-research reads remain usable", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(), registry = getCapabilityRegistry();
  host.resetForTests(); registry.clear();
  let requests = 0;
  setWebRequestForTests(async input => {
    requests++;
    return response({ url: String(input.url), contentType: "text/plain", body: "# 算法工程师\n深圳示例科技有限公司\n**-**元\n岗位职责：模型训练。" });
  });
  try {
    host.discover();
    const session = createSession({ initial_message: "调研深圳招聘岗位薪资，至少2条样本。" });
    const state = createConversationWebTurnState();
    const read = (url: string) => executeConversationTool({ session, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id: `read-${requests}`, name: "web_fetch", arguments: { url } } });
    const results = [];
    for (const id of [1, 2, 3]) results.push(await read(`https://masked.example/jobdetail/${id}`));
    assert.equal(results[2]!.content.code, "web_salary_source_exhausted");
    assert.equal(requests, 2);
    const { recordWebInfrastructureFailures } = await import("../src/conversation-provider.js");
    recordWebInfrastructureFailures(state, results);
    assert.equal(state.budget_exhausted, false, "semantic source gaps must not exhaust every Web tool");
    assert.equal((await read("https://employer.example/careers")).is_error, false);
    assert.equal(requests, 3);
    const restored = createConversationWebTurnState();
    session.metadata.subagent = true; session.metadata.agent_task_id = "salary-research";
    restoreConversationWebTurnState(session, [], restored);
    const skipped = await executeConversationTool({ session, webTurnState: restored, allowedToolNames: ["web_fetch"],
      call: { id: "resumed-gap", name: "web_fetch", arguments: { url: "https://masked.example/jobdetail/4" } } });
    assert.equal(skipped.content.code, "web_salary_source_exhausted");
    const ordinary = createSession({ initial_message: "读取这个岗位的职责，不需要薪资。" });
    const normal = await executeConversationTool({ session: ordinary, webTurnState: state, allowedToolNames: ["web_fetch"],
      call: { id: "ordinary", name: "web_fetch", arguments: { url: "https://masked.example/jobdetail/5" } } });
    assert.equal(normal.is_error, false);
  } finally { setWebRequestForTests(null); host.resetForTests(); registry.clear(); }
});

test("HTTP 200 loading shells with punctuation cannot become successful page evidence", async () => {
  resetTestRoot();
  for (const text of ["加载中，请稍候", "正在加载中，请稍候…", "Loading, please wait."]) {
    setWebRequestForTests(input => response({ url: String(input.url), contentType: "text/html", body: `<html><head><title>招聘网站</title></head><body><div id="app">${text}</div></body></html>` }));
    try {
      await assert.rejects(fetchWeb({ url: "https://jobs.example/search", max_chars: 2000, format: "text" }),
        (error: unknown) => (error as { code: string }).code === "web_fetch_challenge", text);
    } finally { setWebRequestForTests(null); }
  }
});

test("HTTP 202 and empty HTML cannot produce successful source receipts", async () => {
  resetTestRoot();
  for (const status of [200, 202]) {
    setWebRequestForTests(input => response({ url: String(input.url), contentType: "text/html", body: "<html><head><title>Guide</title></head><body></body></html>", status }));
    try {
      await assert.rejects(fetchWeb({ url: "https://guide.example/restaurants", max_chars: 2000, format: "text" }),
        (error: unknown) => (error as { code: string }).code === "web_fetch_empty_content");
    } finally { setWebRequestForTests(null); }
  }
});

test("HTTP 200 search verification forms with a normal title are failed receipts", async () => {
  resetTestRoot();
  setWebRequestForTests(() => response({ url: "https://www.sogou.com/captcha/?from=search", contentType: "text/html", body:
    '<html><head><title>搜狗搜索</title></head><body><a href="/">返回首页</a><p>IP：192.0.2.1 访问时间：2026.11.16</p>' +
    '<p>此验证码用于确认这些请求是您的正常行为而不是自动程序发出的，需要您协助验证。</p>' +
    '<form>验证码：<input name="captcha"><button>提交</button></form></body></html>' }));
  try {
    for (const format of ["text", "html"] as const) {
      await assert.rejects(fetchWeb({ url: "https://www.sogou.com/web?query=test", max_chars: 2000, format }),
        (error: unknown) => (error as { code: string }).code === "web_fetch_challenge");
    }
  } finally { setWebRequestForTests(null); }
});

test("an article discussing search verification remains readable", async () => {
  resetTestRoot();
  setWebRequestForTests(input => response({ url: String(input.url), contentType: "text/html", body:
    '<html><head><title>验证码使用说明</title></head><body><article><h1>搜索验证说明</h1>' +
    '<p>此验证码用于确认这些请求是您的正常行为而不是自动程序发出的，需要您协助验证。</p>' +
    '<p>本文介绍验证码的作用与隐私保护，没有要求读者提交验证码。</p></article></body></html>' }));
  try {
    assert.equal((await fetchWeb({ url: "https://help.example/captcha-guide", max_chars: 2000, format: "text" })).ok, true);
  } finally { setWebRequestForTests(null); }
});

test("HTTP 200 robot confirmation pages cannot become successful source receipts", async () => {
  resetTestRoot();
  setWebRequestForTests(input => response({ url: String(input.url), contentType: "text/html", body:
    '<html><head><title>Are you not a robot?</title></head><body><h1>Please confirm that you are not a robot</h1>' +
    '<p>It looks like requests sent from your device are automated.</p><button>I am not a robot</button></body></html>' }));
  try {
    await assert.rejects(fetchWeb({ url: "https://search.example/search?q=test", max_chars: 2000, format: "text" }),
      (error: unknown) => (error as { code: string }).code === "web_fetch_challenge");
  } finally { setWebRequestForTests(null); }
});
