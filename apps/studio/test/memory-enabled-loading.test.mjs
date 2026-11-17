import assert from "node:assert/strict";
import test from "node:test";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import * as actions from "../src/memory-settings-actions.js";

test("editing Memory preferences keeps saved state separate and survives refresh and master changes", async () => {
  const state = createStudioState({ setup: { open: false }, security: { workspaceId: "work-one" }, memory: {
    settings: { workspace_id: "work-one", enabled: true, background_review: { enabled: true } },
  } });
  const { fns } = createAppRenderHarness({ state, functions: ["handleChange"], exclude: ["render"], globals: { render() {}, document: { querySelector: () => null } } });
  fns.handleChange({ dataset: { field: "memory.settings.backgroundEnabled" }, checked: false });
  assert.equal(state.memory.settings.background_review.enabled, true, "Editing must not change saved state");
  assert.equal(state.memory.settingsDraft.background_review.enabled, false);
  let persisted = structuredClone(state.memory.settings);
  const context = { state, render() {}, request: async (_url, options) => {
    if (options?.method === "PUT") persisted = { ...persisted, ...JSON.parse(options.body) };
    return structuredClone(persisted);
  } };
  await actions.updateMemoryEnabled(context, false);
  await actions.refreshMemorySettings(context);
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.settingsDraft.background_review.enabled, false);
  assert.equal(persisted.background_review.enabled, true, "The master switch must not save a draft");
  await actions.saveMemoryPreferences({ ...context, loadMemoryStatus: async () => {} });
  assert.equal(persisted.enabled, false, "Saving a draft must not change the saved master flag");
  assert.equal(persisted.background_review.enabled, false);
  assert.equal(state.memory.settingsDraft, null);
});

test("an uncertain Memory save reconciles the actual saved state without losing the draft", async () => {
  const draft = { enabled: true, background_review: { enabled: false } };
  const state = createStudioState({ security: { workspaceId: "work-one" }, memory: {
    settings: { workspace_id: "work-one", enabled: true }, settingsDraft: draft,
    recommendations: { recommendations: [{ summary: "Old suggestion" }] },
  } });
  await actions.updateMemoryEnabled({ state, render() {}, request: async (_url, options) => {
    if (options?.method === "PUT") throw new Error("Response lost after saving");
    return { workspace_id: "work-one", enabled: false };
  } }, false);
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.recommendations, null);
  assert.equal(state.memory.settingsDraft, draft);
  assert.match(state.memory.settingsError, /Response lost/u);
  assert.equal(state.memory.saving, false);
});

test("returning to a window refreshes Memory once, clears disabled suggestions, and preserves a draft", async () => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const window = new EventTarget();
  const state = createStudioState({ security: { workspaceId: "work-one", identity: { permissions: ["memory.read"] } }, memory: {
    settings: { workspace_id: "work-one", enabled: true }, settingsDraft: { background_review: { enabled: false } },
    recommendations: { recommendations: [{ summary: "Old suggestion" }] },
  } });
  let finish, requests = 0;
  const dispose = actions.installMemorySettingsSync({ state, document, window, render() {}, request: () => {
    requests += 1;
    return new Promise(resolve => { finish = resolve; });
  } });
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(requests, 1);
  finish({ workspace_id: "work-one", enabled: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.recommendations, null);
  assert.equal(state.memory.settingsDraft.background_review.enabled, false);
  document.visibilityState = "hidden";
  window.dispatchEvent(new Event("focus"));
  assert.equal(requests, 1);
  dispose();
  document.visibilityState = "visible";
  window.dispatchEvent(new Event("focus"));
  assert.equal(requests, 1);
});

function pendingCenterLoad() {
  const state = createStudioState({
    security: { workspaceId: "work-one" }, selectedSessionId: "chat-one",
    memory: { settings: { workspace_id: "work-one", enabled: true }, records: [], candidates: [], query: "", scopeFilter: "all", kindFilter: "all" },
  });
  let finishSettings;
  const request = async (url, options) => {
    if (options?.method === "PUT") return { workspace_id: "work-one", enabled: false };
    if (url === "/api/memory-settings") return new Promise((resolve) => { finishSettings = resolve; });
    if (url.endsWith("/memory-recommendations")) return { recommendations: [{ summary: "Old recommendation" }] };
    return { items: [] };
  };
  const { fns } = createAppRenderHarness({ state, functions: ["loadMemoryStatus", "setMemoryEnabled"],
    exclude: ["request", "render"], globals: { request, render() {} },
  });
  const pending = fns.loadMemoryStatus(false);
  return { state, fns, pending, finish: () => finishSettings({ workspace_id: "work-one", enabled: true }) };
}

test("an older Memory Center refresh cannot undo switch-off or restore stale recommendations", async () => {
  const { state, fns, pending, finish } = pendingCenterLoad();
  await fns.setMemoryEnabled(false);
  finish();
  await pending;
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.recommendations, null);
  assert.equal(state.memoryLoading, false);
});

test("an older Memory Center refresh cannot mutate a replacement Workspace or its loading state", async () => {
  const { state, pending, finish } = pendingCenterLoad();
  state.security.workspaceId = "work-two";
  const replacement = { settings: { workspace_id: "work-two", enabled: false }, records: [{ content: "New Workspace" }] };
  state.memory = replacement;
  state.memoryLoading = true;
  finish();
  await pending;
  assert.equal(state.memory, replacement);
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memoryLoading, true);
  assert.equal(state.memory.records[0].content, "New Workspace");
});

test("saving stale granular settings cannot re-enable Memory turned off in another window", async () => {
  const state = createStudioState({ security: { workspaceId: "work-one" }, memory: { settings: { workspace_id: "work-one", enabled: true, background_review: { enabled: false } } } });
  let saved = { workspace_id: "work-one", enabled: false, background_review: { enabled: true } };
  const { fns } = createAppRenderHarness({ state, functions: ["saveMemorySettings"], exclude: ["request", "render", "loadMemoryStatus"], globals: {
    request: async (_url, options) => (saved = { ...saved, ...JSON.parse(options.body) }), render() {}, loadMemoryStatus: async () => {},
  } });
  await fns.saveMemorySettings();
  assert.equal(saved.enabled, false);
  assert.equal(saved.background_review.enabled, false);
  assert.equal(state.memory.settings.enabled, false);
});

test("a granular settings save cannot replace another Workspace's Memory state", async () => {
  const state = createStudioState({ security: { workspaceId: "work-one" }, memory: { settings: { workspace_id: "work-one", enabled: true } } });
  let finish;
  const { fns } = createAppRenderHarness({ state, functions: ["saveMemorySettings"], exclude: ["request", "render", "loadMemoryStatus"], globals: {
    request: () => new Promise((resolve) => { finish = resolve; }), render() {}, loadMemoryStatus: async () => {},
  } });
  const pending = fns.saveMemorySettings();
  state.security.workspaceId = "work-two";
  const replacement = { settings: { workspace_id: "work-two", enabled: false }, saving: true };
  state.memory = replacement;
  finish({ workspace_id: "work-one", enabled: true });
  await pending;
  assert.equal(state.memory, replacement);
  assert.equal(state.memory.settings.enabled, false);
  assert.equal(state.memory.saving, true);
});
