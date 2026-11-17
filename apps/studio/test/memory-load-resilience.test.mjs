import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { refreshMemoryWorkspace, saveMemoryRecord, changeMemoryRecordStatus } from "../src/memory-workspace-actions.js";

const source = fs.readFileSync(new URL("../src/app.js", import.meta.url), "utf8");

test("Memory can load past 500 records and resets pagination when filters change", async () => {
  const state = { security: { workspaceId: "default" }, memory: { query: "", records: [] } };
  const request = async path => {
    if (!path.startsWith("/api/memories?")) return { items: [] };
    const params = new URL(path, "http://localhost").searchParams;
    const offset = Number(params.get("offset") || 0);
    return { items: [{ memory_id: `record-${offset + 1}` }], total: 501, offset,
      limit: 100, has_more: offset < 500, next_offset: offset < 500 ? offset + 100 : null };
  };
  const context = { state, request, render() {} };
  await refreshMemoryWorkspace(context);
  assert.equal(state.memory.total, 501);
  state.memory.pageOffset = 500;
  await refreshMemoryWorkspace(context);
  assert.equal(state.memory.records[0].memory_id, "record-501");
  assert.equal(state.memory.hasMore, false);
  state.memory.query = "new filter";
  await refreshMemoryWorkspace(context);
  assert.equal(state.memory.pageOffset, 0);
  assert.equal(state.memory.records[0].memory_id, "record-1");
});

test("records paint before a deferred diagnostic finishes and an optional failure cannot hide them", async () => {
  const state = { security: { workspaceId: "default" }, selectedSessionId: "chat", memory: { query: "TypeScript", records: [] } };
  let finish, renders = 0;
  await refreshMemoryWorkspace({ state, render() { renders += 1; }, request: async path => {
    if (path.startsWith("/api/memories?")) return { items: [{ memory_id: "saved", content: "TypeScript" }] };
    if (path === "/api/memory-settings") return { workspace_id: "default", enabled: true };
    if (path === "/api/memory-retrieval/status") return new Promise(resolve => { finish = resolve; });
    if (path.endsWith("/memory-reviews")) throw new Error("Optional review unavailable");
    return { items: [] };
  } });
  assert.equal(state.memory.records[0].memory_id, "saved");
  assert.equal(state.memoryLoading, false); assert.equal(state.memory.coreUnavailable, false);
  assert.ok(renders >= 2);
  finish({ ready: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.memory.retrievalStatus.ready, true);
  assert.match(state.memory.partialError, /panels/u);
});

test("a newer filter wins even if an older search completes later", async () => {
  const state = { security: { workspaceId: "default" }, memory: { query: "old", records: [] } };
  let finishOld;
  const request = async path => {
    if (path.includes("query=old")) return new Promise(resolve => { finishOld = resolve; });
    if (path.includes("query=new")) return { items: [{ content: "new" }] };
    return { items: [] };
  };
  const old = refreshMemoryWorkspace({ state, request, render() {} });
  state.memory.query = "new";
  await refreshMemoryWorkspace({ state, request, render() {} });
  finishOld({ items: [{ content: "old" }] }); await old;
  assert.equal(state.memory.records[0].content, "new");
});

test("MCP setup becomes visible before a slow diagnostic finishes, including data-only page loads", async () => {
  const state = { activeNav: "memory", security: { workspaceId: "default" }, memory: { query: "", records: [] } };
  let paints = 0;
  await refreshMemoryWorkspace({ state, render() { paints += 1; }, request: async path => {
    if (path === "/api/memory-operations") return new Promise(() => {});
    if (path === "/api/memory-tools") return { connection: { mcpServers: {} } };
    return { items: [] };
  } }, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(state.memory.mcpConnection);
  assert.ok(paints > 0);
});

test("an edit sends the version captured when editing began and retains the draft after conflict", async () => {
  const state = { security: { workspaceId: "default" }, memory: { editingId: "saved", editContent: "My correction", editVersion: 2 } };
  let sent;
  await saveMemoryRecord({ state, render() {}, refresh() { throw new Error("must not refresh failed draft"); }, request: async (_path, options) => {
    sent = JSON.parse(options.body); throw new Error("Memory changed. Refresh before editing.");
  } }, "saved");
  assert.equal(sent.expected_version, 2);
  assert.equal(state.memory.editContent, "My correction");
  assert.equal(state.memory.editingId, "saved");
  assert.equal(state.memory.saving, false);
  assert.match(state.error, /changed/u);
});

test("a successful edit drops the previous recommendation before optional refreshes finish", async () => {
  const state = { security: { workspaceId: "default" }, memory: { editingId: "saved", editContent: "New preference", editVersion: 2,
    recommendations: { recommendations: [{ memory_id: "saved", memory_version: 2, summary: "Old preference" }] }, searchResult: { hits: ["old"] } } };
  await saveMemoryRecord({ state, render() {}, request: async () => ({ memory_id: "saved", version: 3 }), refresh: async () => {
    assert.equal(state.memory.recommendations, null);
    assert.equal(state.memory.searchResult, null);
  } }, "saved");
  assert.equal(state.notice, "Memory updated.");
});

test("a late delete response cannot refresh or notify a different Workspace", async () => {
  const memory = { records: [{ memory_id: "saved", version: 7 }] };
  const state = { security: { workspaceId: "first" }, memory };
  let finish, sent;
  const pending = changeMemoryRecordStatus({ state, render() {}, refresh() { throw new Error("must not refresh the replacement Workspace"); },
    request: async (_path, options) => { sent = JSON.parse(options.body); return new Promise(resolve => { finish = resolve; }); },
  }, "saved", "delete");
  state.security.workspaceId = "second"; state.memory = { records: [] };
  finish({ status: "deleted" }); await pending;
  assert.equal(sent.expected_version, 7); assert.equal(state.notice, undefined);
  assert.equal(memory.saving, false);
});

test("a gateway route 404 is not treated as a Control Plane outage", () => {
  const requestFunction = source.match(/async function request\(path, options = \{\}\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(requestFunction, /const gatewayUnavailable = \/control plane is unavailable\/i/u);
  assert.doesNotMatch(requestFunction, /gateway route is not exposed/u);
});
