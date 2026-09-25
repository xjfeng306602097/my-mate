import assert from "node:assert/strict";
import test from "node:test";

import {
  cacheWorkspaceReviewArtifact,
  closeWorkspaceReviewPreview,
  completeWorkspaceReviewPreview,
  emptyWorkspaceReviewState,
  failWorkspaceReviewPreview,
  openWorkspaceReviewPreview,
  reconcileWorkspaceReview,
  selectWorkspaceReviewChangeSet,
  selectWorkspaceReviewFile,
  workspaceChangeArtifactPreviewKey,
  workspaceChangesForReview,
  workspaceReviewPreviewIdentity,
} from "../src/workspace-review-store.js";

const changeSets = [
  {
    change_set_id: "change-a",
    status: "pending",
    changes: [
      { relative_path: "src/a.js" },
      { relative_path: "src/b.js" },
    ],
  },
  {
    change_set_id: "change-b",
    status: "applied",
    changes: [{ relative_path: "src/c.js" }],
  },
];

test("Workspace review reconciles Change Set and file selection without losing an applied selection", () => {
  let review = reconcileWorkspaceReview(emptyWorkspaceReviewState(), changeSets);
  assert.equal(review.selectedChangeSetId, "change-a");
  assert.equal(review.selectedFile, "src/a.js");

  review = selectWorkspaceReviewFile(review, changeSets, "src/b.js");
  assert.equal(review.selectedFile, "src/b.js");

  review = selectWorkspaceReviewChangeSet(review, changeSets, "change-b");
  assert.equal(review.selectedChangeSetId, "change-b");
  assert.equal(review.selectedFile, "src/c.js");
  assert.deepEqual(
    workspaceChangesForReview(changeSets, "change-b").map((item) => item.change_set_id),
    ["change-b", "change-a"],
  );
});

test("Workspace review preview ignores stale detail completion and failure", () => {
  const first = openWorkspaceReviewPreview(emptyWorkspaceReviewState(), "change-a", "src/a.js");
  const firstIdentity = workspaceReviewPreviewIdentity(first);
  const second = openWorkspaceReviewPreview(first, "change-b", "src/c.js");

  assert.equal(completeWorkspaceReviewPreview(second, firstIdentity, changeSets[0]), second);
  assert.equal(failWorkspaceReviewPreview(second, firstIdentity, "stale"), second);

  const secondIdentity = workspaceReviewPreviewIdentity(second);
  const ready = completeWorkspaceReviewPreview(second, secondIdentity, changeSets[1]);
  assert.equal(ready.preview.loading, false);
  assert.equal(ready.preview.relativePath, "src/c.js");
  assert.equal(ready.preview.detail.change_set_id, "change-b");

  const closed = closeWorkspaceReviewPreview(ready);
  assert.equal(closed.preview.open, false);
  assert.ok(closed.preview.requestId > ready.preview.requestId);
  assert.equal(completeWorkspaceReviewPreview(closed, secondIdentity, changeSets[1]), closed);
});

test("Workspace review owns the artifact preview cache by Change Set and relative path", () => {
  const key = workspaceChangeArtifactPreviewKey("change-a", "outputs/report.xlsx");
  const detail = { preview_kind: "table", table_preview: { columns: ["A"], rows: [["1"]] } };
  const review = cacheWorkspaceReviewArtifact(
    emptyWorkspaceReviewState(),
    "change-a",
    "outputs/report.xlsx",
    detail,
  );
  assert.equal(review.artifactDetails[key], detail);
});
