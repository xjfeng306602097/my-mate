import test from "node:test";
import assert from "node:assert/strict";
import {
  createTaskComposerState,
  toggleTaskComposerRouteMenu,
  closeTaskComposerRouteMenu,
  setTaskComposerConversationModel,
  setTaskComposerExecutionRoute,
} from "../src/task-composer-store.js";

test("composer store keeps route and model controls independent", () => {
  const initial = createTaskComposerState();
  const opened = toggleTaskComposerRouteMenu(initial);
  assert.equal(opened.routeMenuOpen, true);
  const selected = setTaskComposerConversationModel(opened, "conn-1", "model-a");
  assert.equal(selected.routeMenuOpen, true);
  assert.equal(selected.conversationModel, "model-a");
  const route = setTaskComposerExecutionRoute(selected, "template", "flow-1");
  assert.equal(route.templateId, "flow-1");
  assert.equal(route.templateLocked, true);
  assert.equal(route.routeMenuOpen, false);
  assert.deepEqual(closeTaskComposerRouteMenu(route).routeQuery, "");
});
