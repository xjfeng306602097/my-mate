import test from "node:test";
import assert from "node:assert/strict";
import { createTaskComposerView } from "../src/task-composer-view.js";

const templates = Array.from({ length: 6 }, (_, index) => ({
  template_id: `flow-${index}`,
  name: `Workflow ${index}`,
  version: index + 1,
  node_count: index + 2,
}));

test("composer view renders model and DAG as separate controls", () => {
  const view = createTaskComposerView({
    getComposer: () => ({ routeMenuOpen: true }),
    getPlanner: () => ({ planning: false, executionRouteMode: "auto" }),
    getTemplates: () => templates,
    getPublishedTemplates: (items) => items,
    getDetail: () => null,
  });
  const model = view.renderConversationModelPicker({ conversationTargets: [{ connection: { connection_id: "c", name: "Local" }, model: "m" }] });
  const route = view.renderTaskExecutionOptions(null);
  assert.match(model, /task-chat-model-picker/);
  assert.match(route, /task-execution-options/);
  assert.match(route, /data-field="taskRoute\.query"/);
  assert.match(route, /Workflow 0/);
});

test("model picker locks only while its own composer is busy", () => {
  let planning = true;
  const view = createTaskComposerView({ getPlanner: () => ({ planning }) });
  const options = { conversationTargets: [
    { connection: { connection_id: "deepseek", name: "DeepSeek" }, model: "deepseek-flash" },
    { connection: { connection_id: "deepseek", name: "DeepSeek" }, model: "deepseek-v4-pro" },
  ] };
  assert.equal(view.renderConversationModelPicker(options).match(/ disabled/g)?.length, 2);
  planning = false;
  assert.doesNotMatch(view.renderConversationModelPicker(options), / disabled/);
});

test("composer keeps advanced Workflows collapsed and matches the selected route summary", () => {
  const directView = createTaskComposerView({
    getComposer: () => ({ routeMenuOpen: true }),
    getPlanner: () => ({ planning: false, executionRouteMode: "direct" }),
    getTemplates: () => templates,
    getPublishedTemplates: (items) => items,
    getDetail: () => null,
  });
  const directRoute = directView.renderTaskExecutionOptions(null);
  const templateView = createTaskComposerView({
    getComposer: () => ({ routeMenuOpen: true }),
    getPlanner: () => ({ planning: false, executionRouteMode: "auto", templateLocked: true, templateId: "flow-3" }),
    getTemplates: () => templates,
    getPublishedTemplates: (items) => items,
    getDetail: () => null,
  });
  const templateRoute = templateView.renderTaskExecutionOptions(null);

  assert.match(directRoute, /<strong>Main Agent only<\/strong>/u);
  assert.match(directRoute, /<details class="task-route-menu-section task-route-workflows"><summary>Advanced: published Workflows<\/summary>/u);
  assert.doesNotMatch(directRoute, /task-route-menu-section task-route-workflows" open/u);
  assert.match(templateRoute, /Execution mode: Workflow: Workflow 3 v4/u);
  assert.match(templateRoute, /data-mode="template" data-template-id="flow-3"[\s\S]*?<span class="badge success">Selected<\/span>/u);
});
