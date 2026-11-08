import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorkboardPage,
  filterWorkboardFileDeliverables,
  mergeArtifactWorkspaceItems,
  mergeWorkspaceChangeSetHistory,
  sessionArtifactReference,
} from "../src/workboard-files-model.js";

const files = Array.from({ length: 24 }, (_, index) => ({
  title: `src/file-${index + 1}.ts`,
  detail: index % 2 ? "Modified" : "Generated output",
  mimeType: "text/typescript",
}));

test("session artifacts retain their owner from a local download route", () => {
  assert.deepEqual(sessionArtifactReference("/api/sessions/child/artifacts/report/download"), { sessionId: "child", artifactId: "report" });
  assert.deepEqual(sessionArtifactReference("/api/sessions/child%20session/artifacts/report%20file/download?version=1"), { sessionId: "child session", artifactId: "report file" });
  for (const uri of [undefined, "", "workspace:report.md", "/api/download/report", "/api/runs/run/artifacts/report/download", "https://example.com/api/sessions/child/artifacts/report/download", "//example.com/api/sessions/child/artifacts/report/download", "/api/sessions/%ZZ/artifacts/report/download"]) {
    assert.equal(sessionArtifactReference(uri), null);
  }
});

test("Workboard files are capped at ten rows and page bounds are clamped", () => {
  assert.deepEqual(buildWorkboardPage(files, "", 1).items.map((item) => item.title), files.slice(0, 10).map((item) => item.title));
  assert.equal(buildWorkboardPage(files, "", 2).items.length, 10);
  assert.equal(buildWorkboardPage(files, "", 99).page, 3);
  assert.equal(buildWorkboardPage(files, "", 99).items.length, 4);
});

test("Workboard search matches names and metadata before pagination", () => {
  const result = buildWorkboardPage(files, "generated output", 2);
  assert.equal(result.filteredCount, 12);
  assert.equal(result.page, 2);
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every((item) => item.detail === "Generated output"));
});

test("Workboard excludes runtime narrative cards from the file list", () => {
  const files = filterWorkboardFileDeliverables([
    { title: "Runtime handoff", source: "runtime", status: "returned" },
    { title: "requested.xlsx", source: "artifact", status: "requested" },
    { title: "review.xlsx", artifactId: "artifact-review", status: "waiting_human" },
    { title: "report.md", source: "artifact", uri: "/api/artifacts/report/download" },
    { title: "result.pdf", artifactId: "artifact-pdf", mimeType: "application/pdf" },
  ]);
  assert.deepEqual(files.map((item) => item.title), ["review.xlsx", "report.md", "result.pdf"]);
});

test("Workboard keeps earlier files when a later Change Set modifies only one path", () => {
  const merged = mergeWorkspaceChangeSetHistory([
    {
      change_set_id: "first",
      status: "applied",
      created_at: "2026-07-22T00:00:00.000Z",
      changes: [
        { relative_path: "index.html", kind: "added" },
        { relative_path: "src/game.js", kind: "added" },
      ],
    },
    {
      change_set_id: "second",
      status: "applied",
      created_at: "2026-07-22T00:01:00.000Z",
      changes: [{ relative_path: "src/game.js", kind: "modified" }],
    },
  ]);
  assert.deepEqual(merged.map((item) => [item.change.relative_path, item.change.kind, item.changeSet.change_set_id]), [
    ["index.html", "added", "first"],
    ["src/game.js", "modified", "second"],
  ]);
});

test("Workboard accepts the server-side final Workspace file projection", () => {
  const merged = mergeWorkspaceChangeSetHistory([], null, [
    {
      relative_path: "index.html",
      kind: "added",
      status: "applied",
      change_set_id: "projection-1",
      source_root: "C:/workspace",
      added_lines: 4,
      deleted_lines: 0,
    },
    {
      relative_path: "src/app.js",
      kind: "modified",
      status: "pending",
      change_set_id: "projection-2",
      source_root: "C:/workspace",
      added_lines: 2,
      deleted_lines: 1,
    },
  ]);
  assert.deepEqual(merged.map((entry) => entry.change.relative_path), ["index.html", "src/app.js"]);
  assert.equal(merged[1].changeSet.status, "pending");
});

test("Workboard merges a generated artifact with its Workspace publication state", () => {
  const artifacts = [{
    kind: "artifact",
    title: "solar-terms.pdf",
    artifactId: "artifact-pdf",
    uri: "/api/artifacts/artifact-pdf/download",
    mimeType: "application/pdf",
  }];
  const workspace = [{
    kind: "workspace-change",
    title: "outputs/solar-terms.pdf",
    relativePath: "outputs/solar-terms.pdf",
    origin: "artifact",
    changeSetId: "change-set-pdf",
    changeSetStatus: "applied",
  }];
  const merged = mergeArtifactWorkspaceItems(artifacts, workspace);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, "artifact-workspace");
  assert.equal(merged[0].artifactId, "artifact-pdf");
  assert.equal(merged[0].changeSetId, "change-set-pdf");
});

test("Workboard counts DOCX and PDF once while retaining source-code changes", () => {
  const artifacts = [
    { title: "solar-terms.docx", artifactId: "artifact-docx" },
    { title: "solar-terms.pdf", artifactId: "artifact-pdf" },
  ];
  const workspace = [
    { title: "outputs/solar-terms.docx", relativePath: "outputs/solar-terms.docx", origin: "artifact" },
    { title: "outputs/solar-terms.pdf", relativePath: "outputs/solar-terms.pdf", origin: "artifact" },
    { title: "src/app.ts", relativePath: "src/app.ts", origin: "conversation" },
  ];
  const merged = mergeArtifactWorkspaceItems(artifacts, workspace);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((item) => item.title), ["solar-terms.docx", "solar-terms.pdf", "src/app.ts"]);
});

test("conversation outputs merge only with their explicit Change Set and full relative path", () => {
  const artifact = { title: "report.md", artifactId: "report", uri: "/api/report/download" };
  const workspace = [
    { title: "draft/report.md", relativePath: "draft/report.md", origin: "conversation", changeSetId: "other" },
    { title: "final/report.md", relativePath: "final/report.md", origin: "conversation", changeSetId: "source" },
  ];
  const detail = { messages: [{ kind: "artifact_card", content: { artifact_id: "report", pending_change_set_id: "source", pending_relative_path: "final/report.md" } }] };
  const merged = mergeArtifactWorkspaceItems([artifact], workspace, detail);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].artifactId, undefined);
  assert.equal(merged[1].artifactId, "report");
  assert.equal(merged[1].uri, "/api/report/download");
  assert.equal(mergeArtifactWorkspaceItems([artifact], workspace).length, 3);
  assert.equal(mergeArtifactWorkspaceItems([artifact], [{ ...workspace[1], changeSetId: "other", origin: "artifact" }], detail).length, 2);
  assert.equal(mergeArtifactWorkspaceItems([artifact], [{ ...workspace[1], relativePath: "draft/report.md" }], detail).length, 2);
  const attachmentDetail = { attachments: [{ attachment_id: "report", metadata: detail.messages[0].content }] };
  assert.equal(mergeArtifactWorkspaceItems([artifact], workspace, attachmentDetail).length, 2);
  const published = { attachment_id: "report", metadata: { publication_status: "published", pending_change_set_id: null, pending_relative_path: null, applied_change_set_id: "source", published_relative_path: "final/report.md" } };
  assert.equal(mergeArtifactWorkspaceItems([artifact], workspace, { attachments: [published] }).length, 2);
  assert.equal(mergeArtifactWorkspaceItems([artifact], workspace, { messages: [{ kind: "artifact_card", content: { ...published.metadata, artifact_id: "report" } }] }).length, 2);
});
