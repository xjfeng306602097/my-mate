import assert from "node:assert/strict";
import test from "node:test";
import { setMemoryManagementPanel, saveMemoryRecord } from "../src/memory-workspace-actions.js";
import { renderMemoryRecordPanel } from "../src/memory-management-panel.js";

const record = { memory_id: "one", version: 2, content: "Original preference", scope_kind: "user", scope_id: "me", kind: "preference", status: "active", source: {} };
const fixture = () => ({ security: { workspaceId: "default" }, memory: { records: [{ ...record }], panel: "record", selectedRecord: { ...record }, editingId: "one", editContent: "Unsaved correction", editVersion: 2 } });

test("closing or switching a dirty Memory panel preserves a draft when discard is declined", async () => {
  const state = fixture();
  for (const panel of ["", "settings"]) {
    assert.equal(await setMemoryManagementPanel({ state, render() { assert.fail("must not close"); }, confirm: async () => false }, panel), false);
    assert.equal(state.memory.panel, "record");
    assert.equal(state.memory.editContent, "Unsaved correction");
  }
  assert.equal(await setMemoryManagementPanel({ state, render() {}, confirm: async () => true }, "settings"), true);
  assert.equal(state.memory.panel, "settings"); assert.equal(state.memory.editingId, "");
});

test("a late discard confirmation cannot select a record in a replacement Workspace", async () => {
  for (const replaceObject of [true, false]) {
    const state = fixture(); let finish;
    const pending = setMemoryManagementPanel({ state, render() { assert.fail("stale render"); }, confirm: () => new Promise(resolve => { finish = resolve; }) }, "settings");
    const memory = state.memory;
    if (replaceObject) state.memory = { records: [], panel: "" };
    else state.security.workspaceId = "another-workspace";
    finish(true); assert.equal(await pending, false);
    assert.equal(memory.panel, "record"); assert.equal(memory.editContent, "Unsaved correction");
  }
});

test("a saved record remains manageable if its correction no longer matches the current search", async () => {
  const state = fixture();
  await saveMemoryRecord({ state, render() {}, request: async () => ({ ...record, version: 3, content: "New wording" }), refresh: async () => { state.memory.records = []; } }, "one");
  assert.equal(state.memory.selectedRecord.version, 3);
  assert.equal(state.memory.panel, "record");
  const html = renderMemoryRecordPanel({ state, escapeHtml: String, formatWorkspaceTimestamp: String });
  assert.match(html, /New wording/); assert.match(html, /data-action="edit-memory"/);
});

test("record content is escaped and read-only members cannot mutate in the panel", () => {
  const state = fixture(); state.security.identity = { permissions: ["memory.read"] };
  state.memory.editingId = ""; state.memory.selectedRecord.content = '<img src=x onerror="run()">'; state.memory.records = [];
  const escapeHtml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  const html = renderMemoryRecordPanel({ state, escapeHtml, formatWorkspaceTimestamp: String });
  assert.doesNotMatch(html, /<img/); assert.match(html, /&lt;img/);
  assert.match(html, /data-action="edit-memory"[^>]* disabled/); assert.match(html, /data-action="delete-memory"[^>]* disabled/);
});
