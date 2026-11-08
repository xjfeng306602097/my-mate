import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import { readFileSync } from "node:fs";
import { buildWorkboardPage, filterWorkboardFileDeliverables, isGeneratedFileChangeSet, mergeArtifactWorkspaceItems, mergeWorkspaceChangeSetHistory, sessionArtifactReference } from "../src/workboard-files-model.js";
import { canPreviewAppliedWorkspaceHtml, groupAgentOutputs, hasTaskActivity, taskOutputKeys, taskResultPresentation } from "../src/task-workspace-model.js";
import { canPreviewWorkspaceText, formatWorkspaceBytes, workspaceChangeTextSnapshot } from "../src/workspace-change-diff-model.js";
import { createWorkspaceFilePreviewController } from "../src/workspace-file-preview-controller.js";
import { renderTaskFilesEntry, renderWorkspaceSnapshotAction } from "../src/task-files-view.js";
import { deriveTaskGuidance } from "../src/task-guidance-model.js";
import { buildTaskResultItemsView } from "../src/task-results-view.js";
import { compactArtifactDiffLines, emptyArtifactPreview } from "../src/artifact-preview-model.js";

function createFilesHarness(globals = {}) {
  return createAppRenderHarness({
    functions: ["renderTaskFilesHeaderEntry", "renderTaskResults", "renderTaskOutputsRail", "taskRailIsVisible", "openArtifactPreview", "loadArtifactComparison", "closeArtifactPreview"],
    exclude: ["getWorkspaceMissionSpec", "getExecutionQueueItems", "statusTone", "taskStatusLabel", "taskRailNeedsImmediateAttention", "request", "render"],
    globals: {
      compactArtifactDiffLines, emptyArtifactPreview,
      buildWorkboardPage, filterWorkboardFileDeliverables, mergeArtifactWorkspaceItems,
      mergeWorkspaceChangeSetHistory, groupAgentOutputs, hasTaskActivity, taskOutputKeys,
      canPreviewWorkspaceText, canPreviewAppliedWorkspaceHtml, formatWorkspaceBytes,
      isGeneratedFileChangeSet, taskResultPresentation,
      sessionArtifactReference,
      renderTaskFilesEntry, renderWorkspaceSnapshotAction,
      getWorkspaceMissionSpec: () => null,
      getExecutionQueueItems: () => [],
      statusTone: () => "neutral",
      taskStatusLabel: (status) => status,
      taskRailNeedsImmediateAttention: () => false,
      render: () => {},
      ...globals,
    },
    state: createStudioState({
      ui: { taskRailVisibilityTouched: true, taskRailCollapsed: true, taskRailTab: "outputs", workboardPage: 1 },
      desktop: { available: false, projects: [] },
    }),
  });
}

test("failed file previews retry on reopen and cache the successful response", async () => {
  for (const workspaceFile of [false, true]) {
    let calls = 0;
    const { fns, state } = createFilesHarness({ request: async () => {
      if (++calls === 1) throw new Error("Temporary failure");
      return { content: "Recovered", preview_kind: "text" };
    } });
    state.selectedSessionId = "retry-task";
    state.workspaceDetail = { session: { session_id: "retry-task" } };
    const open = workspaceFile ? createWorkspaceFilePreviewController({ getState: () => state, activatePreview: preview => {
      state.artifactPreview = preview;
      state.workspaceFilesByTask ||= {};
      state.workspaceFilesByTask['retry-task'] = [preview];
    }, render() {}, request: async () => {
      if (++calls === 1) throw new Error("Temporary failure");
      return { content: "Recovered", preview_kind: "text" };
    } }) : () => fns.openArtifactPreview("report");
    const reopen = () => open("", "report.md", "transaction-1");
    await reopen();
    assert.equal(state.artifactPreview.error, "Temporary failure");
    await reopen();
    assert.equal(state.artifactPreview.detail.content, "Recovered");
    assert.equal(state.artifactPreview.error, null);
    const loaded = state.artifactPreview;
    await reopen();
    assert.equal(calls, 2);
    assert.equal(state.artifactPreview, loaded);
  }
});

test("human acceptance exposes all generated sandbox files with read-only preview and download", async () => {
  const detail = { session: { session_id: "pending-human" }, workspace_sandbox_files: [
    { relative_path: "frontend/index.html", size_bytes: 20, transaction_id: "sandbox-1" },
    { relative_path: "backend/app.py", size_bytes: 40, transaction_id: "sandbox-1" },
  ] };
  const state = createStudioState({ selectedSessionId: "pending-human" });
  const { resultItems } = buildTaskResultItemsView(detail, { state, getExecutionDeliverables: () => [], formatWorkspaceTimestamp: () => "now" });
  assert.equal(resultItems.length, 2);
  assert.equal(resultItems[0].sourceDetail, "Sandbox · Not applied to project");
  assert.match(renderWorkspaceSnapshotAction(resultItems[0], String), /data-transaction-id="sandbox-1"/);
  assert.match(resultItems[0].uri, /download=1$/);
  const requests = [];
  const open = createWorkspaceFilePreviewController({ getState: () => state, render: () => {}, request: async (url) => {
    requests.push(url);
    return { sandbox_preview: true, workspace_snapshot: true, preview_kind: "text", content: "print('ready')" };
  } });
  await open("", "backend/app.py", "sandbox-1");
  assert.deepEqual(requests, ["/api/sessions/pending-human/workspace-sandbox-file?path=backend%2Fapp.py&transaction_id=sandbox-1"]);
  assert.equal(state.artifactPreview.detail.content, "print('ready')");
  assert.equal(state.artifactPreview.loading, false);
});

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
  const css = readFileSync(new URL("../src/styles/task-clarity.css", import.meta.url), "utf8");
  assert.match(css, /\.task-activity-header-entry:not\(\.task-files-header-entry\)\s*\{\s*display: none;/);
});

test("DAG-generated Markdown exposes a preview and loads content and versions from its child session", async () => {
  const calls = [];
  const { fns, state } = createFilesHarness({ request: async (url) => {
    calls.push(url);
    return { previous_artifact_id: "previous-report", preview_kind: "markdown", content: "# Report" };
  } });
  state.selectedSessionId = "parent";
  state.workspaceDetail = {
    session: { session_id: "parent", status: "completed" },
    artifacts: [],
    agent_dag_artifacts: [{ artifact_id: "report", kind: "generated_output", name: "report.md", mime_type: "text/markdown; charset=utf-8", uri: "/api/sessions/child/artifacts/report/download", metadata: { output_role: "final" } }],
  };
  const outputs = fns.renderTaskOutputsRail(state.workspaceDetail);
  assert.match(outputs, /data-action="open-artifact-preview" data-artifact-id="report"[^>]*aria-label="Preview report.md"/);
  assert.match(outputs, /href="\/api\/sessions\/child\/artifacts\/report\/download" download/);
  await fns.openArtifactPreview("report");
  assert.equal(state.artifactPreview.detail.content, "# Report");
  assert.equal(state.artifactPreview.sessionId, "child");
  assert.equal(state.artifactPreview.loading, false);
  await fns.loadArtifactComparison();
  assert.deepEqual(calls, ["/api/sessions/child/artifacts/report", "/api/sessions/child/artifacts/report/compare"]);
});

test("artifact previews preserve direct-session and runtime-run routes", async () => {
  for (const runtime of [false, true]) {
    const calls = [];
    const { fns, state } = createFilesHarness({ request: async (url) => { calls.push(url); return {}; } });
    state.selectedSessionId = "parent";
    state.workspaceDetail = { artifacts: runtime ? [{ artifact_id: "report", run_id: "run-1" }] : [] };
    await fns.openArtifactPreview("report");
    assert.deepEqual(calls, [runtime ? "/api/runs/run-1/artifacts/report" : "/api/sessions/parent/artifacts/report"]);
  }
});

test("a freshly loaded task can preview its child artifact before inventory selection is synchronized", async () => {
  const calls = [];
  const { fns, state } = createFilesHarness({ request: async (url) => { calls.push(url); return { content: "# Report" }; } });
  state.selectedSessionId = "";
  state.workspaceDetail = { session: { session_id: "parent" }, agent_dag_artifacts: [{ artifact_id: "report", name: "report.md", uri: "/api/sessions/child/artifacts/report/download" }] };
  await fns.openArtifactPreview("report");
  assert.deepEqual(calls, ["/api/sessions/child/artifacts/report"]);
  assert.equal(state.artifactPreview.detail.content, "# Report");
});

test("DAG workspace receipts and unrecognized download routes do not expose broken artifact previews", () => {
  const { fns } = createFilesHarness();
  for (const artifact of [
    { artifact_id: "workspace:report.md", kind: "workspace_file", name: "report.md" },
    { artifact_id: "report", name: "report.md", uri: "/api/download/report" },
    { artifact_id: "report", name: "report.md", uri: "/api/sessions/child/artifacts/other/download" },
  ]) {
    const results = fns.renderTaskResults({ agent_dag_artifacts: [artifact] });
    assert.doesNotMatch(results, /data-action="open-artifact-preview"/);
  }
});

test("late artifact content and comparison requests cannot overwrite a closed, reopened, or switched preview", async () => {
  for (const comparison of [false, true]) {
    for (const transition of ["close", "reopen", "switch-session"]) {
      for (const fails of [false, true]) {
        let settle;
        let renders = 0;
        const { fns, state } = createFilesHarness({
          request: () => new Promise((resolve, reject) => { settle = () => fails ? reject(new Error("late failure")) : resolve({}); }),
          render: () => { renders += 1; },
        });
        state.selectedSessionId = "parent";
        if (comparison) state.artifactPreview = { open: true, artifactId: "report", sessionId: "child", detail: { previous_artifact_id: "previous" } };
        const loading = comparison ? fns.loadArtifactComparison() : fns.openArtifactPreview("report");
        if (transition === "close") fns.closeArtifactPreview();
        else if (transition === "reopen") state.artifactPreview = { open: true, artifactId: "report", detail: { content: "New preview" } };
        else { state.selectedSessionId = "another-session"; state.artifactPreview = emptyArtifactPreview(); }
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
  }
});

test("a greeting without files does not show a phantom Files entry or open the rail", () => {
  const { fns, state } = createFilesHarness();
  const detail = { session: { session_id: "greeting" }, messages: [{ kind: "user_message", content: { text: "hi" } }] };
  state.ui.taskRailCollapsed = false;
  assert.equal(fns.renderTaskFilesHeaderEntry(detail), "");
  assert.equal(fns.taskRailIsVisible(detail), false);
  assert.match(readAppSource(), /renderTaskFilesHeaderEntry\(state\.workspaceDetail\)/);
});

test("background file and comparison loads stay with their original tab while another file is visible", async () => {
  let finishFirst;
  let renders = 0;
  const calls = [];
  const { fns, state } = createFilesHarness({
    render: () => { renders += 1; },
    request: url => {
      calls.push(url);
      if (url.endsWith('/first')) return new Promise(resolve => { finishFirst = resolve; });
      return Promise.resolve(url.endsWith('/compare') ? { diff: 'First file changes' } : { content: 'Second file' });
    },
  });
  state.selectedSessionId = 'parent';
  state.workspaceDetail = { session: { session_id: 'parent' } };
  const pending = fns.openArtifactPreview('first', 'changes');
  const first = state.artifactPreview;
  await fns.openArtifactPreview('second');
  const second = state.artifactPreview;
  const before = renders;
  finishFirst({ content: 'First file', previous_artifact_id: 'previous-first' });
  await pending;
  assert.equal(state.artifactPreview, second);
  assert.equal(second.detail.content, 'Second file');
  assert.equal(first.detail.content, 'First file');
  assert.equal(first.compare.diff, 'First file changes');
  assert.ok(calls.includes('/api/sessions/parent/artifacts/first/compare'));
  assert.equal(renders, before);
  await fns.openArtifactPreview('first', 'changes');
  assert.equal(state.artifactPreview, first);
  assert.equal(calls.length, 3, 'returning to a loaded tab must not refetch it');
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
      compactArtifactDiffLines,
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
        globals: { render, emptyArtifactPreview },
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
