import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createWorkspaceWorktree,
  defaultManagedWorktreeRoot,
  inspectWorkspaceWorktree,
  listWorkspaceWorktrees,
  parseGitWorktreePorcelain,
  pruneWorkspaceWorktrees,
  removeWorkspaceWorktree,
  runWorkspaceGitWorktree,
  type WorktreeEntry,
} from "../src/workspace-git-worktree.js";
import { WorkspaceGitError } from "../src/workspace-git.js";

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const trusted: NodeJS.ProcessEnv = {
  NODE_ENV: "development",
  MY_MATE_EXECUTION_PROFILE: "trusted-local",
};

function runGit(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function createTempRepo(): { repoRoot: string; managedRoot: string; cleanup: () => void } {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-wt-repo-"));
  const managedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-wt-managed-"));
  runGit(repoRoot, "init", "-q");
  runGit(repoRoot, "config", "user.name", "Worktree Test");
  runGit(repoRoot, "config", "user.email", "worktree@example.com");
  runGit(repoRoot, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repoRoot, "app.txt"), "line 1\nline 2\nline 3\n", "utf8");
  runGit(repoRoot, "add", "app.txt");
  runGit(repoRoot, "commit", "-q", "-m", "initial commit");
  return {
    repoRoot,
    managedRoot,
    cleanup: () => {
      fs.rmSync(managedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      fs.rmSync(repoRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    },
  };
}

test("defaultManagedWorktreeRoot is deterministic and isolated outside the repo", () => {
  const repoA = path.join(os.tmpdir(), "sample-repo-alpha");
  const repoB = path.join(os.tmpdir(), "sample-repo-beta");
  const rootA1 = defaultManagedWorktreeRoot(repoA);
  const rootA2 = defaultManagedWorktreeRoot(repoA);
  const rootB = defaultManagedWorktreeRoot(repoB);

  assert.equal(rootA1, rootA2);
  assert.notEqual(rootA1, rootB);
  assert.ok(rootA1.includes("my-mate-worktrees"));
  assert.equal(path.relative(repoA, rootA1).startsWith(".."), true);
});

test("parseGitWorktreePorcelain parses main, managed, detached, bare, locked, and prunable entries", () => {
  const managedRoot = path.join(os.tmpdir(), "my-mate-porcelain-managed");
  const mainPath = path.join(os.tmpdir(), "my-mate-porcelain-main");
  const managedPath = path.join(managedRoot, "task-a");
  const detachedPath = path.join(managedRoot, "detached-b");
  const barePath = path.join(os.tmpdir(), "my-mate-porcelain-bare");

  const porcelain = [
    `worktree ${mainPath.replaceAll("\\", "/")}`,
    "HEAD 1111111111111111111111111111111111111111",
    "branch refs/heads/main",
    "",
    `worktree ${managedPath.replaceAll("\\", "/")}`,
    "HEAD 2222222222222222222222222222222222222222",
    "branch refs/heads/mymate/task-a",
    "locked reason text",
    "",
    `worktree ${detachedPath.replaceAll("\\", "/")}`,
    "HEAD 3333333333333333333333333333333333333333",
    "detached",
    "prunable gitdir file points to non-existent location",
    "",
    `worktree ${barePath.replaceAll("\\", "/")}`,
    "bare",
    "",
  ].join("\n");

  const entries = parseGitWorktreePorcelain(porcelain, managedRoot);
  assert.equal(entries.length, 4);

  assert.equal(entries[0]?.branch, "main");
  assert.equal(entries[0]?.managed, false);
  assert.equal(entries[0]?.detached, false);

  assert.equal(entries[1]?.branch, "mymate/task-a");
  assert.equal(entries[1]?.managed, true);
  assert.equal(entries[1]?.locked, true);
  assert.equal(entries[1]?.prunable, false);

  assert.equal(entries[2]?.branch, null);
  assert.equal(entries[2]?.detached, true);
  assert.equal(entries[2]?.prunable, true);
  assert.equal(entries[2]?.managed, true);

  assert.equal(entries[3]?.bare, true);
  assert.equal(entries[3]?.branch, null);
  assert.equal(entries[3]?.managed, false);
});

test(
  "createWorkspaceWorktree isolates edits from main repo, reports dirty status, and marks managed entries",
  { skip: !gitAvailable },
  async () => {
    const { repoRoot, managedRoot, cleanup } = createTempRepo();
    try {
      const mainBranchBefore = runGit(repoRoot, "rev-parse", "--abbrev-ref", "HEAD");
      const mainHeadBefore = runGit(repoRoot, "rev-parse", "HEAD");

      const created = await createWorkspaceWorktree({
        repoRoot,
        name: "feature-iso",
        managedRoot,
        env: trusted,
      });

      assert.equal(created.ok, true);
      assert.equal(created.command, "create");
      assert.equal(created.branch, "mymate/feature-iso");
      assert.equal(created.base_ref, "HEAD");
      assert.equal(created.head, mainHeadBefore);
      assert.equal(fs.existsSync(created.worktree_path), true);

      // Main repo remains completely untouched on its original branch and HEAD.
      assert.equal(runGit(repoRoot, "rev-parse", "--abbrev-ref", "HEAD"), mainBranchBefore);
      assert.equal(runGit(repoRoot, "rev-parse", "HEAD"), mainHeadBefore);
      assert.equal(runGit(repoRoot, "status", "--porcelain"), "");

      // Listing marks main repo unmanaged and isolated worktree managed.
      const listed = await listWorkspaceWorktrees(repoRoot, { managedRoot, env: trusted });
      assert.equal(listed.length, 2);
      const mainEntry = listed.find((entry) => entry.branch === mainBranchBefore);
      const managedEntry = listed.find((entry) => entry.branch === "mymate/feature-iso");
      assert.ok(mainEntry);
      assert.ok(managedEntry);
      assert.equal(mainEntry.managed, false);
      assert.equal(managedEntry.managed, true);

      // Initially clean status inside isolated worktree.
      const cleanStatus = await inspectWorkspaceWorktree({
        repoRoot,
        worktreePath: created.worktree_path,
        managedRoot,
        env: trusted,
      });
      assert.equal(cleanStatus.ok, true);
      assert.equal(cleanStatus.branch, "mymate/feature-iso");
      assert.equal(cleanStatus.dirty, false);
      assert.deepEqual(cleanStatus.changed_files, []);

      // Edit tracked file and add untracked file inside isolated worktree only.
      fs.writeFileSync(path.join(created.worktree_path, "app.txt"), "line 1\nMODIFIED\nline 3\n", "utf8");
      fs.writeFileSync(path.join(created.worktree_path, "notes.txt"), "scratch\n", "utf8");

      // Main repo git status remains completely clean.
      assert.equal(runGit(repoRoot, "status", "--porcelain"), "");
      assert.equal(fs.readFileSync(path.join(repoRoot, "app.txt"), "utf8"), "line 1\nline 2\nline 3\n");

      // Isolated worktree status reports dirty + changed files + diff stat.
      const dirtyStatus = await inspectWorkspaceWorktree({
        repoRoot,
        worktreePath: created.worktree_path,
        managedRoot,
        env: trusted,
      });
      assert.equal(dirtyStatus.dirty, true);
      assert.deepEqual(
        dirtyStatus.changed_files.map((item) => [item.status, item.path]).sort(),
        [
          [" M", "app.txt"],
          ["??", "notes.txt"],
        ],
      );
      assert.match(dirtyStatus.diff_stat, /app\.txt/u);

      // Clean up via forced remove so git metadata stays tidy before temp dir cleanup.
      await removeWorkspaceWorktree({
        repoRoot,
        worktreePath: created.worktree_path,
        force: true,
        deleteBranch: true,
        managedRoot,
        env: trusted,
      });
    } finally {
      cleanup();
    }
  },
);

test(
  "removeWorkspaceWorktree enforces managedRoot boundary and dirty protection unless force=true",
  { skip: !gitAvailable },
  async () => {
    const { repoRoot, managedRoot, cleanup } = createTempRepo();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-wt-outside-"));
    try {
      // Refuse removing main repository worktree, even with force=true.
      await assert.rejects(
        removeWorkspaceWorktree({
          repoRoot,
          worktreePath: repoRoot,
          force: true,
          managedRoot,
          env: trusted,
        }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "worktree_outside_managed_root",
      );

      // Refuse removing arbitrary paths outside managedRoot.
      await assert.rejects(
        removeWorkspaceWorktree({
          repoRoot,
          worktreePath: outsideDir,
          force: true,
          managedRoot,
          env: trusted,
        }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "worktree_outside_managed_root",
      );

      // Create worktree and dirty it.
      const created = await createWorkspaceWorktree({
        repoRoot,
        name: "dirty-check",
        managedRoot,
        env: trusted,
      });
      fs.writeFileSync(path.join(created.worktree_path, "app.txt"), "changed\n", "utf8");

      // Refuse removing dirty worktree when force is omitted or false.
      await assert.rejects(
        removeWorkspaceWorktree({
          repoRoot,
          worktreePath: created.worktree_path,
          managedRoot,
          env: trusted,
        }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "worktree_dirty",
      );
      await assert.rejects(
        removeWorkspaceWorktree({
          repoRoot,
          worktreePath: created.worktree_path,
          force: false,
          managedRoot,
          env: trusted,
        }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "worktree_dirty",
      );
      assert.equal(fs.existsSync(created.worktree_path), true);

      // Succeed when force=true and delete branch when deleteBranch=true.
      const removed = await removeWorkspaceWorktree({
        repoRoot,
        worktreePath: created.worktree_path,
        force: true,
        deleteBranch: true,
        managedRoot,
        env: trusted,
      });
      assert.equal(removed.ok, true);
      assert.equal(removed.command, "remove");
      assert.equal(removed.branch_deleted, true);
      assert.equal(fs.existsSync(created.worktree_path), false);
      assert.equal(runGit(repoRoot, "branch", "--list", created.branch), "");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      cleanup();
    }
  },
);

test(
  "rejects invalid branch names, slugs, base refs, untrusted repo config, and restricted profile",
  { skip: !gitAvailable },
  async () => {
    const { repoRoot, managedRoot, cleanup } = createTempRepo();
    try {
      for (const badBranch of ["../evil", "-flag", "foo..bar", "foo@{1}", "bad.lock", "/leading", "trailing/"]) {
        await assert.rejects(
          createWorkspaceWorktree({ repoRoot, branch: badBranch, managedRoot, env: trusted }),
          (error: unknown) => error instanceof WorkspaceGitError && error.code === "invalid_arguments",
          `expected invalid branch '${badBranch}' to be rejected`,
        );
      }

      for (const badName of ["../escape", "-dash", "nested/path", "foo..bar", "trail."]) {
        await assert.rejects(
          createWorkspaceWorktree({ repoRoot, name: badName, managedRoot, env: trusted }),
          (error: unknown) => error instanceof WorkspaceGitError && error.code === "invalid_arguments",
          `expected invalid name '${badName}' to be rejected`,
        );
      }

      for (const badBase of ["-flag", "HEAD~1..HEAD"]) {
        await assert.rejects(
          createWorkspaceWorktree({ repoRoot, name: "ok-name", baseRef: badBase, managedRoot, env: trusted }),
          (error: unknown) => error instanceof WorkspaceGitError && error.code === "invalid_arguments",
        );
      }

      await assert.rejects(
        listWorkspaceWorktrees(repoRoot, { managedRoot, env: { NODE_ENV: "production" } }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "workspace_git_unavailable",
      );

      // Untrusted local repo config (core.fsmonitor) must be rejected.
      runGit(repoRoot, "config", "core.fsmonitor", "node -e 1");
      await assert.rejects(
        createWorkspaceWorktree({ repoRoot, name: "blocked", managedRoot, env: trusted }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "workspace_git_config_untrusted",
      );
      await assert.rejects(
        listWorkspaceWorktrees(repoRoot, { managedRoot, env: trusted }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "workspace_git_config_untrusted",
      );
    } finally {
      cleanup();
    }
  },
);

test(
  "runWorkspaceGitWorktree unified entrypoint supports create, list, status, remove, prune",
  { skip: !gitAvailable },
  async () => {
    const { repoRoot, managedRoot, cleanup } = createTempRepo();
    try {
      const created = await runWorkspaceGitWorktree({
        root: repoRoot,
        args: { command: "create", name: "node-1", base_ref: "HEAD" },
        managedRoot,
        env: trusted,
      });
      assert.equal(created.ok, true);
      assert.equal(created.command, "create");
      const worktreePath = String(created.worktree_path);
      assert.equal(created.branch, "mymate/node-1");

      const listed = await runWorkspaceGitWorktree({
        root: repoRoot,
        args: { command: "list" },
        managedRoot,
        env: trusted,
      });
      assert.equal(listed.ok, true);
      const entries = listed.worktrees as WorktreeEntry[];
      assert.equal(entries.filter((entry) => entry.managed).length, 1);

      const status = await runWorkspaceGitWorktree({
        root: repoRoot,
        args: { command: "status", worktree_path: worktreePath },
        managedRoot,
        env: trusted,
      });
      assert.equal(status.ok, true);
      assert.equal(status.dirty, false);

      // Clean worktree can be removed without force=true and delete_branch cleans up its branch.
      const removed = await runWorkspaceGitWorktree({
        root: repoRoot,
        args: { command: "remove", worktree_path: worktreePath, delete_branch: true },
        managedRoot,
        env: trusted,
      });
      assert.equal(removed.ok, true);
      assert.equal(removed.branch_deleted, true);

      const pruned = await runWorkspaceGitWorktree({
        root: repoRoot,
        args: { command: "prune" },
        managedRoot,
        env: trusted,
      });
      assert.deepEqual(pruned, { ok: true, command: "prune" });

      const prunedDirect = await pruneWorkspaceWorktrees(repoRoot, { env: trusted });
      assert.deepEqual(prunedDirect, { ok: true, command: "prune" });

      await assert.rejects(
        runWorkspaceGitWorktree({
          root: repoRoot,
          args: { command: "unknown" },
          managedRoot,
          env: trusted,
        }),
        (error: unknown) => error instanceof WorkspaceGitError && error.code === "invalid_arguments",
      );
    } finally {
      cleanup();
    }
  },
);
