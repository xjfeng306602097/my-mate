import assert from "node:assert/strict";
import test from "node:test";
import { renderMemoryWorkspaceView } from "../src/memory-workspace-view.js";

test("Memory off keeps browsing available and opens management only in its panel", () => {
  const state = {
    security: { workspaceId: "work-one", identity: { permissions: ["memory.read", "memory.write"] } },
    providerConnections: [], mcpServers: [],
    memory: {
      settings: { workspace_id: "work-one", enabled: false, background_review: {}, automatic_recall: {}, intelligence: {}, scope_policy: {}, retention: {}, embedding: {}, knowledge_graph: {} },
      records: [{ memory_id: "saved", content: "Keep this existing preference.", kind: "preference", scope_kind: "workspace", scope_id: "work-one", status: "active", version: 1, source: { session_id: "source-chat" } }],
      query: "", importText: "", backupPassphrase: "",
      collectionDraft: { name: "" }, shareDraft: { targets: "" }, externalDraft: { name: "" },
    },
  };
  const context = { state, escapeHtml: String, formatWorkspaceTimestamp: String,
    renderMemoryOnboarding() { throw new Error("Memory off must not show setup prompts."); },
    renderMemoryRecommendationListContent: () => "",
  };
  let html = renderMemoryWorkspaceView(context);
  assert.match(html, /Saved memories/u);
  assert.match(html, /role="switch" aria-label="Use memory" aria-checked="false"/u);
  assert.match(html, /Keep this existing preference/u);
  assert.match(html, /data-action="open-memory-record"/u);
  assert.doesNotMatch(html, /data-action="delete-memory"|data-action="open-memory-source"|Diagnostics and history/u);
  state.memory.panel = "record"; state.memory.selectedRecord = state.memory.records[0];
  html = renderMemoryWorkspaceView(context);
  assert.match(html, /role="dialog" aria-modal="true"/u);
  assert.match(html, /data-action="delete-memory"/u);
  assert.match(html, /data-action="open-memory-source" data-session-id="source-chat"/u);
  state.memory.panel = "settings";
  html = renderMemoryWorkspaceView(context);
  assert.match(html, /data-action="export-memory"/u);
  assert.doesNotMatch(html, /Memory is not influencing replies yet/u);
  assert.match(html, /<details class="memory-advanced-section memory-diagnostics"[^>]*>\s*<summary>Diagnostics and history<\/summary>/u);
  assert.doesNotMatch(html, /Current Task recommendations/u);
  assert.match(html, /Preferences are paused while Memory is off/u);
});
