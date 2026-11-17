import test from "node:test";
import assert from "node:assert/strict";
import { createTaskComposerView } from "../src/task-composer-view.js";
import { groupWorkflowChoices, isUserSavedWorkflow } from "../src/task-composer-model.js";

const shipped = (id, name = `Shipped ${id}`) => ({ template_id: id, name, version: 1, node_count: 3, metadata: {} });
const saved = (id, name = `Saved ${id}`) => ({ template_id: id, name, version: 1, node_count: 2, metadata: { promoted_from: { dag_id: `dag-${id}`, session_id: "s" } } });

function menu(templates, planner = {}) {
  return createTaskComposerView({
    getComposer: () => ({ routeMenuOpen: true }),
    getPlanner: () => ({ planning: false, executionRouteMode: "auto", ...planner }),
    getTemplates: () => templates,
    getPublishedTemplates: (items) => items,
    getDetail: () => null,
  }).renderTaskExecutionOptions(null);
}

test("only a workflow saved from a finished task counts as the person's own", () => {
  assert.equal(isUserSavedWorkflow(saved("a")), true);
  for (const other of [shipped("b"), {}, null, undefined, { metadata: null }, { metadata: { promoted_from: null } },
    { metadata: { promoted_from: [] } }, { metadata: { promoted_from: "dag" } }, { metadata: { promoted_from: { dag_id: "" } } }, { metadata: { promoted_from: { session_id: "s" } } }]) {
    assert.equal(isUserSavedWorkflow(other), false, JSON.stringify(other));
  }
});

test("grouping keeps each group's order and tolerates non-lists", () => {
  const { saved: mine, other } = groupWorkflowChoices([shipped("1"), saved("2"), shipped("3"), saved("4")]);
  assert.deepEqual(mine.map((item) => item.template_id), ["2", "4"]);
  assert.deepEqual(other.map((item) => item.template_id), ["1", "3"]);
  assert.deepEqual(groupWorkflowChoices(undefined), { saved: [], other: [] });
  assert.deepEqual(groupWorkflowChoices("nope"), { saved: [], other: [] });
});

test("saved workflows sit in the open menu above Advanced; shipped ones stay collapsed under it", () => {
  const html = menu([shipped("s1"), saved("m1", "Weekly report")]);
  const savedAt = html.indexOf("Your saved workflows");
  const advancedAt = html.indexOf('<details class="task-route-menu-section task-route-workflows"');
  assert.ok(savedAt > 0 && advancedAt > savedAt, "saved section comes first");
  const savedPart = html.slice(savedAt, advancedAt);
  assert.match(savedPart, /data-template-id="m1"/);
  assert.doesNotMatch(savedPart, /data-template-id="s1"/);
  const advancedPart = html.slice(advancedAt);
  assert.match(advancedPart, /data-template-id="s1"/);
  assert.doesNotMatch(advancedPart, /data-template-id="m1"/);
  assert.doesNotMatch(html, /task-route-workflows" open/, "Advanced stays collapsed");
  assert.doesNotMatch(savedPart, /<details/, "the saved section is not itself collapsed");
});

test("with only saved workflows there is no empty Advanced section", () => {
  const html = menu([saved("m1")]);
  assert.match(html, /Your saved workflows/);
  assert.doesNotMatch(html, /Advanced: published Workflows/);
});

test("with nothing saved the menu is exactly as before", () => {
  const html = menu([shipped("s1"), shipped("s2")]);
  assert.doesNotMatch(html, /Your saved workflows/);
  assert.match(html, /<details class="task-route-menu-section task-route-workflows"><summary>Advanced: published Workflows<\/summary>/);
  assert.equal((html.match(/data-task-route-empty-filter/g) || []).length, 1);
});

test("search and its no-match line appear once and sit with the saved workflows when there are any", () => {
  const many = [...Array.from({ length: 4 }, (_, i) => shipped(`s${i}`)), saved("m1"), saved("m2")];
  const html = menu(many);
  assert.equal((html.match(/data-field="taskRoute\.query"/g) || []).length, 1);
  assert.equal((html.match(/data-task-route-empty-filter/g) || []).length, 1);
  assert.ok(html.indexOf('data-field="taskRoute.query"') < html.indexOf("Advanced: published Workflows"), "search is above both groups");
  // Every workflow button carries a search value so one filter covers both groups.
  assert.equal((html.match(/data-task-route-search-value=/g) || []).length, 6);
  const onlyShipped = menu(Array.from({ length: 6 }, (_, i) => shipped(`s${i}`)));
  assert.ok(onlyShipped.indexOf('data-field="taskRoute.query"') > onlyShipped.indexOf("Advanced: published Workflows"), "unchanged when nothing is saved");
});

test("choosing a saved workflow is marked selected and names are escaped", () => {
  const html = menu([saved("m1", "Q3 <report>")], { templateLocked: true, templateId: "m1" });
  assert.match(html, /Q3 &lt;report&gt;/);
  assert.doesNotMatch(html, /Q3 <report>/);
  assert.match(html, /data-mode="template" data-template-id="m1"[\s\S]*?<span class="badge success">Selected<\/span>/);
  assert.match(html, /Execution mode: Workflow: Q3 &lt;report&gt; v1/);
});
