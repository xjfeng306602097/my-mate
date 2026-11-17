import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

function renderInbox(items = {}) {
  const state = createStudioState({
    inbox: {
      approvals: items.approvals || [],
      humanInputs: items.humanInputs || [],
      alerts: [],
      memoryCandidates: [],
      notifications: [],
      workspaceChanges: [],
    },
    missions: [],
    resources: { inbox: {} },
  });
  const harness = createAppRenderHarness({
    functions: ["renderInboxWorkspace"],
    exclude: [
      "getVisibleInboxNotifications",
      "getInboxOpenCount",
      "asyncResourcePresentation",
      "renderResourceStatus",
      "renderWorkspaceReviewSurface",
      "renderResourceSkeleton",
      "findMissionForRun",
      "getMissionInventoryLabels",
      "escapeHtml",
      "formatWorkspaceTimestamp",
    ],
    globals: {
      getVisibleInboxNotifications: () => [],
      getInboxOpenCount: () => (items.approvals || []).length + (items.humanInputs || []).length,
      asyncResourcePresentation: () => "ready",
      renderResourceStatus: () => "",
      renderWorkspaceReviewSurface: () => "",
      renderResourceSkeleton: () => "",
      findMissionForRun: () => null,
      getMissionInventoryLabels: (mission) => ({ title: mission.title || mission.session_id }),
      escapeHtml: (value) => String(value ?? ""),
      formatWorkspaceTimestamp: () => "now",
      workspaceReviewController: { getOpenCount: () => 0 },
    },
    state,
  });
  return harness.fns.renderInboxWorkspace();
}

test("Inbox uses approval and human-input session IDs when the task inventory projection is absent", () => {
  const html = renderInbox({
    approvals: [{ approval_id: "approval-1", session_id: "session-approval", summary: "Approve task" }],
    humanInputs: [{ input_request_id: "input-1", session_id: "session-input", summary: "Answer question" }],
  });

  assert.match(html, /data-action="open-inbox-task" data-session-id="session-approval">Open task/u);
  assert.match(html, /data-action="open-inbox-task" data-session-id="session-input">Open task/u);
  assert.doesNotMatch(html, /Task unavailable/u);
});
