import assert from "node:assert/strict";
import test from "node:test";
import {
  createFeedbackCenter,
  dismissFeedback,
  enqueueFeedback,
  feedbackAriaRole,
  feedbackSessionIdForChangeSet,
  visibleFeedback,
} from "../src/feedback-center-model.js";

test("feedback center deduplicates repeated messages and remains bounded", () => {
  let center = createFeedbackCenter();
  center = enqueueFeedback(center, { tone: "success", message: "Saved", scope: "task" }, 1);
  center = enqueueFeedback(center, { tone: "success", message: "Saved", scope: "task" }, 2);
  assert.equal(center.items.length, 1);
  for (let index = 0; index < 7; index += 1) {
    center = enqueueFeedback(center, { tone: "info", message: `Message ${index}` }, index + 10);
  }
  assert.equal(center.items.length, 5);
  center = dismissFeedback(center, center.items[0].id);
  assert.equal(center.items.length, 4);
  assert.equal(feedbackAriaRole("danger"), "alert");
  assert.equal(feedbackAriaRole("success"), "status");
});

test("Task-scoped feedback is visible only for its selected Task", () => {
  let center = createFeedbackCenter();
  center = enqueueFeedback(center, { tone: "danger", message: "Task A failed", scope: "workspace-change", sessionId: "task-a" }, 1);
  center = enqueueFeedback(center, { tone: "success", message: "Task B applied", scope: "workspace-change", sessionId: "task-b" }, 2);
  center = enqueueFeedback(center, { tone: "info", message: "Connected", scope: "global" }, 3);
  assert.deepEqual(visibleFeedback(center, "task-a").map((item) => item.message), ["Task A failed", "Connected"]);
  assert.deepEqual(visibleFeedback(center, "task-b").map((item) => item.message), ["Task B applied", "Connected"]);
});

test("Change Set feedback uses the reviewed Task before the active Task", () => {
  assert.equal(
    feedbackSessionIdForChangeSet({ change_set_id: "change-b", session_id: "task-b" }, "task-a", "task-a"),
    "task-b",
  );
  assert.equal(feedbackSessionIdForChangeSet({}, "task-a", "task-b"), "task-a");
});
