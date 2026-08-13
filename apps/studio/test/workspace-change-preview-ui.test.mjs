import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { taskResultPresentation } from "../src/task-workspace-model.js";
import {
  countWorkspaceChangeKinds,
  formatWorkspaceBytes,
  openWorkspaceChangeSets,
  selectWorkspaceChangeSet,
  selectWorkspaceFile,
  workspaceChangeKindSymbol,
  workspaceChangeTone,
} from "../src/workspace-change-diff-model.js";

test("an XLSX Change Set renders its artifact table instead of claiming Preview unavailable", () => {
  const { fns } = createAppRenderHarness({
    functions: ["renderWorkspaceDiff"],
    globals: { formatWorkspaceBytes },
    state: createStudioState(),
  });
  const html = fns.renderWorkspaceDiff({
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
  const state = createStudioState({
    actionLoading: {},
    inbox: {
      workspaceChanges: [changeSet],
      selectedWorkspaceChangeId: changeSet.change_set_id,
      selectedWorkspaceFile: changeSet.changes[0].relative_path,
      workspaceChangeArtifactDetails: {
        [detailKey]: {
          preview_kind: "table",
          table_preview: { columns: ["节气", "蔬菜"], rows: [["立春", "萝卜"]] },
        },
      },
      confirmWorkspaceChangeAction: "",
    },
    workspaceDetail: { session: { session_id: "session-1" }, workspace_change_set: changeSet },
    desktop: { available: false, projects: [], workspace: null },
  });
  const { fns } = createAppRenderHarness({
    functions: ["renderWorkspaceChangeReview"],
    globals: {
      countWorkspaceChangeKinds,
      formatWorkspaceBytes,
      openWorkspaceChangeSets,
      selectWorkspaceChangeSet,
      selectWorkspaceFile,
      taskResultPresentation,
      workspaceChangeKindSymbol,
      workspaceChangeTone,
    },
    state,
  });
  const html = fns.renderWorkspaceChangeReview();

  assert.match(html, /Save to workspace/);
  assert.match(html, /artifact-table-preview/);
  assert.match(html, /立春/);
  assert.match(html, /萝卜/);
  assert.ok(!html.includes("Preview unavailable"));
});
