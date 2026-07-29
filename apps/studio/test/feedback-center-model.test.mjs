import assert from "node:assert/strict";
import test from "node:test";
import {
  createFeedbackCenter,
  dismissFeedback,
  enqueueFeedback,
  feedbackAriaRole,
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
