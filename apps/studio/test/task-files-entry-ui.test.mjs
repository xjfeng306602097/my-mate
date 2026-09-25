import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { readFileSync } from "node:fs";
import { buildWorkboardPage, filterWorkboardFileDeliverables, isGeneratedFileChangeSet, mergeArtifactWorkspaceItems, mergeWorkspaceChangeSetHistory } from "../src/workboard-files-model.js";
import { canPreviewAppliedWorkspaceHtml, groupAgentOutputs, hasTaskActivity, taskOutputKeys, taskResultPresentation } from "../src/task-workspace-model.js";
import { canPreviewWorkspaceText, formatWorkspaceBytes, workspaceChangeTextSnapshot } from "../src/workspace-change-diff-model.js";
import { createWorkspaceFilePreviewController } from "../src/workspace-file-preview-controller.js";
import { renderTaskFilesEntry, renderWorkspaceSnapshotAction } from "../src/task-files-view.js";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";

function createFilesHarness() {
  return createAppRenderHarness({
    functions: ["renderTaskFilesHeaderEntry", "renderTaskResults", "renderTaskOutputsRail", "taskRailIsVisible"],
    exclude: ["getWorkspaceMissionSpec", "getExecutionQueueItems", "statusTone", "taskStatusLabel", "taskRailNeedsImmediateAttention"],
    globals: {
      buildWorkboardPage, filterWorkboardFileDeliverables, mergeArtifactWorkspaceItems,
      mergeWorkspaceChangeSetHistory, groupAgentOutputs, hasTaskActivity, taskOutputKeys,
      canPreviewWorkspaceText, canPreviewAppliedWorkspaceHtml, formatWorkspaceBytes,
      isGeneratedFileChangeSet, taskResultPresentation,
      renderTaskFilesEntry, renderWorkspaceSnapshotAction,
      getWorkspaceMissionSpec: () => null,
      getExecutionQueueItems: () => [],
      statusTone: () => "neutral",
      taskStatusLabel: (status) => status,
      taskRailNeedsImmediateAttention: () => false,
    },
    state: createStudioState({
      ui: { taskRailVisibilityTouched: true, taskRailCollapsed: true, taskRailTab: "outputs", workboardPage: 1 },
      desktop: { available: false, projects: [] },
    }),
  });
}

test("a direct conversation file exposes Files and a labeled preview before workspace publication", () => {
  const { fns, state } = createFilesHarness();
  const detail = {
    session: { session_id: "direct-file", status: "completed" },
    messages: [{ kind: "artifact_card", content: {
      artifact_id: "report-1", name: "report.docx", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      storage_uri: "/api/sessions/direct-file/artifacts/report-1/download", publication_status: "pending_review",
    } }],
  };
  assert.equal(hasTaskActivity(detail), false);
  const header = fns.renderTaskFilesHeaderEntry(detail);
  assert.match(header, /data-action="open-task-rail-tab" data-tab="outputs"/);
  assert.match(header, /<span>Files<\/span><b>1<\/b>/);
  assert.match(header, /aria-expanded="false"/);
  assert.equal(fns.taskRailIsVisible(detail), false);
  state.ui.taskRailCollapsed = false;
  assert.equal(fns.taskRailIsVisible(detail), true);
  assert.match(fns.renderTaskFilesHeaderEntry(detail), /aria-expanded="true"/);
  const results = fns.renderTaskResults(detail);
  assert.match(results, /data-action="open-artifact-preview" data-artifact-id="report-1"[^>]*>Preview<\/button>/);
  assert.match(results, /href="\/api\/sessions\/direct-file\/artifacts\/report-1\/download" download/);
});

test("a greeting without files does not show a phantom Files entry or open the rail", () => {
  const { fns, state } = createFilesHarness();
  const detail = { session: { session_id: "greeting" }, messages: [{ kind: "user_message", content: { text: "hi" } }] };
  state.ui.taskRailCollapsed = false;
  assert.equal(fns.renderTaskFilesHeaderEntry(detail), "");
  assert.equal(fns.taskRailIsVisible(detail), false);
  assert.match(readAppSource(), /renderTaskFilesHeaderEntry\(state\.workspaceDetail\)/);
});

test("Files ready header follows the pending decision instead of a stale running session", () => {
  const { fns } = createAppRenderHarness({
    functions: ["renderTaskWorkspaceHeader"],
    exclude: ["buildTaskExperience", "inventoryStatusPresentation", "renderTaskHeaderBreadcrumb", "renderTaskHeaderContext"],
    globals: {
      buildTaskExperience: () => ({ guidance: { phase: "decision", statusLabel: "Files ready", tone: "warn" } }),
      inventoryStatusPresentation: () => ({ running: true, tone: "info" }),
      renderTaskHeaderBreadcrumb: () => "",
      renderTaskHeaderContext: () => "",
    },
    state: createStudioState(),
  });
  const header = fns.renderTaskWorkspaceHeader({ session: { session_id: "pending-files", title: "Report", status: "running" } });
  assert.match(header, /status-dot warn/);
  assert.doesNotMatch(header, /is-running/);
  const css = readFileSync(new URL("../src/styles/workspace-review.css", import.meta.url), "utf8");
  assert.match(css, /\.task-output-rail \.task-workboard-panel \.task-result-item\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /\.task-output-rail \.task-result-file-copy strong\s*\{[^}]*overflow-wrap: anywhere/);
});

test("conversation workspace documents expose a content preview before and after saving", () => {
  const { fns } = createFilesHarness();
  for (const status of ["pending", "applied"]) {
    const detail = {
      session: { session_id: "document" },
      workspace_change_set: { change_set_id: "changes-md", origin: "conversation", status, can_apply: true, source_root: "C:/example", changes: [{ kind: "added", relative_path: "report.md", after_size_bytes: 12 }] },
    };
    assert.match(fns.renderTaskFilesHeaderEntry(detail), /<span>Files<\/span><b>1<\/b>/);
    assert.match(fns.renderTaskResults(detail), /data-action="open-workspace-file-preview" data-change-set-id="changes-md" data-path="report.md"[^>]*>Preview<\/button>/);
    const outputs = fns.renderTaskOutputsRail(detail);
    if (status === "pending") assert.match(outputs, /data-action="review-task-workspace-change"[^>]*>Review &amp; save<\/button>/);
    else assert.doesNotMatch(outputs, /data-action="review-task-workspace-change"/);
    detail.workspace_change_set.can_apply = false;
    assert.doesNotMatch(fns.renderTaskOutputsRail(detail), /data-action="review-task-workspace-change"/);
  }
});

test("applied HTML distinguishes the live site from its generated source snapshot", () => {
  const { fns, state } = createFilesHarness();
  state.desktop = { available: true, projects: [], workspace: { rootPath: "C:/example" } };
  const html = fns.renderTaskResults({ workspace_change_set: {
    change_set_id: "site", status: "applied", source_root: "C:/example",
    changes: [{ relative_path: "index.html", kind: "added" }],
  } });
  assert.match(html, /data-action="preview-applied-workspace-site"[^>]*>Preview site<\/button>/);
  assert.match(html, /data-action="open-workspace-file-preview"[^>]*>View source<\/button>/);
});

test("an artifact attached to a conversation Change Set remains one previewable file", () => {
  const { fns } = createFilesHarness();
  const detail = {
    session: { session_id: "linked-file" },
    workspace_change_set: { change_set_id: "source", origin: "conversation", status: "pending", can_apply: true, changes: [{ kind: "added", relative_path: "reports/report.md" }] },
    messages: [{ kind: "artifact_card", content: {
      artifact_id: "report", name: "report.md", publication_status: "pending_review",
      pending_change_set_id: "source", pending_relative_path: "reports/report.md", storage_uri: "/api/report/download",
    } }],
  };
  assert.match(fns.renderTaskFilesHeaderEntry(detail), /<span>Files<\/span><b>1<\/b>/);
  const outputs = fns.renderTaskOutputsRail(detail);
  assert.equal((outputs.match(/<article class="task-result-item">/g) || []).length, 1);
  assert.match(outputs, /data-action="open-artifact-preview" data-artifact-id="report"/);
  assert.match(outputs, /data-action="review-task-workspace-change" data-change-set-id="source"/);
});

test("workspace document preview reads only its saved Change Set snapshot without applying it", async () => {
  const calls = [];
  const state = createStudioState({ selectedSessionId: "document" });
  const openWorkspaceFilePreview = createWorkspaceFilePreviewController({
    getState: () => state,
    request: async (url, options) => {
      calls.push([url, options]);
      return { created_at: "2026-09-19T01:00:00.000Z", changes: [{ relative_path: "report.md", kind: "added", diff: { status: "available", truncated: false, lines: [{ kind: "added", new_line: 1, text: "# Report" }] } }] };
    },
    render: () => {},
  });
  const { fns } = createAppRenderHarness({
    functions: ["renderArtifactPreviewModal"],
    exclude: ["request", "render", "renderArtifactMarkdown", "renderArtifactTextPreview"],
    globals: {
      renderArtifactMarkdown: (content) => `<h1>${content.slice(2)}</h1>`,
      renderArtifactTextPreview: () => "",
    },
    state,
  });
  await openWorkspaceFilePreview("changes-md", "report.md");
  assert.deepEqual(calls, [["/api/runtime/workspace-change-sets/changes-md", undefined]]);
  assert.equal(state.artifactPreview.detail.content, "# Report");
  const modal = fns.renderArtifactPreviewModal();
  assert.match(modal, /<h1>Report<\/h1>/);
  assert.match(modal, /Generated snapshot; current workspace contents may differ/);
  assert.doesNotMatch(modal, /Changes \(first version\)/);
});

test("DAG workspace receipts merge by exact relative path without hiding same-name attachments or other paths", () => {
  const { fns } = createFilesHarness();
  const detail = {
    session: { session_id: "dag-file", status: "waiting_human" },
    workspace_change_set: { change_set_id: "dag-files", origin: "conversation", status: "pending", can_apply: true, changes: [{ kind: "added", relative_path: "reports/salary.md" }] },
    agent_dag_artifacts: [{ artifact_id: "workspace:reports/salary.md", kind: "workspace_file", name: "reports/salary.md", metadata: { workspace_relative_path: "reports/salary.md" } }],
  };
  assert.match(fns.renderTaskFilesHeaderEntry(detail), /<span>Files<\/span><b>1<\/b>/);
  assert.equal(deriveTaskGuidance(detail).signals.find((signal) => signal.label === "Results").value, "1");
  assert.match(fns.renderTaskResults(detail), /data-action="open-workspace-file-preview"/);
  detail.agent_dag_artifacts.push(
    { artifact_id: "workspace:other/salary.md", kind: "workspace_file", name: "other/salary.md", metadata: { workspace_relative_path: "other/salary.md" } },
    { artifact_id: "attachment-salary", kind: "generated_output", name: "salary.md", uri: "/api/download/salary", metadata: { workspace_relative_path: "reports/salary.md" } },
  );
  assert.match(fns.renderTaskFilesHeaderEntry(detail), /<span>Files<\/span><b>3<\/b>/);
  assert.equal(deriveTaskGuidance(detail).signals.find((signal) => signal.label === "Results").value, "3");
});

test("late workspace previews cannot replace a closed modal or another session's state", async () => {
  for (const transition of ["close", "switch-session"]) {
    for (const fails of [false, true]) {
      const state = createStudioState({ selectedSessionId: "document" });
      let settle;
      let renders = 0;
      const render = () => { renders += 1; };
      const openWorkspaceFilePreview = createWorkspaceFilePreviewController({
        getState: () => state,
        request: () => new Promise((resolve, reject) => { settle = () => fails ? reject(new Error("late failure")) : resolve({ changes: [] }); }),
        render,
      });
      const { fns } = createAppRenderHarness({
        functions: ["closeArtifactPreview"],
        exclude: ["render"],
        globals: { render },
        state,
      });
      const loading = openWorkspaceFilePreview("changes-md", "report.md");
      if (transition === "close") fns.closeArtifactPreview();
      else state.selectedSessionId = "another-session";
      const currentPreview = state.artifactPreview;
      const snapshot = JSON.stringify(currentPreview);
      const rendersBeforeCompletion = renders;
      settle();
      await loading;
      assert.equal(state.artifactPreview, currentPreview);
      assert.equal(JSON.stringify(state.artifactPreview), snapshot);
      assert.equal(renders, rendersBeforeCompletion);
    }
  }
});
