import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const script = path.resolve("scripts/workspace-status-snapshot.mjs");
function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

test("workspace snapshot records the commit anchor and dirty paths", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-status-"));
  try {
    git(repo, ["init", "--quiet"]);
    git(repo, ["config", "user.email", "status@example.test"]);
    git(repo, ["config", "user.name", "Status Snapshot"]);
    fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "--quiet", "-m", "initial"]);
    fs.writeFileSync(path.join(repo, "tracked.txt"), "changed\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "new\n");

    const output = execFileSync(process.execPath, [script, "--repo", repo], { encoding: "utf8" });
    const snapshot = JSON.parse(output);
    assert.equal(snapshot.schema_version, 1);
    assert.equal(snapshot.branch, git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]).trim());
    assert.equal(snapshot.head, git(repo, ["rev-parse", "HEAD"]).trim());
    assert.equal(snapshot.changed_files, 2);
    assert.equal(snapshot.modified_files, 1);
    assert.equal(snapshot.untracked_files, 1);
    assert.equal(snapshot.clean, false);
    assert.deepEqual(snapshot.status_lines.sort(), [" M tracked.txt", "?? untracked.txt"]);
    git(repo, ["checkout", "--detach", "--quiet"]);
    const detached = JSON.parse(execFileSync(process.execPath, [script, "--repo", repo], { encoding: "utf8" }));
    assert.equal(detached.branch, null);
    assert.equal(detached.head, snapshot.head);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
