// docs/146 U-24: sandbox changes accumulate across replies. The Task reads as
// "Changes ready to apply" rather than blocked, and the review waits while a
// reply is still adding to the Change Set.
import assert from "node:assert/strict";
import test from "node:test";

import { readAppSource } from "./helpers/app-render-harness.mjs";
import { createWorkspaceReviewView } from "../src/workspace-review-view.js";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import { userTaskStatus, userTaskStatusKeyFromRaw } from "../src/task-status-vocabulary.js";

const changeSet = {
  change_set_id: "wschange-1",
  origin: "conversation",
  session_id: "task-1",
  status: "pending",
  source_root: "C:/project/kitchen",
  changes: [
    { relative_path: "hsbc.md", kind: "added", diff: { status: "available", lines: [{ kind: "added", new_line: 1, text: "HSBC" }] } },
    { relative_path: "standard-chartered.md", kind: "added", diff: { status: "available", lines: [{ kind: "added", new_line: 1, text: "SC" }] } },
  ],
};

function render(updating) {
  const view = createWorkspaceReviewView({ isActionLoading: () => false, isChangeSetUpdating: (item) => updating && item.change_set_id === "wschange-1" });
  return view.renderWorkspaceChangeReview({ workspaceChanges: [changeSet], review: { selectedChangeSetId: "wschange-1" }, workspaceDetail: null, desktop: {} });
}

test("apply and reject wait while a reply is still adding to the Change Set", () => {
  const busy = render(true);
  assert.match(busy, /My Mate is still working on these files/u);
  assert.match(busy, /data-action="apply-workspace-change" disabled/u);
  assert.match(busy, /data-mode="reject" disabled/u);
  const idle = render(false);
  assert.doesNotMatch(idle, /still working on these files/u);
  assert.doesNotMatch(idle, /data-action="apply-workspace-change" disabled/u);
  // app.js treats the Task's own running reply as "updating".
  assert.match(readAppSource(), /isChangeSetUpdating: \(changeSet\) => Boolean\(changeSet\?\.session_id && state\.conversationStream && !state\.conversationStream\.completed && state\.conversationStream\.sessionId === changeSet\.session_id\)/u);
});

test("pending sandbox changes read as ready to apply, not as a blocked Task", () => {
  const guidance = deriveTaskGuidance({
    session: { session_id: "task-1", status: "waiting_human", metadata: {} },
    workspace_change_set: { ...changeSet, changes: [{ relative_path: "src/app.js", kind: "modified" }] },
  });
  assert.equal(guidance.statusLabel, "Changes ready to apply");
  assert.equal(guidance.tone, "info");
  assert.equal(guidance.primaryLabel, "Review changes");
  assert.match(guidance.detail, /Keep asking My Mate for more; each reply adds to the same review/u);
  // The Task list says the same for Tasks that are not open.
  assert.equal(userTaskStatus(userTaskStatusKeyFromRaw("waiting_human", { changesReady: true })).label, "Changes ready to apply");
  assert.equal(userTaskStatusKeyFromRaw("waiting_human"), "needs_decision");
  // Unopened Tasks read the compact list fact the Control Plane now sends.
  assert.equal((readAppSource().match(/changesReady: (mission|session)\?\.workspace_change_review_pending === true \|\| \1\?\.metadata\?\.latest_orchestrator_intent === "workspace_change_review"/gu) || []).length, 2);
});
