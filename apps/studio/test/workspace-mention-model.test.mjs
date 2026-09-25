import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_WORKSPACE_MENTION_QUERY_LENGTH,
  appendWorkspaceMention,
  appendWorkspaceMentionText,
  createWorkspaceMentionComposer,
  filterWorkspaceMentionIndex,
  normalizeWorkspaceMentionPath,
  removeWorkspaceMention,
  serializeWorkspaceMentionComposer,
} from "../src/workspace-mention-model.js";

test("Workspace mentions retain text and @file chips as structured parts", () => {
  let composer = createWorkspaceMentionComposer();
  composer = appendWorkspaceMentionText(composer, "Please inspect ");
  composer = appendWorkspaceMention(composer, { relativePath: "资料/设计 文档.txt", name: "ignored" });
  composer = appendWorkspaceMentionText(composer, " before changing it.");

  assert.deepEqual(composer.parts, [
    { type: "text", text: "Please inspect " },
    { type: "workspace-file", relativePath: "资料/设计 文档.txt", label: "设计 文档.txt" },
    { type: "text", text: " before changing it." },
  ]);
  assert.deepEqual(serializeWorkspaceMentionComposer(composer), {
    parts: composer.parts,
    workspaceFiles: ["资料/设计 文档.txt"],
  });
});

test("Workspace mention filtering uses a supplied local index and supports spaces and CJK paths", () => {
  const entries = [
    { relativePath: "src/app.js" },
    { relativePath: "docs space/read me.md" },
    { relativePath: "资料/设计 文档.txt" },
    { relativePath: "/absolute/path.txt" },
  ];
  assert.deepEqual(filterWorkspaceMentionIndex(entries, "文"), [{
    type: "workspace-file",
    relativePath: "资料/设计 文档.txt",
    label: "设计 文档.txt",
  }]);
  assert.deepEqual(filterWorkspaceMentionIndex(entries, "read me"), [{
    type: "workspace-file",
    relativePath: "docs space/read me.md",
    label: "read me.md",
  }]);
});

test("Workspace mention paths reject absolute and traversal input and submission contains relative paths only", () => {
  assert.throws(() => normalizeWorkspaceMentionPath("C:\\Users\\name\\secret.txt"), { code: "workspace-mention-path-invalid" });
  assert.throws(() => normalizeWorkspaceMentionPath("../secret.txt"), { code: "workspace-mention-path-invalid" });
  assert.throws(() => normalizeWorkspaceMentionPath("folder//file.txt"), { code: "workspace-mention-path-invalid" });

  const composer = appendWorkspaceMention(createWorkspaceMentionComposer(), "src/app.js");
  const submitted = serializeWorkspaceMentionComposer(composer);
  assert.deepEqual(submitted.workspaceFiles, ["src/app.js"]);
  assert.equal(JSON.stringify(submitted).includes("C:\\"), false);
});

test("Workspace mention limits are explicit and chip removal is structural", () => {
  assert.throws(() => filterWorkspaceMentionIndex([], "x".repeat(MAX_WORKSPACE_MENTION_QUERY_LENGTH + 1)), {
    code: "workspace-mention-query-too-long",
  });
  const composer = appendWorkspaceMention(
    appendWorkspaceMention(createWorkspaceMentionComposer(), "src/app.js"),
    "docs/readme.md",
  );
  assert.deepEqual(removeWorkspaceMention(composer, "src/app.js").parts, [
    { type: "workspace-file", relativePath: "docs/readme.md", label: "readme.md" },
  ]);
});
