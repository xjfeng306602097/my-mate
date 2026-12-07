import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runWorkspaceGitWrite } from "../src/workspace-git-write.js";
import { withReviewedTaskWorktree } from "../src/task-pull-request.js";
import type { RuntimeWorkspaceChangeSet } from "../src/runtime/workspace-change-set.js";

const gitAvailable = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const trusted = { NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "trusted-local" } as NodeJS.ProcessEnv;
const out = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();

function repo(withIdentity: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-gitw-"));
  out(root, "init", "-q");
  if (withIdentity) { out(root, "config", "user.name", "Repo Dev"); out(root, "config", "user.email", "dev@example.com"); }
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  return root;
}

test("task worktrees isolate parallel reviews and roll back an invalid publication", { skip: !gitAvailable }, async () => {
  const source = repo(true);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-review-"));
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  try {
    out(source, "add", "a.txt");
    out(source, "commit", "-qm", "base");
    const base = out(source, "rev-parse", "HEAD");
    const reviewed = (id: string, text: string, reviewedText = text): RuntimeWorkspaceChangeSet => {
      const sandbox = path.join(scratch, id);
      fs.mkdirSync(sandbox);
      fs.writeFileSync(path.join(sandbox, "a.txt"), text);
      return { schema_version: 1, change_set_id: id, run_id: id, node_run_id: id, job_id: id, source_root: source, sandbox_root: sandbox,
        status: "pending", blocked_reason: null, created_at: new Date().toISOString(), resolved_at: null, resolved_by: null, resolution_comment: null,
        changes: [{ relative_path: "a.txt", kind: "modified", before_sha256: hash("one\n"), after_sha256: hash(reviewedText),
          before_size_bytes: 4, after_size_bytes: Buffer.byteLength(reviewedText), mode: null, diff: { status: "available", truncated: false, lines: [] } }] };
    };
    const results = await Promise.allSettled(["alpha\n", "beta\n"].map(text =>
      withReviewedTaskWorktree(reviewed(text.trim(), text), base, async worktree => ({
        worktree, actual: fs.readFileSync(path.join(worktree, "a.txt"), "utf8"),
      }))));
    const [first, second] = results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    assert.notEqual(first!.worktree, second!.worktree);
    assert.deepEqual([first!.actual, second!.actual], ["alpha\n", "beta\n"]);
    await assert.rejects(withReviewedTaskWorktree(reviewed("changed", "mismatch\n", "reviewed\n"), base,
      async () => assert.fail("mismatched content reached publication")), /reviewed bytes/u);
    assert.equal(out(source, "status", "--porcelain"), "");
    assert.equal(out(source, "rev-parse", "HEAD"), base);
    assert.equal(out(source, "worktree", "list", "--porcelain").split(/^worktree /mu).length - 1, 1);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    fs.rmSync(source, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});

test("commit stages listed paths, refuses empty commits, uses fixed author without config", { skip: !gitAvailable }, async () => {
  const root = repo(false);
  try {
    await assert.rejects(runWorkspaceGitWrite({ root, tool: "workspace_git_commit", args: { message: "m" }, paths: [], env: trusted }), /Nothing to commit/u);
    const result = await runWorkspaceGitWrite({ root, tool: "workspace_git_commit", args: { message: "first" }, paths: ["a.txt"], env: trusted });
    assert.equal(result.ok, true);
    assert.equal(out(root, "log", "-1", "--format=%an <%ae>|%s"), "My Mate <noreply@local>|first");
    await assert.rejects(runWorkspaceGitWrite({ root, tool: "workspace_git_commit", args: { message: "again" }, paths: ["a.txt"], env: trusted }), /Nothing to commit/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("commit honours repo-local identity and does not run repo hooks", { skip: !gitAvailable }, async () => {
  const root = repo(true);
  try {
    const hook = path.join(root, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${root.replaceAll("\\", "/")}/hook-ran"\nexit 1\n`, { mode: 0o755 });
    await runWorkspaceGitWrite({ root, tool: "workspace_git_commit", args: { message: "x" }, paths: ["a.txt"], env: trusted });
    assert.equal(out(root, "log", "-1", "--format=%an"), "Repo Dev");
    assert.equal(fs.existsSync(path.join(root, "hook-ran")), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("branch create/switch, invalid names rejected; stash push/list/pop", { skip: !gitAvailable }, async () => {
  const root = repo(true);
  try {
    await runWorkspaceGitWrite({ root, tool: "workspace_git_commit", args: { message: "base" }, paths: ["a.txt"], env: trusted });
    const base = out(root, "rev-parse", "--abbrev-ref", "HEAD");
    await runWorkspaceGitWrite({ root, tool: "workspace_git_branch", args: { action: "create", name: "feature/x" }, paths: [], env: trusted });
    assert.equal(out(root, "rev-parse", "--abbrev-ref", "HEAD"), "feature/x");
    await runWorkspaceGitWrite({ root, tool: "workspace_git_branch", args: { action: "switch", name: base }, paths: [], env: trusted });
    for (const name of ["-D", "a..b", "x.lock"]) {
      await assert.rejects(runWorkspaceGitWrite({ root, tool: "workspace_git_branch", args: { action: "create", name }, paths: [], env: trusted }), /branch name/u);
    }
    fs.writeFileSync(path.join(root, "a.txt"), "two\n");
    const pushed = await runWorkspaceGitWrite({ root, tool: "workspace_git_stash", args: { action: "push", message: "wip" }, paths: [], env: trusted });
    assert.equal(pushed.stashed, true);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "one\n");
    const listed = await runWorkspaceGitWrite({ root, tool: "workspace_git_stash", args: { action: "list" }, paths: [], env: trusted });
    assert.equal((listed.stashes as string[]).length, 1);
    await runWorkspaceGitWrite({ root, tool: "workspace_git_stash", args: { action: "pop" }, paths: [], env: trusted });
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "two\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
