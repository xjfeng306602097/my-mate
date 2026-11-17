import assert from "node:assert/strict";
import test from "node:test";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import {
  annotateWebResult,
  listWebSources,
  registerWebSources,
  resolveWebCitations,
} from "../src/web-source-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

function action(sessionId: string, toolName: string, result: Record<string, unknown>, args: Record<string, unknown> = {}) {
  const running = createConversationAction({
    workspaceId: "default",
    sessionId,
    toolCallId: `${toolName}-${Math.random()}`,
    toolName,
    arguments: args,
    riskLevel: "T0",
  });
  return completeConversationAction({ action: running, result });
}

test("registers labeled search results, annotates them, and deduplicates canonical content", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "research", created_by: "test" });
  const result = { provider: "fixture", search_status: "results", query: "facts", results: [
    { position: 1, title: "Report", url: "https://Example.test/report/?utm_source=fixture", description: "A useful snippet." },
    { position: 2, title: "Other", url: "https://other.test/page", description: "Another snippet." },
  ] };
  const first = registerWebSources({ session, action: action(session.session_id, "web_search", result) });
  assert.equal(first.sources.map((source) => source.label).join(","), "S1,S2");
  const annotated = annotateWebResult(result, first.sources);
  assert.equal((annotated.results as Array<Record<string, unknown>>)[0]?.source_label, "S1");
  assert.equal((annotated.results as Array<Record<string, unknown>>)[1]?.source_id, first.sources[1]?.source_id);

  const second = registerWebSources({ session, action: action(session.session_id, "web_search", {
    ...result,
    results: [{ position: 1, title: "Report", url: "https://example.test/report#section?utm_campaign=x", description: "A useful snippet." }],
  }) });
  assert.equal(second.reused, true);
  assert.equal(second.sources[0]?.source_id, first.sources[0]?.source_id);
  assert.equal(listWebSources(session.session_id).length, 2);
  const events = listConversationEvents({ workspaceId: "default", sessionId: session.session_id });
  assert.deepEqual(events.filter((event) => event.type === "web.source_registered").map((event) => event.payload.label), ["S1", "S2"]);
});

test("registers fetch and browser sources with usability labels and resolves citations", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "research", created_by: "test" });
  const fetched = registerWebSources({ session, action: action(session.session_id, "web_fetch", {
    ok: true, url: "https://example.test/article", title: "Article", content: "Readable evidence that is long enough to be usable. ".repeat(4), content_type: "text/html",
  }, { url: "https://example.test/article" }) });
  const blocked = registerWebSources({ session, action: action(session.session_id, "browser_snapshot", {
    ok: true, url: "https://example.test/login", title: "Checking your browser", content: "captcha challenge",
  }, { url: "https://example.test/login" }) });
  assert.equal(fetched.sources[0]?.kind, "page");
  assert.equal(fetched.sources[0]?.usability, "usable");
  assert.equal(blocked.sources[0]?.kind, "browser_snapshot");
  assert.equal(blocked.sources[0]?.usability, "login_or_challenge");

  const resolved = resolveWebCitations(session, { text: `Supported [${fetched.sources[0]!.label}] and ［S99］ https://unregistered.test/x` });
  assert.equal((resolved.citations as Array<Record<string, unknown>>).length, 1);
  assert.deepEqual(resolved.citation_check, {
    cited: 1,
    unknown_labels: ["S99"],
    unregistered_urls: ["https://unregistered.test/x"],
    usable_sources_available: 1,
  });
});

test("resolves structured source references and JSON-escaped registered URLs", () => {
  resetTestRoot();
  const session = createSession({ initial_message: "research", created_by: "test" });
  const fetched = registerWebSources({ session, action: action(session.session_id, "web_fetch", {
    ok: true, url: "https://example.test/structured", title: "Structured article", content: "Readable structured evidence that is long enough to be usable. ".repeat(4), content_type: "text/html",
  }, { url: "https://example.test/structured" }) });
  const source = fetched.sources[0]!;
  const resolved = resolveWebCitations(session, {
    text: `{"source_ref":"${source.label}","url":"${source.url}\\",}`,
  });
  const checks = resolved.citation_check as Record<string, unknown>;
  assert.equal(checks.cited, 2);
  assert.deepEqual(checks.unknown_labels, []);
  assert.deepEqual(checks.unregistered_urls, []);
  assert.deepEqual((resolved.citations as Array<Record<string, unknown>>).map((citation) => citation.kind), ["structured_ref", "url"]);
});

test("child sessions use the root source registry", () => {
  resetTestRoot();
  const parent = createSession({ initial_message: "parent", created_by: "test" });
  const child = createSession({ initial_message: "child", created_by: "test" });
  child.metadata = { ...child.metadata, parent_session_id: parent.session_id };
  // Persist the parent relation through the normal session store API by using the child object returned above.
  saveSession(child);
  const registered = registerWebSources({ session: child, action: action(child.session_id, "web_fetch", {
    ok: true, url: "https://example.test/root", title: "Root", content: "Root evidence content that is sufficiently long. ".repeat(4),
  }, { url: "https://example.test/root" }) });
  assert.equal(listWebSources(parent.session_id)[0]?.label, registered.sources[0]?.label);
});

test("Web source routes share child evidence with its root and reject unrelated session reads", async () => {
  resetTestRoot();
  const parent = createSession({ initial_message: "parent", created_by: "test" });
  const child = createSession({ initial_message: "child", created_by: "test" });
  const unrelated = createSession({ initial_message: "unrelated", created_by: "test" });
  child.metadata = { ...child.metadata, parent_session_id: parent.session_id };
  saveSession(child);
  const registered = registerWebSources({ session: child, action: action(child.session_id, "web_fetch", {
    ok: true, url: "https://example.test/root", title: "Root", content: "Root evidence content that is sufficiently long. ".repeat(4),
  }, { url: "https://example.test/root" }) });
  const sourceId = registered.sources[0]!.source_id;
  const server = await startTestServer();
  try {
    for (const session of [parent, child]) {
      const listed = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/web-sources?usability=usable`);
      assert.equal(listed.status, 200);
      assert.equal(listed.body.root_session_id, parent.session_id);
      assert.deepEqual(listed.body.sources.map((source: { source_id: string }) => source.source_id), [sourceId]);
      const read = await getJson(`${server.baseUrl}/api/web-sources/${sourceId}?session_id=${session.session_id}`);
      assert.equal(read.status, 200);
      assert.equal(read.body.source.source_id, sourceId);
    }
    const filtered = await getJson(`${server.baseUrl}/api/sessions/${child.session_id}/web-sources?usability=empty`);
    assert.equal(filtered.body.count, 0);
    assert.equal((await getJson(`${server.baseUrl}/api/web-sources/${sourceId}`)).status, 400);
    assert.equal((await getJson(`${server.baseUrl}/api/web-sources/${sourceId}?session_id=${unrelated.session_id}`)).status, 404);
    assert.equal((await getJson(`${server.baseUrl}/api/sessions/missing/web-sources`)).status, 404);
  } finally {
    await server.close();
  }
});
