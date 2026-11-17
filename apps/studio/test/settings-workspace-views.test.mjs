import assert from "node:assert/strict";
import test from "node:test";
import { renderMemoryWorkspaceView } from "../src/memory-workspace-view.js";
import { renderScheduleManagerView } from "../src/schedule-manager-view.js";

const escapeHtml = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

function memoryContext() {
  return {
    state: { security: { workspaceId: "test" }, providerConnections: [], mcpServers: [], memory: {
      query: "", statusFilter: "active", scopeFilter: "all", kindFilter: "all", records: [], candidates: [], backupPassphrase: "",
      collectionDraft: { name: "", kind: "team", members: "" },
      shareDraft: { collectionId: "", memoryId: "", targets: "", mode: "read_only", versionPolicy: "pinned" },
      externalDraft: { name: "", provider: "push", serverId: "", toolName: "", argumentsText: "{}", collectionId: "" },
      importText: "", importStrategy: "skip", importDryRun: true,
    } },
    escapeHtml, formatWorkspaceTimestamp: value => String(value || "unknown"),
    renderMemoryOnboarding: () => '<section data-test="onboarding"></section>',
    renderMemoryRecommendationListContent: () => '<section data-test="recommendations"></section>',
  };
}

function scheduleContext() {
  return {
    state: { providerConnections: [], sessions: [], resources: { schedules: {} }, schedules: {
      items: [], runs: {}, editorOpen: true, draft: { name: "", prompt: "", timezone: "UTC", taskMode: "new_task",
        providerConnectionId: "", model: "", recurrenceKind: "cron", cronExpression: "0 9 * * *", autonomyMode: "assisted" },
    } },
    escapeHtml, getConversationTargets: () => [], conversationTargetValue: (connection, model) => `${connection}:${model}`,
    asyncResourcePresentation: () => "ready", renderResourceStatus: () => "", renderResourceSkeleton: () => "loading",
    AUTONOMY_MODES: ["assisted"], autonomyModeCopy: mode => ({ label: mode }),
    scheduleAuthorizationCopy: () => "Explicit authorization", formatWorkspaceTimestamp: value => String(value || "unknown"),
  };
}

test("memory view preserves unavailable status, escaping and current state on rerender", () => {
  const context = memoryContext();
  context.state.memory.coreUnavailable = true;
  context.state.memory.panel = "settings";
  context.state.memory.partialError = '<script>alert("unsafe")</script>';
  const first = renderMemoryWorkspaceView(context);
  assert.match(first, /Saved memories/);
  assert.match(first, /<summary>Diagnostics and history<\/summary>/u);
  assert.match(first, /Unavailable/);
  assert.match(first, /&lt;script>/);
  assert.doesNotMatch(first, /<script>/);
  assert.match(first, /data-test="onboarding"/);
  context.state.memory.query = "updated search";
  const second = renderMemoryWorkspaceView(context);
  assert.match(second, /value="updated search"/);
  assert.doesNotMatch(first, /value="updated search"/);
});

test("schedule view keeps invalid drafts disabled and retains explicit model selection", () => {
  const context = scheduleContext();
  assert.match(renderScheduleManagerView(context), /data-action="save-schedule" disabled/);
  Object.assign(context.state.schedules.draft, { name: "Daily", prompt: "Inspect <files>", providerConnectionId: "frozen", model: "model" });
  context.getConversationTargets = () => [{ connection: { connection_id: "frozen", name: "Frozen" }, model: "model" }];
  const html = renderScheduleManagerView(context);
  assert.match(html, /value="frozen:model" selected/);
  assert.match(html, /Inspect &lt;files>/);
  assert.doesNotMatch(html, /data-action="save-schedule" disabled/);
});

test("schedule view retains run history and deletion confirmation actions", () => {
  const context = scheduleContext();
  context.state.schedules.editorOpen = false;
  context.state.schedules.historyId = "schedule-1";
  context.state.schedules.deleteConfirmId = "schedule-1";
  context.state.schedules.items = [{ schedule_id: "schedule-1", name: "Daily", enabled: true,
    prompt: "Inspect", timezone: "UTC", model: "model", recurrence: { kind: "cron", expression: "0 9 * * *" } }];
  context.state.schedules.runs["schedule-1"] = [{ status: "failed", started_at: "2026-10-19", error_message: "environment unavailable", session_id: "session-1" }];
  const html = renderScheduleManagerView(context);
  assert.match(html, /data-action="confirm-delete-schedule" data-schedule-id="schedule-1"/);
  assert.match(html, /environment unavailable/);
  assert.match(html, /data-action="open-schedule-task" data-session-id="session-1"/);
});
