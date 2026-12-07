import assert from "node:assert/strict";
import test from "node:test";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { resetAgentDagWebHostCircuitForTests, webHostScopeKeyForSession } from "../src/agent-dag-web-host-circuit.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { createSession } from "../src/session-store.js";
import { setWebRequestForTests } from "../src/web-capabilities.js";
import { WebNetworkError } from "../src/web-network.js";
import { resetTestRoot } from "./helpers.js";

type Mode = number | WebNetworkError;

async function withWeb(mode: (url: string) => Mode, body: (ctx: { requests: string[]; read: (id: string, url: string, session: ReturnType<typeof createSession>) => Promise<Awaited<ReturnType<typeof executeConversationTool>>> }) => Promise<void>) {
  resetTestRoot();
  resetAgentDagWebHostCircuitForTests();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  const requests: string[] = [];
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    requests.push(url);
    const outcome = mode(url);
    if (outcome instanceof WebNetworkError) throw outcome;
    return { url, status: outcome, headers: { "content-type": "text/html" },
      body: new TextEncoder().encode(`<html><body><main>${"Official source ".repeat(40)}</main></body></html>`) };
  });
  try {
    host.discover();
    const states = new Map<string, ReturnType<typeof createConversationWebTurnState>>();
    const read = (id: string, url: string, session: ReturnType<typeof createSession>) => {
      if (!states.has(session.session_id)) states.set(session.session_id, createConversationWebTurnState(20, webHostScopeKeyForSession(session)));
      return executeConversationTool({ session, call: { id, name: "web_fetch", arguments: { url } }, webTurnState: states.get(session.session_id), allowedToolNames: ["web_fetch"] });
    };
    await body({ requests, read });
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
}

function childSession(dagId?: string) {
  const session = createSession({ initial_message: "Research", created_by: "test" });
  if (dagId) session.metadata = { ...(session.metadata || {}), agent_dag_id: dagId };
  return session;
}

for (const [label, status, dns] of [["rate limited", 429, ""], ["dns failed", 0, "web_dns_failed"], ["dns timeout", 0, "web_dns_timeout"]] as const) {
  test(`Web host circuit opens immediately on ${label}`, async () => {
    await withWeb(() => (dns ? new WebNetworkError(dns, "dns") : status), async ({ requests, read }) => {
      const session = childSession();
      assert.equal((await read("a", "https://bad.example.com/a", session)).is_error, true);
      const second = await read("b", "https://bad.example.com/b", session);
      assert.equal(second.content.code, "web_host_circuit_open");
      assert.equal(requests.length, 1);
    });
  });
}

for (const code of ["web_fetch_challenge", "web_fetch_access_denied"]) test(`${code} is cached at the URL without disabling other public paths`, async () => {
  await withWeb(url => url.endsWith("/a") ? new WebNetworkError(code, "unavailable page") : 200, async ({ requests, read }) => {
    const session = childSession();
    await read("a", "https://chal.example.com/a", session);
    assert.equal((await read("repeat", "https://chal.example.com/a", session)).content.cached_failure, true);
    assert.equal((await read("b", "https://chal.example.com/b", session)).is_error, false);
    assert.equal(requests.length, 2);
  });
});

test("Web host circuit opens after two server errors only", async () => {
  await withWeb(() => 500, async ({ requests, read }) => {
    const session = childSession();
    assert.equal((await read("a", "https://flaky.example.com/a", session)).content.code, "web_fetch_server_error");
    assert.equal((await read("b", "https://flaky.example.com/b", session)).content.code, "web_fetch_server_error");
    assert.equal((await read("c", "https://flaky.example.com/c", session)).content.code, "web_host_circuit_open");
    assert.equal(requests.length, 2);
  });
});

test("Web 404 stays URL-level, guides the model, and the same URL is not re-requested", async () => {
  await withWeb((url) => (url.endsWith("/missing") ? 404 : 200), async ({ requests, read }) => {
    const session = childSession();
    const first = await read("a", "https://site.example.com/missing", session);
    assert.equal(first.content.code, "web_fetch_http_error");
    assert.match(String(first.content.message), /do not guess URL paths/iu);
    const ok = await read("b", "https://site.example.com/other", session);
    assert.equal(ok.is_error, false);
    const again = await read("c", "https://site.example.com/missing", session);
    assert.equal(again.is_error, true);
    assert.equal(again.content.cached_failure, true);
    assert.equal(requests.filter((url) => url.endsWith("/missing")).length, 1);
  });
});

test("a third guessed URL on one site pauses that site for the Turn, but not for a sibling node", async () => {
  await withWeb((url) => (url.includes("/guess-") ? 404 : 200), async ({ requests, read }) => {
    const session = childSession();
    for (const id of ["1", "2"]) {
      assert.equal((await read(`g${id}`, `https://jobs.example.com/guess-${id}`, session)).content.code, "web_fetch_http_error");
    }
    // Two wrong links leave the site readable.
    assert.equal((await read("real", "https://jobs.example.com/listing", session)).is_error, false);
    assert.equal((await read("g3", "https://jobs.example.com/guess-3", session)).content.code, "web_fetch_http_error");
    const paused = await read("g4", "https://jobs.example.com/guess-4", session);
    assert.equal(paused.content.code, "web_host_circuit_open");
    assert.match(String(paused.content.message), /did not exist/u);
    assert.equal(requests.filter((url) => url.includes("/guess-")).length, 3, "The fourth guess is not sent.");
    // Other sites, and another node of the same DAG, are unaffected.
    assert.equal((await read("other", "https://other.example.com/page", session)).is_error, false);
    assert.equal((await read("sibling", "https://jobs.example.com/listing-2", childSession())).is_error, false);
  });
});

test("Web host circuit is shared live within one Agent DAG only", async () => {
  await withWeb((url) => (url.includes("bad.example.com") ? new WebNetworkError("web_dns_failed", "dns") : 200), async ({ requests, read }) => {
    const nodeA = childSession("dag-1");
    const nodeB = childSession("dag-1");
    const otherDag = childSession("dag-2");
    const plain = childSession();
    // nodeB's state exists (and has already run) before nodeA hits the failure.
    assert.equal((await read("pre", "https://good.example.com/x", nodeB)).is_error, false);
    await read("a", "https://bad.example.com/a", nodeA);
    const shared = await read("b", "https://bad.example.com/b", nodeB);
    assert.equal(shared.content.code, "web_host_circuit_open");
    assert.match(String(shared.content.message), /another node/u);
    assert.match(String(shared.content.message), /web_dns_failed/u);
    assert.equal(requests.filter((url) => url.includes("bad.example.com")).length, 1);
    assert.equal((await read("c", "https://bad.example.com/c", otherDag)).content.code, "web_dns_failed");
    assert.equal((await read("d", "https://bad.example.com/d", plain)).content.code, "web_dns_failed");
    assert.equal(requests.filter((url) => url.includes("bad.example.com")).length, 3);
  });
});

test("an origin transport failure preserves separately published URLs on the same host", async () => {
  await withWeb(url => url.startsWith("http:") ? new WebNetworkError("web_request_failed", "connection reset") : 200, async ({ requests, read }) => {
    const first = childSession("published-links");
    const sibling = childSession("published-links");
    assert.equal((await read("directory", "http://publisher.example.com/index", first)).content.code, "web_request_failed");
    assert.equal((await read("sibling", "http://publisher.example.com/another", sibling)).content.code, "web_host_circuit_open");
    assert.equal((await read("bulletin", "https://publisher.example.com/bulletin", sibling)).is_error, false);
    assert.equal(requests.length, 2);
  });
});
