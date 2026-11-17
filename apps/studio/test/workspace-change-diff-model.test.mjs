import assert from "node:assert/strict";
import test from "node:test";
import {
  canPreviewWorkspaceText,
  workspaceChangeTextSnapshot,
  countWorkspaceChangeKinds,
  formatWorkspaceBytes,
  mergeWorkspaceChangeSet,
  mergeWorkspaceChangeSets,
  openWorkspaceChangeSets,
  reconcileWorkspaceChangeSelection,
  selectWorkspaceChangeSet,
  selectWorkspaceFile,
  workspaceChangeKindSymbol,
  workspaceChangeTone,
} from "../src/workspace-change-diff-model.js";

test("generated text snapshots reject incomplete diffs instead of showing partial results as complete", () => {
  const change = { kind: "added", relative_path: "report.md", diff: { status: "available", truncated: false, lines: [{ kind: "added", new_line: 1, text: "# Report" }] } };
  assert.equal(canPreviewWorkspaceText(change), true);
  assert.equal(workspaceChangeTextSnapshot(change), "# Report");
  assert.equal(workspaceChangeTextSnapshot({ ...change, kind: "modified" }), null);
  assert.equal(workspaceChangeTextSnapshot({ ...change, relative_path: "report.pdf" }), null);
  for (const diff of [
    { ...change.diff, truncated: true },
    { ...change.diff, status: "binary" },
    { ...change.diff, status: "too_large" },
    { ...change.diff, lines: [{ kind: "added", new_line: 2, text: "Missing first line" }] },
    { ...change.diff, lines: [{ kind: "skip", text: "omitted" }] },
  ]) assert.equal(workspaceChangeTextSnapshot({ ...change, diff }), null);
});

const pending = {
  change_set_id: "pending-1",
  status: "pending",
  changes: [
    { relative_path: "src/add.js", kind: "added" },
    { relative_path: "src/edit.js", kind: "modified" },
    { relative_path: "src/remove.js", kind: "deleted" },
  ],
};

test("workspace change diff model defaults to actionable sets but preserves a selected history item", () => {
  const items = [
    { change_set_id: "applied-1", status: "applied", changes: [] },
    pending,
    { change_set_id: "blocked-1", status: "blocked", changes: [] },
  ];
  assert.deepEqual(openWorkspaceChangeSets(items).map((item) => item.change_set_id), ["pending-1", "blocked-1"]);
  assert.equal(selectWorkspaceChangeSet(items, "blocked-1")?.change_set_id, "blocked-1");
  assert.equal(selectWorkspaceChangeSet(items, "applied-1")?.change_set_id, "applied-1");
  assert.equal(selectWorkspaceChangeSet(items, "missing")?.change_set_id, "pending-1");
  assert.equal(selectWorkspaceFile(pending, "src/edit.js")?.kind, "modified");
  assert.equal(selectWorkspaceFile(pending, "missing")?.relative_path, "src/add.js");
});

test("workspace change diff model summarizes status, kinds, and sizes", () => {
  assert.deepEqual(countWorkspaceChangeKinds(pending), { added: 1, modified: 1, deleted: 1 });
  assert.equal(workspaceChangeTone("blocked"), "danger");
  assert.equal(workspaceChangeTone("pending"), "warn");
  assert.equal(workspaceChangeKindSymbol("added"), "+");
  assert.equal(workspaceChangeKindSymbol("deleted"), "-");
  assert.equal(formatWorkspaceBytes(1536), "1.5 KB");
});

test("workspace change refresh preserves inline evidence omitted by a summary projection", () => {
  const full = {
    change_set_id: "change-1",
    status: "pending",
    run_id: "run-1",
    node_run_id: "node-1",
    changes: [{
      relative_path: "src/app.js",
      kind: "modified",
      diff: { status: "available", lines: [{ kind: "added", text: "new" }] },
    }],
  };
  const summary = {
    change_set_id: "change-1",
    status: "applied",
    changes: [{ relative_path: "src/app.js", kind: "modified" }],
  };
  const merged = mergeWorkspaceChangeSet(full, summary);
  assert.equal(merged.status, "applied");
  assert.equal(merged.run_id, "run-1");
  assert.equal(merged.node_run_id, "node-1");
  assert.equal(merged.changes[0].diff.status, "available");
  assert.deepEqual(mergeWorkspaceChangeSets([full], [summary]), [merged]);
});

test("workspace change selection resets the file when the selected set changes", () => {
  const next = {
    change_set_id: "change-2",
    status: "pending",
    changes: [
      { relative_path: "README.md", kind: "added" },
      { relative_path: "src/app.js", kind: "added" },
    ],
  };
  assert.deepEqual(
    reconcileWorkspaceChangeSelection([next], {
      changeSetId: "missing-change",
      relativePath: "src/app.js",
    }),
    { changeSetId: "change-2", relativePath: "README.md" },
  );
  assert.deepEqual(
    reconcileWorkspaceChangeSelection([next], {
      changeSetId: "change-2",
      relativePath: "src/app.js",
    }),
    { changeSetId: "change-2", relativePath: "src/app.js" },
  );
});
