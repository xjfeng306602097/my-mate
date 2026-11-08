import assert from "node:assert/strict";
import test from "node:test";
import { renderMemoryControl } from "../src/memory-workspace-view.js";
import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";

const escapeHtml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
function studioState() {
  return createStudioState({
    security: { workspaceId: "work-one", identity: { permissions: ["memory.read", "memory.write"] } },
    memory: { settings: { workspace_id: "work-one", enabled: true, background_review: { enabled: false } }, recommendations: { recommendations: [{ summary: "Old suggestion" }] } },
  });
}
function actions(state, request) {
  return createAppRenderHarness({ state, functions: ["loadMemorySettings", "setMemoryEnabled"],
    exclude: ["request", "render"], globals: { request, render() {} },
  }).fns;
}

test("Memory control shows saved state and Workspace scope with an accessible switch", () => {
  const state = studioState();
  const on = renderMemoryControl({ state, escapeHtml });
  assert.match(on, /role="switch" aria-label="Use memory" aria-checked="true"/u);
  assert.match(on, /data-enabled="false"/u);
  assert.match(on, /Applies to this Workspace/u);
  state.memory.settings.enabled = false;
  const off = renderMemoryControl({ state, escapeHtml });
  assert.match(off, /aria-checked="false"/u);
  assert.match(off, /Saved memories are kept/u);
  assert.match(off, /data-nav="memory"/u);
});

test("Memory control prevents writes before settings load, while saving and without permission", () => {
  const state = studioState();
  for (const adjust of [
    () => { state.memory.settings.workspace_id = "another-workspace"; },
    () => { state.memory.settings.workspace_id = "work-one"; state.memory.saving = true; },
    () => { state.memory.saving = false; state.security.identity.permissions = ["memory.read"]; },
  ]) {
    adjust();
    assert.match(renderMemoryControl({ state, escapeHtml }), /role="switch"[^>]* disabled/u);
  }
  state.memory.settingsError = "<load failed>";
  const error = renderMemoryControl({ state, escapeHtml });
  assert.match(error, /&lt;load failed>/u);
  assert.match(error, /data-action="refresh-memory-settings"/u);
});

test("Memory actions do not submit writes for a member without write permission", async () => {
  const state = studioState();
  state.security.identity.permissions = ["memory.read"];
  const fns = actions(state, () => { throw new Error("Read-only users must not submit a Memory write"); });
  await fns.setMemoryEnabled(false);
  assert.equal(state.memory.settingsError || "", "");
  assert.equal(state.memory.settings.enabled, true);
});

test("turning Memory off saves only the flag and keeps granular choices", async () => {
  const state = studioState();
  const calls = [];
  const fns = actions(state, async (url, options) => {
    calls.push({ url, options });
    return { ...state.memory.settings, enabled: JSON.parse(options.body).enabled };
  });
  await fns.setMemoryEnabled(false);
  assert.deepEqual(JSON.parse(calls[0].options.body), { enabled: false });
  assert.equal(calls[0].url, "/api/memory-settings");
  assert.equal(calls[0].options.method, "PUT");
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.settings.background_review.enabled, false);
  assert.equal(state.memory.recommendations, null);
  assert.equal(state.memory.saving, false);
  await fns.setMemoryEnabled(true);
  assert.equal(state.memory.settings.enabled, true);
  assert.equal(state.memory.settings.background_review.enabled, false);
});

test("failed Memory changes retain the saved flag and show an error", async () => {
  const state = studioState();
  const fns = actions(state, async () => { throw new Error("Permission denied"); });
  await fns.setMemoryEnabled(false);
  assert.equal(state.memory.settings.enabled, true);
  assert.equal(state.memory.settingsError, "Permission denied");
  assert.equal(state.memory.saving, false);
  assert.ok(state.memory.recommendations);
});

test("late Memory GET and PUT responses do not replace another Workspace's settings", async () => {
  for (const action of ["loadMemorySettings", "setMemoryEnabled"]) {
    const state = studioState();
    let finish;
    const fns = actions(state, () => new Promise((resolve) => { finish = resolve; }));
    const pending = fns[action](false);
    state.security.workspaceId = "work-two";
    const newMemory = { settings: { workspace_id: "work-two", enabled: true }, saving: false, settingsLoading: false };
    state.memory = newMemory;
    finish({ workspace_id: "work-one", enabled: false });
    await pending;
    assert.equal(state.memory, newMemory);
    assert.equal(state.memory.settings.workspace_id, "work-two");
    assert.equal(state.memory.settings.enabled, true);
    assert.equal(state.memory.saving, false);
  }
});

test("Memory settings can retry a failed load", async () => {
  const state = studioState();
  state.memory.settings = null;
  let failed = true;
  const fns = actions(state, async () => {
    if (failed) throw new Error("Service unavailable");
    return { workspace_id: "work-one", enabled: false };
  });
  await fns.loadMemorySettings();
  assert.equal(state.memory.settings, null);
  assert.equal(state.memory.settingsError, "Service unavailable");
  assert.equal(state.memory.settingsLoading, false);
  failed = false;
  await fns.loadMemorySettings();
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.settingsError, "");
});

test("an older settings refresh cannot overwrite a completed Memory switch", async () => {
  const state = studioState();
  let finishRefresh;
  const fns = actions(state, async (_url, options) => {
    if (options?.method === "PUT") return { ...state.memory.settings, enabled: false };
    return new Promise((resolve) => { finishRefresh = resolve; });
  });
  const refresh = fns.loadMemorySettings(false);
  await fns.setMemoryEnabled(false);
  finishRefresh({ workspace_id: "work-one", enabled: true });
  await refresh;
  assert.equal(state.memory.settings.enabled, false);
});

test("Memory off hides stale chat suggestions and links to Settings", () => {
  const state = studioState();
  state.memory.settings.enabled = false;
  const { fns } = createAppRenderHarness({ state, functions: ["renderTaskMemoryRecommendationContent"] });
  const html = fns.renderTaskMemoryRecommendationContent();
  assert.match(html, /<details\b(?![^>]*\bopen\b)/u);
  assert.match(html, /Memory · Off/u);
  assert.match(html, /data-nav="settings"/u);
  assert.doesNotMatch(html, /Old suggestion|use_next_turn/u);
});

test("product Settings and Memory Center both include the same Memory control", () => {
  const source = readAppSource();
  const settingsPanel = source.match(/function renderProductSettingsPanel\([^]*?\n\}/u)?.[0] || "";
  assert.match(settingsPanel, /renderMemoryControl\(\{ state, escapeHtml \}\)/u);
  // Memory Center uses the shared renderer, so both surfaces display the saved flag.
  const state = studioState();
  assert.match(renderMemoryControl({ state, escapeHtml }), /Memory settings/u);
});
