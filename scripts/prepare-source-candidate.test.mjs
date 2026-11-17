import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceBinding } from "./desktop-release-binding.mjs";

test("a source candidate preserves the original branch, partial index, edits and deletions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-source-candidate-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  const git = args => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    for (const name of ["prepare-source-candidate.mjs", "desktop-release-binding.mjs"]) fs.copyFileSync(path.resolve("scripts", name), path.join(root, "scripts", name));
    fs.writeFileSync(path.join(root, ".gitignore"), "output/\nnode_modules/\n");
    fs.writeFileSync(path.join(root, "edit.txt"), "original\n");
    fs.writeFileSync(path.join(root, "delete.txt"), "delete\n");
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "private-plan.md"), "Previously tracked private notes\n");
    const retiredFiles = ["config/.env.production", "__pycache__/worker.cpython-313.pyc"];
    for (const file of retiredFiles) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "synthetic local-only content\n");
    }
    git(["init", "--quiet"]); git(["config", "user.name", "Source Candidate Test"]); git(["config", "user.email", "test@example.invalid"]);
    git(["add", "."]); git(["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture"]);
    fs.writeFileSync(path.join(root, "edit.txt"), "staged\n"); git(["add", "edit.txt"]);
    fs.writeFileSync(path.join(root, "edit.txt"), "working edit\n");
    fs.writeFileSync(path.join(root, "new.txt"), "untracked source\n");
    fs.unlinkSync(path.join(root, "delete.txt"));
    fs.appendFileSync(path.join(root, ".gitignore"), "docs/\n");
    fs.appendFileSync(path.join(root, ".gitignore"), ".env.*\n__pycache__/\n");
    git(["rm", "--cached", "--", ...retiredFiles]);
    git(["rm", "--cached", "--", "docs/private-plan.md"]);
    fs.writeFileSync(path.join(root, "docs", "private-plan.md"), "Current local notes\n");
    fs.writeFileSync(path.join(root, "docs", "local-only.md"), "Untracked local notes\n");
    const before = sourceBinding(root), staged = git(["diff", "--cached"]), status = git(["status", "--porcelain"]);
    const report = JSON.parse(execFileSync(process.execPath, ["scripts/prepare-source-candidate.mjs"], { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
    assert.deepEqual(sourceBinding(root), before);
    assert.equal(git(["diff", "--cached"]), staged);
    assert.equal(git(["status", "--porcelain"]), status);
    assert.equal(report.candidate.dirty, false);
    assert.notEqual(report.candidate.commit, before.commit);
    assert.equal(fs.readFileSync(path.join(report.directory, "edit.txt"), "utf8"), "working edit\n");
    assert.equal(fs.readFileSync(path.join(report.directory, "new.txt"), "utf8"), "untracked source\n");
    assert.equal(fs.existsSync(path.join(report.directory, "delete.txt")), false);
    assert.equal(fs.existsSync(path.join(report.directory, "docs")), false, "old HEAD docs must not leak into candidates");
    for (const file of retiredFiles) {
      assert.equal(fs.existsSync(path.join(report.directory, file)), false, "untracked local files must not return from HEAD");
      assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "synthetic local-only content\n");
    }
    assert.equal(fs.readFileSync(path.join(root, "docs", "private-plan.md"), "utf8"), "Current local notes\n");
    assert.equal(fs.readFileSync(path.join(root, "docs", "local-only.md"), "utf8"), "Untracked local notes\n");
    git(["worktree", "remove", report.directory]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
