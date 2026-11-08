import test from "node:test";
import assert from "node:assert/strict";
import { canSaveRuntimeAsWorkflow, renderSaveWorkflowButton, saveWorkflowNotice, saveWorkflowRequest } from "../src/workflow-save-model.js";

const runtime = (status, nodeStatuses) => ({ dag: { dag_id: "dag_1", status, nodes: nodeStatuses.map((nodeStatus, index) => ({ node_id: `n${index}`, status: nodeStatus })) } });

test("only a fully settled completed workflow can be saved", () => {
  assert.equal(canSaveRuntimeAsWorkflow(runtime("completed", ["completed", "completed"])), true);
  assert.equal(canSaveRuntimeAsWorkflow(runtime("completed", ["completed", "skipped"])), true, "skipped branches are settled");
  assert.equal(canSaveRuntimeAsWorkflow(runtime("completed", ["completed", "failed"])), false);
  assert.equal(canSaveRuntimeAsWorkflow(runtime("completed", ["skipped", "skipped"])), false, "nothing actually ran");
  for (const status of ["running", "failed", "cancelled", "waiting_human", "paused"]) {
    assert.equal(canSaveRuntimeAsWorkflow(runtime(status, ["completed"])), false, status);
  }
  assert.equal(canSaveRuntimeAsWorkflow(null), false);
  assert.equal(canSaveRuntimeAsWorkflow({ dag: { status: "completed", nodes: [{ status: "completed" }] } }), false, "no dag id");
});

test("the request carries only the dag id and an optional name", () => {
  assert.deepEqual(saveWorkflowRequest("dag_1"), { dag_id: "dag_1" });
  assert.deepEqual(saveWorkflowRequest("dag_1", { name: "  Weekly report " }), { dag_id: "dag_1", name: "Weekly report" });
  assert.deepEqual(saveWorkflowRequest("dag_1", { name: "   " }), { dag_id: "dag_1" });
});

test("the button is hidden, ready, busy or saved depending on the workflow and progress", () => {
  const done = runtime("completed", ["completed"]);
  assert.equal(renderSaveWorkflowButton(runtime("running", ["running"])), "");
  const ready = renderSaveWorkflowButton(done);
  assert.match(ready, /data-action="save-task-workflow" data-dag-id="dag_1"/);
  assert.doesNotMatch(ready, /disabled/);
  const busy = renderSaveWorkflowButton(done, { saving: true });
  assert.match(busy, /disabled aria-busy="true"/);
  assert.match(busy, /Saving/);
  const saved = renderSaveWorkflowButton(done, { saved: true });
  assert.doesNotMatch(saved, /<button/);
  assert.match(saved, /Saved as workflow/);
  assert.match(renderSaveWorkflowButton({ dag: { dag_id: 'x"><script>', status: "completed", nodes: [{ status: "completed" }] } }), /data-dag-id="x&quot;&gt;&lt;script&gt;"/, "ids are escaped");
});

test("notices say what happened in plain words and never show error codes", () => {
  assert.match(saveWorkflowNotice({ template: { name: "Weekly report" }, publish_status: "published" }), /Weekly report was saved\. You can pick it/);
  assert.match(saveWorkflowNotice({ template: { name: "Weekly report" }, publish_status: "governance_required" }), /requires approval/);
  assert.match(saveWorkflowNotice({ template: { name: "Weekly report" }, publish_status: "draft_requested" }), /saved as a draft/);
  assert.match(saveWorkflowNotice({ error: { code: "dag_nodes_not_settled" } }), /did not finish/);
  assert.match(saveWorkflowNotice({ error: { code: "template_exists" } }), /already exists/);
  const unknown = saveWorkflowNotice({ error: { code: "something_new", message: "boom stack trace" } });
  assert.match(unknown, /could not be saved/);
  assert.doesNotMatch(unknown, /something_new|boom/);
});

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { buildDagLayout } from "../src/dag-layout.js";
import { renderWorkflowProgressPanel } from "../src/workflow-progress-view.js";
import { proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective } from "../src/proposal-presentation-model.js";

function previewHtml({ embedded, dagStatus = "completed", workflowSave }) {
  const state = createStudioState({ activeNav: embedded ? "orchestrator" : "templates", selectedSessionId: "session" });
  state.workspaceDetail = { session: { session_id: "session" }, workflow_runs: [] };
  if (workflowSave) state.workflowSave = workflowSave;
  state.workflowPreview = { embedded, sessionId: "session", dagId: "dag_1", runtime: {
    dag: { dag_id: "dag_1", title: "Weekly report", status: dagStatus, nodes: [{ node_id: "a", name: "Research", status: dagStatus === "completed" ? "completed" : "running", depends_on: [] }], edges: [] },
    gates: [],
  }, overrides: {} };
  const { fns } = createAppRenderHarness({ functions: ["renderDesktopCenter"], state,
    globals: { buildDagLayout, proposalNodeKindLabel, proposalNodeNeedsAgent, proposalStepObjective, renderWorkflowProgressPanel } });
  return fns.renderDesktopCenter(false, [], {});
}

test("both preview layouts offer Save as workflow for a completed run, and only then", () => {
  for (const embedded of [true, false]) {
    const done = previewHtml({ embedded });
    assert.match(done, /data-action="save-task-workflow" data-dag-id="dag_1"/, `embedded=${embedded}`);
    assert.doesNotMatch(previewHtml({ embedded, dagStatus: "running" }), /save-task-workflow/, `running, embedded=${embedded}`);
    assert.match(previewHtml({ embedded, workflowSave: { saving: new Set(["dag_1"]), saved: new Set() } }), /disabled aria-busy="true"/);
    const saved = previewHtml({ embedded, workflowSave: { saving: new Set(), saved: new Set(["dag_1"]) } });
    assert.match(saved, /Saved as workflow/);
    assert.doesNotMatch(saved, /save-task-workflow/);
  }
});

test("Library offers portable templates and opens an imported copy as a draft", async () => {
  const template = { template_id: "delivery", name: "Delivery", status: "published", nodes: [] };
  const state = createStudioState({ activeNav: "library", templates: [template], security: { workspaceId: "default" } });
  const calls = [];
  const { fns } = createAppRenderHarness({
    functions: ["renderLibraryWorkspace", "importWorkflowIntoLibrary"],
    exclude: ["visibleLibraryWorkflows", "renderHiddenTestRecordsNote", "request", "loadTemplates", "buildStudioLocationState", "render"],
    state,
    globals: {
      visibleLibraryWorkflows: () => [template],
      currentPublishedWorkflowTemplates: () => [template],
      renderHiddenTestRecordsNote: () => "",
      request: async (path, options) => { calls.push({ path, body: JSON.parse(options.body) }); return { template_id: "imported-draft" }; },
      loadTemplates: async (id) => { calls.push(id); },
      buildStudioLocationState() {}, render() {},
    },
  });
  const library = fns.renderLibraryWorkspace();
  assert.match(library, /data-action="add-full-stack-starter"/);
  assert.match(library, /data-action="choose-workflow-file"/);
  assert.match(library, /data-action="export-library-workflow" data-id="delivery"/);
  await fns.importWorkflowIntoLibrary(async () => template);
  assert.deepEqual(calls, [{ path: "/api/templates/import", body: { template } }, "imported-draft"]);
  assert.equal(state.activeNav, "templates");
  assert.equal(state.activeView, "template");
  assert.equal(state.workflowImporting, false);
  assert.match(state.notice, /draft created/);
});
