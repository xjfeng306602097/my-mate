import assert from "node:assert/strict";
import test from "node:test";

import { emptyWorkspaceReviewState } from "../src/workspace-review-store.js";
import { createWorkspaceReviewView } from "../src/workspace-review-view.js";

function renderArtifactTablePreview(table) {
  return `<div class="artifact-table-preview">${table.columns.join("")} ${table.rows.flat().join(" ")}</div>`;
}

function createView() {
  return createWorkspaceReviewView({
    renderArtifactTablePreview,
    isActionLoading: () => false,
  });
}

test("an XLSX Change Set renders its artifact table instead of claiming Preview unavailable", () => {
  const html = createView().renderWorkspaceDiff({
    relative_path: "outputs/solar-terms.xlsx",
    kind: "added",
    before_size_bytes: null,
    after_size_bytes: 5087,
    diff: { status: "binary", lines: [] },
  }, {
    preview_kind: "table",
    table_preview: {
      columns: ["节气", "蔬菜"],
      rows: [["立春", "萝卜"]],
    },
  });

  assert.match(html, /artifact-table-preview/);
  assert.match(html, /立春/);
  assert.match(html, /萝卜/);
  assert.ok(!html.includes("Preview unavailable"));
  assert.ok(!html.includes("Binary file preview is unavailable"));
});

test("the final workspace review renders the cached XLSX Artifact table", () => {
  const changeSet = {
    change_set_id: "generated-xlsx",
    origin: "artifact",
    status: "pending",
    source_root: "C:/project/demo",
    session_id: "session-1",
    changes: [{
      relative_path: "outputs/solar-terms.xlsx",
      kind: "added",
      after_size_bytes: 5087,
      diff: { status: "binary", lines: [] },
    }],
  };
  const detailKey = "generated-xlsx:outputs/solar-terms.xlsx";
  const review = {
    ...emptyWorkspaceReviewState(),
    selectedChangeSetId: changeSet.change_set_id,
    selectedFile: changeSet.changes[0].relative_path,
    artifactDetails: {
      [detailKey]: {
        preview_kind: "table",
        table_preview: { columns: ["节气", "蔬菜"], rows: [["立春", "萝卜"]] },
      },
    },
  };
  const html = createView().renderWorkspaceChangeReview({
    workspaceChanges: [changeSet],
    review,
    workspaceDetail: { session: { session_id: "session-1" }, workspace_change_set: changeSet },
    desktop: { available: false, projects: [], workspace: null },
  });

  assert.match(html, /Save to workspace/);
  assert.match(html, /artifact-table-preview/);
  assert.match(html, /立春/);
  assert.match(html, /萝卜/);
  assert.ok(!html.includes("Preview unavailable"));
});

test("the Workspace Diff modal keeps review actions and the selected file contract", () => {
  const html = createView().renderWorkspaceDiffPreviewModal({
    open: true,
    loading: false,
    error: null,
    changeSetId: "change-a",
    relativePath: "src/app.js",
    detail: {
      change_set_id: "change-a",
      status: "pending",
      changes: [{
        relative_path: "src/app.js",
        kind: "modified",
        diff: { status: "available", lines: [{ kind: "added", new_line: 1, text: "const ready = true;" }] },
      }],
    },
    artifactDetails: {},
  });

  assert.match(html, /aria-label="Workspace Diff preview"/);
  assert.match(html, /data-action="select-workspace-diff-preview-file"/);
  assert.match(html, /data-action="review-task-workspace-change"/);
  assert.match(html.replace(/<[^>]+>/gu, ""), /const ready = true;/);
});
