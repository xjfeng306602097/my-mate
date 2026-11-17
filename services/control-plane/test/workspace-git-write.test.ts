import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runWorkspaceGitWrite } from "../src/workspace-git-write.js";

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
