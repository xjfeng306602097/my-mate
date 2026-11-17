import assert from "node:assert/strict";
import test from "node:test";
import {
  clampStudioSidebarWidth,
  STUDIO_SIDEBAR_DEFAULT_WIDTH,
  STUDIO_SIDEBAR_MAX_WIDTH,
  STUDIO_SIDEBAR_MIN_WIDTH,
} from "../src/studio-sidebar-resize-model.js";

test("Studio sidebar width stays within the user-resizable range", () => {
  assert.equal(clampStudioSidebarWidth("not-a-width"), STUDIO_SIDEBAR_DEFAULT_WIDTH);
  assert.equal(clampStudioSidebarWidth(1), STUDIO_SIDEBAR_MIN_WIDTH);
  assert.equal(clampStudioSidebarWidth(9999), STUDIO_SIDEBAR_MAX_WIDTH);
  assert.equal(clampStudioSidebarWidth(356), 356);
});

test("Studio sidebar leaves enough width for the workspace", () => {
  assert.equal(clampStudioSidebarWidth(440, 760), 280);
  assert.equal(clampStudioSidebarWidth(440, 680), STUDIO_SIDEBAR_MIN_WIDTH);
});
