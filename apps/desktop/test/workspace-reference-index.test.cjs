const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  DEFAULT_WORKSPACE_REFERENCE_LIMITS,
  WorkspaceReferenceIndex,
  createWorkspaceReferenceIndex,
} = require("../src/workspace-reference-index.cjs");

async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-reference-index-"));
  await fs.promises.mkdir(path.join(root, "src", "nested"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "docs space"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "资料"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "node_modules", "dependency"), { recursive: true });
  await Promise.all([
    fs.promises.writeFile(path.join(root, "src", "nested", "app.js"), "export {};\n"),
    fs.promises.writeFile(path.join(root, "docs space", "read me.md"), "# Notes\n"),
    fs.promises.writeFile(path.join(root, "资料", "设计 文档.txt"), "内容\n"),
    fs.promises.writeFile(path.join(root, "archive.zip"), Buffer.from([0, 1, 2, 3])),
    fs.promises.writeFile(path.join(root, "node_modules", "dependency", "index.js"), "module.exports = {};\n"),
    fs.promises.writeFile(path.join(root, ".env"), "SECRET=value\n"),
  ]);
  return root;
}

test("reference index is capability-scoped and exposes only relative file data", async (t) => {
  const root = await fixture();
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const index = await createWorkspaceReferenceIndex({ capabilityId: "workspace-cap-1", workspaceRoot: root });
  const snapshot = index.snapshot();

  assert.equal(snapshot.capabilityId, "workspace-cap-1");
  assert.deepEqual(snapshot.entries.map((entry) => entry.relativePath), [
    "资料/设计 文档.txt",
    "docs space/read me.md",
    "src/nested/app.js",
  ]);
  assert.ok(snapshot.entries.every((entry) => !path.isAbsolute(entry.relativePath)));
  assert.equal(JSON.stringify(snapshot).includes(root), false);
  assert.throws(() => index.referenceFor("../outside.txt"), { code: "workspace-reference-path-invalid" });
  assert.throws(() => index.referenceFor(path.join(root, "src", "nested", "app.js")), /relative/u);
  assert.deepEqual(index.referenceFor("资料/设计 文档.txt"), {
    relativePath: "资料/设计 文档.txt",
    name: "设计 文档.txt",
    extension: ".txt",
  });
});

test("reference index searches the local snapshot with bounded query and result counts", async (t) => {
  const root = await fixture();
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const index = await WorkspaceReferenceIndex.create({
    capabilityId: "workspace-cap-2",
    workspaceRoot: root,
    limits: { maxResults: 1 },
  });

  assert.deepEqual(index.search("文"), [{
    relativePath: "资料/设计 文档.txt",
    name: "设计 文档.txt",
    extension: ".txt",
  }]);
  assert.equal(index.search("").length, 1);
  assert.throws(() => index.search("x".repeat(DEFAULT_WORKSPACE_REFERENCE_LIMITS.maxQueryLength + 1)), {
    code: "workspace-reference-query-too-long",
  });
});

test("reference index reports bounded partial scans and does not commit a cancelled refresh", async (t) => {
  const root = await fixture();
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  for (let index = 0; index < 4; index += 1) {
    await fs.promises.writeFile(path.join(root, `file-${index}.txt`), String(index));
  }
  const index = await WorkspaceReferenceIndex.create({
    capabilityId: "workspace-cap-3",
    workspaceRoot: root,
    limits: { maxFiles: 2, maxEntriesPerDirectory: 100 },
  });
  assert.equal(index.snapshot().build.truncated, true);
  assert.ok(index.snapshot().build.truncationReasons.includes("files"));
  const generation = index.snapshot().generation;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => index.refresh({ signal: controller.signal }), {
    code: "workspace-reference-cancelled",
  });
  assert.equal(index.snapshot().generation, generation);
});

test("reference index excludes sensitive paths and symlinks which resolve outside the Workspace", async (t) => {
  const root = await fixture();
  const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-reference-outside-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(outside, { recursive: true, force: true }));
  await fs.promises.writeFile(path.join(outside, "private.txt"), "outside\n");
  try {
    await fs.promises.symlink(outside, path.join(root, "outside-link"), "junction");
  } catch (error) {
    t.skip(`Link creation is unavailable: ${error.code || error.message}`);
    return;
  }

  const index = await createWorkspaceReferenceIndex({ capabilityId: "workspace-cap-4", workspaceRoot: root });
  const paths = index.entries().map((entry) => entry.relativePath);
  assert.equal(paths.some((item) => item.includes("outside-link") || item.includes("private.txt")), false);
  assert.equal(paths.includes(".env"), false);
});
