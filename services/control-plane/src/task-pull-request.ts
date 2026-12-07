import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RuntimeWorkspaceChangeSet } from "./runtime/workspace-change-set.js";
import { resolveForRead, resolveForWrite, writeFileGuarded } from "./workspace-path-guard.js";
import { isSensitiveWorkspacePath } from "./workspace-scope-policy.js";
import { assertWorkspaceGitRepo, git } from "./workspace-git.js";

const exec = promisify(execFile);
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const githubRemote = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+)\/([\w.-]+?)(?:\.git)?$/iu;
const refName = /^[\w][\w./-]+$/u;
const activePublications = new Map<string, Promise<{ url: string; commit: string; branch: string }>>();

export function taskReviewedChangesDigest(changeSet: RuntimeWorkspaceChangeSet): string {
  return sha256(JSON.stringify([changeSet.change_set_id, changeSet.changes]));
}

async function githubDestination(changeSet: RuntimeWorkspaceChangeSet) {
  await assertWorkspaceGitRepo(changeSet.source_root);
  const config = await git(changeSet.source_root, ["config", "--local", "--name-only", "--list"]);
  if (config.split(/\r?\n/u).some(key => /^(?:url\.|http\.|extensions\.worktreeconfig$|core\.worktree$|remote\.[^.]+\.(?:uploadpack|receivepack|proxy|vcs)$)/iu.test(key))) {
    throw new Error("Custom Git routing or transport configuration cannot be used to publish a task.");
  }
  const origin = (await git(changeSet.source_root, ["config", "--local", "--get-all", "remote.origin.url"])).trim();
  const match = githubRemote.exec(origin);
  if (!match || [".", ".."].includes(match[2]!)) throw new Error("Set origin to one GitHub.com repository before creating a pull request.");
  const current = (await git(changeSet.source_root, ["rev-parse", "HEAD"])).trim();
  const base = (await git(changeSet.source_root, ["symbolic-ref", "--short", "HEAD"])).trim();
  if (!refName.test(base) || !/^[a-f0-9]{40}$/u.test(current)) throw new Error("Check out a named GitHub base branch before creating a pull request.");
  const review = sha256(JSON.stringify([taskReviewedChangesDigest(changeSet), origin, base, current]));
  return { repository: `${match[1]}/${match[2]}`, owner: match[1]!, base, current, review,
    branch: `my-mate/task-${sha256(changeSet.change_set_id).slice(0, 24)}` };
}

export async function taskPullRequestPreview(changeSet: RuntimeWorkspaceChangeSet) {
  const { repository, base, branch, review, current } = await githubDestination(changeSet);
  return { repository, base, branch, review, base_commit: current, changed_files: changeSet.changes.length };
}

async function verifiedFile(root: string, relativePath: string, expected: string): Promise<Buffer> {
  const file = resolveForRead(root, relativePath);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) throw new Error("A reviewed file is no longer a supported regular file.");
  const bytes = await fs.readFile(file);
  if (sha256(bytes) !== expected) throw new Error(`The reviewed bytes for ${relativePath} changed. Refresh the review.`);
  return bytes;
}

/** Materialize only the reviewed bytes in a new worktree at the reviewed commit. */
export async function withReviewedTaskWorktree<T>(changeSet: RuntimeWorkspaceChangeSet, baseCommit: string, use: (root: string) => Promise<T>): Promise<T> {
  if (!/^[a-f0-9]{40}$/u.test(baseCommit) || !changeSet.changes.length) throw new Error("There is no reviewed Git change to publish.");
  await assertWorkspaceGitRepo(changeSet.source_root);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "my-mate-task-worktree-"));
  const worktree = path.join(directory, "checkout");
  let added = false;
  try {
    await git(changeSet.source_root, ["worktree", "add", "--detach", "--no-checkout", worktree, baseCommit]);
    added = true;
    await git(worktree, ["read-tree", "--reset", "-u", baseCommit]);
    for (const change of changeSet.changes) {
      const relativePath = change.relative_path;
      if (isSensitiveWorkspacePath(relativePath) || relativePath.split(/[\\/]/u).some(segment => segment.toLowerCase() === ".git")) {
        throw new Error("A reviewed path cannot be published through the task.");
      }
      const target = resolveForWrite(worktree, relativePath);
      if (change.kind === "added") {
        if (await fs.lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; return null; })) {
          throw new Error(`The base already contains ${relativePath}. Refresh the review.`);
        }
      } else {
        if (!change.before_sha256) throw new Error("Missing base file fingerprint.");
        await verifiedFile(worktree, relativePath, change.before_sha256);
      }
      if (change.kind === "deleted") {
        await fs.unlink(target);
      } else {
        if (!change.after_sha256) throw new Error("Missing reviewed file fingerprint.");
        const bytes = await verifiedFile(changeSet.sandbox_root, relativePath, change.after_sha256);
        writeFileGuarded(worktree, relativePath, bytes);
        if (process.platform !== "win32" && change.mode !== null) await fs.chmod(target, change.mode & 0o777);
      }
    }
    return await use(worktree);
  } finally {
    const registration = await fs.lstat(path.join(worktree, ".git")).catch(() => null);
    if (added || registration?.isFile()) await git(changeSet.source_root, ["worktree", "remove", "--force", worktree]);
    await fs.rmdir(directory);
  }
}

export async function publishTaskPullRequest(input: {
  changeSet: RuntimeWorkspaceChangeSet;
  review: string;
  title: string;
  checkReview: () => void;
}) {
  const { changeSet } = input;
  const destination = await githubDestination(changeSet);
  if (input.review !== destination.review) throw new Error("The reviewed change or Git destination changed. Open the review again.");
  const pending = activePublications.get(destination.review);
  if (pending) return pending;
  const publication = (async () => {
    const token = (await exec("gh", ["auth", "token", "--hostname", "github.com"], {
      cwd: os.tmpdir(), timeout: 10_000, maxBuffer: 8 * 1024, windowsHide: true,
    }).catch(() => { throw new Error("Sign in to GitHub CLI on this computer before creating a pull request."); })).stdout.trim();
    if (!/^[a-zA-Z0-9_-]+$/u.test(token)) throw new Error("GitHub CLI did not return a usable login.");
    const { repository, owner, base, branch, current } = destination;
    const request = async (route: string, fields?: Record<string, string>) => {
      const args = ["api", "--hostname", "github.com", "--method", fields ? "POST" : "GET", `repos/${repository}${route}`,
        ...Object.entries(fields || {}).flatMap(([key, value]) => ["--raw-field", `${key}=${value}`])];
      try {
        // Use the native CLI trust store and pin the login to the same one used for push.
        const { stdout } = await exec("gh", args, {
          cwd: os.tmpdir(), timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true,
          env: { ...process.env, GH_TOKEN: token, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        });
        return { ok: true as const, data: JSON.parse(stdout) };
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr || "";
        const status = /\(HTTP ([1-5]\d\d)\)/u.exec(stderr)?.[1];
        return { ok: false as const, reason: status ? `HTTP ${status}` : "GitHub CLI request failed" };
      }
    };
    const pullRoute = `/pulls?${new URLSearchParams({ state: "all", head: `${owner}:${branch}`, base })}`;
    const findPull = async () => {
      const response = await request(pullRoute);
      if (!response.ok) throw new Error(`GitHub rejected the pull request lookup (${response.reason}).`);
      return response.data[0];
    };
    const readReceipt = (pull: { html_url: string; head: { sha: string } }, commit: string) => {
      const url = new URL(pull.html_url);
      if (url.origin !== "https://github.com" || !url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/pull/`) || pull.head.sha !== commit) {
        throw new Error("GitHub returned a pull request for a different commit or repository.");
      }
      return { url: url.href, commit, branch };
    };
    return withReviewedTaskWorktree(changeSet, current, async root => {
      await git(root, ["--literal-pathspecs", "add", "-A", "--", ...changeSet.changes.map(change => change.relative_path)]);
      await git(root, ["commit", "--no-verify", "-m", `My Mate task ${changeSet.change_set_id}`], {
        commitDate: changeSet.created_at,
        extraConfig: ["user.name=My Mate", "user.email=noreply@local", "commit.gpgsign=false"],
      });
      const commit = (await git(root, ["rev-parse", "HEAD"])).trim();
      input.checkReview();
      const prior = await findPull();
      if (prior) return readReceipt(prior, commit);
      const remoteBase = await request(`/git/ref/heads/${encodeURIComponent(base)}`);
      if (!remoteBase.ok) throw new Error(`GitHub rejected the base branch lookup (${remoteBase.reason}).`);
      if (remoteBase.data.object?.sha !== current) throw new Error("The GitHub base branch differs from the reviewed local commit. Update your checkout and review again.");
      input.checkReview();
      await git(root, ["push", "--no-verify", `https://github.com/${repository}.git`, `${commit}:refs/heads/${branch}`], {
        githubToken: token, extraConfig: ["protocol.https.allow=always", "http.followRedirects=false",
          ...(process.platform === "win32" ? ["http.sslBackend=schannel"] : [])],
      }).catch(() => { throw new Error("GitHub rejected the task branch push. Check your CLI login and repository permissions."); });
      const created = await request("/pulls", { title: input.title.slice(0, 240) || "My Mate task", head: branch, base,
        body: "Created from the change set reviewed in My Mate Desktop." });
      if (created.ok) return readReceipt(created.data, commit);
      const replay = await findPull();
      if (replay) return readReceipt(replay, commit);
      throw new Error(`The task branch was pushed, but GitHub rejected the pull request (${created.reason}). Retry to reuse the same branch.`);
    });
  })();
  activePublications.set(destination.review, publication);
  try { return await publication; } finally { activePublications.delete(destination.review); }
}
