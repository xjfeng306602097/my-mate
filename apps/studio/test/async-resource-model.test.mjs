import assert from "node:assert/strict";
import test from "node:test";
import {
  asyncResourcePresentation,
  beginAsyncResource,
  createAsyncResourceState,
  rejectAsyncResource,
  resolveAsyncResource,
} from "../src/async-resource-model.js";

test("async resources distinguish loading, empty, ready, stale, and error", () => {
  const initial = createAsyncResourceState();
  assert.equal(asyncResourcePresentation(beginAsyncResource(initial), 0), "loading");
  assert.equal(asyncResourcePresentation(resolveAsyncResource(initial, 0), 0), "empty");
  assert.equal(asyncResourcePresentation(resolveAsyncResource(initial, 2), 2), "ready");
  assert.equal(asyncResourcePresentation(rejectAsyncResource(initial, "offline", { hasData: true }), 2), "stale");
  assert.equal(asyncResourcePresentation(rejectAsyncResource(initial, "offline"), 0), "error");
});
