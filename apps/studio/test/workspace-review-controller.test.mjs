import assert from "node:assert/strict";
import test from "node:test";

import { createWorkspaceReviewController } from "../src/workspace-review-controller.js";
import {
  emptyWorkspaceReviewState,
  reconcileWorkspaceReview,
} from "../src/workspace-review-store.js";

function changeSet(id = "change-a", overrides = {}) {
  return {
    change_set_id: id,
    session_id: "session-a",
    status: "pending",
    source_root: "C:/project/demo",
    changes: [{
      relative_path: "outputs/report.xlsx",
      kind: "added",
      diff: { status: "binary", lines: [] },
    }],
    ...overrides,
  };
}

function createHarness(overrides = {}) {
  let workspaceChanges = [changeSet()];
  let review = reconcileWorkspaceReview(emptyWorkspaceReviewState(), workspaceChanges);
  let workspaceDetail = {
    session: { session_id: "session-a" },
    workspace_change_set: workspaceChanges[0],
  };
  let selectedSessionId = "session-a";
  let desktop = { workspace: null, projects: [], available: false };
  let desktopHost = null;
  let taskReviewOpen = false;
  let error = null;
  let notice = null;
  let renders = 0;
  const requests = [];
  const feedback = [];
  const actionLoading = new Map();
  const controller = createWorkspaceReviewController({
    getWorkspaceChanges: () => workspaceChanges,
    setWorkspaceChanges: (items) => { workspaceChanges = items; },
    getReview: () => review,
    setReview: (value) => { review = value; },
    getWorkspaceDetail: () => workspaceDetail,
    getSelectedSessionId: () => selectedSessionId,
    getDesktop: () => desktop,
    getDesktopHost: () => desktopHost,
    getTaskReviewOpen: () => taskReviewOpen,
    setTaskReviewOpen: (open) => { taskReviewOpen = open; },
    findArtifactResult: () => null,
    request: async (url, options) => {
      requests.push({ url, options });
      if (url === "/api/runtime/workspace-change-sets/change-a") return workspaceChanges[0];
      return {};
    },
    render: () => { renders += 1; },
    switchDesktopNav: () => {},
    loadInbox: async () => {},
    loadSecurityAdministration: async () => {},
    loadSessionWorkspace: async () => {},
    isActionLoading: (scope, id) => actionLoading.get(`${scope}:${id}`) === true,
    setActionLoading: (scope, id, loading) => { actionLoading.set(`${scope}:${id}`, loading); },
    feedbackSessionIdForChangeSet: (item, selectedId, detailId) => item.session_id || selectedId || detailId,
    pushStudioFeedback: (tone, message, options) => feedback.push({ tone, message, options }),
    setError: (value) => { error = value; },
    setNotice: (value) => { notice = value; },
    ...overrides,
  });
  return {
    controller,
    requests,
    feedback,
    actionLoading,
    get workspaceChanges() { return workspaceChanges; },
    set workspaceChanges(value) { workspaceChanges = value; },
    get review() { return review; },
    set review(value) { review = value; },
    get workspaceDetail() { return workspaceDetail; },
    set workspaceDetail(value) { workspaceDetail = value; },
    get selectedSessionId() { return selectedSessionId; },
    set selectedSessionId(value) { selectedSessionId = value; },
    get desktop() { return desktop; },
    set desktop(value) { desktop = value; },
    get desktopHost() { return desktopHost; },
    set desktopHost(value) { desktopHost = value; },
    get taskReviewOpen() { return taskReviewOpen; },
    get error() { return error; },
    get notice() { return notice; },
    get renders() { return renders; },
  };
}

test("Workspace review ignores stale Change Set detail responses", async () => {
  const pending = new Map();
  const harness = createHarness({
    request: (url) => new Promise((resolve) => pending.set(url, resolve)),
  });

  const first = harness.controller.openDiffPreview("change-a", "outputs/report.xlsx");
  const second = harness.controller.openDiffPreview("change-b", "src/current.js");
  pending.get("/api/runtime/workspace-change-sets/change-a")(changeSet("change-a"));
  await first;
  assert.equal(harness.review.preview.changeSetId, "change-b");
  assert.equal(harness.review.preview.loading, true);

  pending.get("/api/runtime/workspace-change-sets/change-b")(changeSet("change-b", {
    changes: [{ relative_path: "src/current.js", kind: "modified", diff: { status: "available", lines: [] } }],
  }));
  await second;
  assert.equal(harness.review.preview.changeSetId, "change-b");
  assert.equal(harness.review.preview.relativePath, "src/current.js");
  assert.equal(harness.review.preview.loading, false);
});

test("Workspace review deduplicates concurrent Artifact preview loads and caches XLSX details", async () => {
  let resolveArtifact;
  const artifactRequest = new Promise((resolve) => { resolveArtifact = resolve; });
  const harness = createHarness({
    findArtifactResult: () => ({ artifactId: "artifact-a" }),
    request: (url, options) => {
      harness.requests.push({ url, options });
      return artifactRequest;
    },
  });

  const first = harness.controller.loadArtifactPreview("change-a", "outputs/report.xlsx");
  const second = harness.controller.loadArtifactPreview("change-a", "outputs/report.xlsx");
  assert.equal(harness.requests.length, 1);
  resolveArtifact({ preview_kind: "table", table_preview: { columns: ["A"], rows: [["1"]] } });
  assert.equal(await first, await second);
  assert.equal(harness.review.artifactDetails["change-a:outputs/report.xlsx"].preview_kind, "table");
});

test("Workspace review prevents duplicate apply and sends a stable HTTP idempotency key", async () => {
  let resolveApply;
  const applyRequest = new Promise((resolve) => { resolveApply = resolve; });
  const harness = createHarness({
    request: (url, options) => {
      harness.requests.push({ url, options });
      if (url.endsWith("/apply")) return applyRequest;
      return Promise.resolve({});
    },
  });

  const first = harness.controller.resolve("apply");
  const second = harness.controller.resolve("apply");
  assert.equal(harness.requests.filter((item) => item.url.endsWith("/apply")).length, 1);
  const body = JSON.parse(harness.requests.find((item) => item.url.endsWith("/apply")).options.body);
  assert.equal(body.idempotency_key, "studio-workspace-change:change-a");
  resolveApply({});
  await Promise.all([first, second]);
  assert.equal(harness.actionLoading.get("workspace-change:change-a"), false);
  assert.equal(harness.review.selectedChangeSetId, "change-a");
  assert.match(harness.notice, /applied/i);
});

test("Workspace review unlocks after Desktop already-in-progress errors and can retry", async () => {
  let attempt = 0;
  const harness = createHarness();
  harness.desktop = { workspace: { capabilityId: "cap-a" }, projects: [], available: true };
  harness.desktopHost = {
    workspace: {
      applyChangeSet: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("This Workspace Change Set apply request is already in progress.");
        return {};
      },
    },
  };

  await harness.controller.resolve("apply");
  assert.match(harness.error, /already in progress/i);
  assert.equal(harness.actionLoading.get("workspace-change:change-a"), false);
  assert.equal(harness.feedback.at(-1).options.title, "Workspace review failed");

  await harness.controller.resolve("apply");
  assert.equal(attempt, 2);
  assert.equal(harness.actionLoading.get("workspace-change:change-a"), false);
  assert.match(harness.notice, /applied/i);
});

test("Workspace review closes transient preview state when switching Tasks", async () => {
  const harness = createHarness();
  await harness.controller.openDiffPreview("change-a", "outputs/report.xlsx");
  harness.controller.stageAction("reject");
  assert.equal(harness.review.preview.open, true);
  assert.equal(harness.review.confirmAction, "reject");

  harness.controller.resetForTaskSwitch();
  assert.equal(harness.review.preview.open, false);
  assert.equal(harness.review.confirmAction, "");
  assert.equal(harness.review.selectedChangeSetId, "change-a");
});
