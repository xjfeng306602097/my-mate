import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWorkspaceGitRepo, git, WorkspaceGitError } from "./workspace-git.js";

export interface WorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  managed: boolean;
}

export interface WorktreeCreateResult {
  ok: true;
  command: "create";
  worktree_path: string;
  branch: string;
  base_ref: string;
  head: string;
  managed_root: string;
}

export interface WorktreeStatusResult {
  ok: true;
  command: "status";
  worktree_path: string;
  branch: string | null;
  dirty: boolean;
  changed_files: Array<{ status: string; path: string }>;
  diff_stat: string;
}

export interface WorktreeRemoveResult {
  ok: true;
  command: "remove";
  worktree_path: string;
  branch_deleted: boolean;
}

export interface WorktreePruneResult {
  ok: true;
  command: "prune";
}

export interface SessionWorktreeBinding {
  session_id: string;
  repo_root: string;
  worktree_path: string;
  branch: string;
  base_ref: string;
  created_at: string;
  node_id?: string | null;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const BRANCH_PATTERN = /^(?!-)[A-Za-z0-9._/-]{1,200}$/u;
const BASE_REF_PATTERN = /^(?!-)[A-Za-z0-9._/~^@{}:-]{1,200}$/u;
const MAX_STATUS_ENTRIES = 500;

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeForCompare(targetPath: string): string {
  const canonical = canonicalizePath(targetPath);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isStrictlyInsideRoot(candidatePath: string, rootPath: string): boolean {
  const rootNorm = normalizeForCompare(rootPath);
  const candidateNorm = normalizeForCompare(candidatePath);
  const rel = path.relative(rootNorm, candidateNorm);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function validateSlug(raw: string): string {
  if (!SLUG_PATTERN.test(raw) || raw.includes("..") || raw.endsWith(".") || raw.endsWith(".lock")) {
    throw new WorkspaceGitError(
      "invalid_arguments",
      "Worktree name must match /^[a-z0-9][a-z0-9._-]{0,63}$/i and must not contain '..', trailing '.', or '.lock'.",
    );
  }
  return raw;
}

function validateBranchName(raw: string): string {
  if (
    !BRANCH_PATTERN.test(raw) ||
    raw.includes("..") ||
    raw.includes("@{") ||
    raw.includes("//") ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.endsWith(".") ||
    raw.endsWith(".lock") ||
    raw.split("/").some((segment) => !segment || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock"))
  ) {
    throw new WorkspaceGitError("invalid_arguments", "branch is not a valid git branch name.");
  }
  return raw;
}

function validateBaseRef(raw: string): string {
  if (!BASE_REF_PATTERN.test(raw) || raw.includes("..") || raw.includes("\\")) {
    throw new WorkspaceGitError("invalid_arguments", "base_ref must be a single valid git commit, branch, or tag reference.");
  }
  return raw;
}

function deriveSlugFromBranch(branch: string): string {
  const cleaned = branch
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/\.{2,}/gu, "-")
    .replace(/^[^a-z0-9]+/u, "")
    .replace(/[.-]+$/u, "")
    .slice(0, 48);
  const suffix = createHash("sha256").update(branch).digest("hex").slice(0, 8);
  const base = cleaned || "wt";
  const candidate = `${base}-${suffix}`.slice(0, 64).replace(/[.-]+$/u, "");
  return validateSlug(candidate);
}

function generateDefaultSlug(): string {
  return `wt-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function resolveManagedRoot(repoRoot: string, managedRoot?: string): string {
  return managedRoot ? canonicalizePath(managedRoot) : defaultManagedWorktreeRoot(repoRoot);
}

function gitErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof WorkspaceGitError) return error.message;
  if (error && typeof error === "object") {
    const detail = error as { stderr?: unknown; message?: unknown };
    if (typeof detail.stderr === "string" && detail.stderr.trim()) return detail.stderr.trim();
    if (typeof detail.message === "string" && detail.message.trim()) return detail.message.trim();
  }
  return fallback;
}

function optionalStringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      throw new WorkspaceGitError("invalid_arguments", `${key} must be a string.`);
    }
    return value;
  }
  return undefined;
}

function requiredStringArg(args: Record<string, unknown>, ...keys: string[]): string {
  const value = optionalStringArg(args, ...keys);
  if (!value || !value.trim()) {
    throw new WorkspaceGitError("invalid_arguments", `${keys[0]} is required.`);
  }
  return value;
}

function optionalBooleanArg(args: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") {
      throw new WorkspaceGitError("invalid_arguments", `${key} must be a boolean.`);
    }
    return value;
  }
  return undefined;
}

/**
 * Deterministic isolated directory outside the repository working tree so
 * worktrees and their untracked files never pollute the main repository status.
 */
export function defaultManagedWorktreeRoot(repoRoot: string): string {
  const canonicalRepo = normalizeForCompare(repoRoot);
  const repoHash = createHash("sha256").update(canonicalRepo).digest("hex").slice(0, 16);
  return path.join(canonicalizePath(os.tmpdir()), "my-mate-worktrees", repoHash);
}

/**
 * Parses `git worktree list --porcelain` output into typed worktree entries
 * and marks entries strictly inside `managedRoot` as `managed: true`.
 */
export function parseGitWorktreePorcelain(raw: string, managedRoot: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  const blocks = raw.split(/\r?\n\r?\n/u);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/u).map((line) => line.trimEnd()).filter(Boolean);
    if (!lines.length) continue;
    let worktreePath = "";
    let head = "";
    let branch: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        worktreePath = canonicalizePath(line.slice("worktree ".length).trim());
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "detached") {
        detached = true;
        branch = null;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }
    if (!worktreePath) continue;
    entries.push({
      path: worktreePath,
      head,
      branch,
      bare,
      detached,
      locked,
      prunable,
      managed: isStrictlyInsideRoot(worktreePath, managedRoot),
    });
  }
  return entries;
}

export async function listWorkspaceWorktrees(
  repoRoot: string,
  options?: { managedRoot?: string; env?: NodeJS.ProcessEnv },
): Promise<WorktreeEntry[]> {
  await assertWorkspaceGitRepo(repoRoot, options?.env);
  const managedRoot = resolveManagedRoot(repoRoot, options?.managedRoot);
  const raw = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  return parseGitWorktreePorcelain(raw, managedRoot);
}

export async function createWorkspaceWorktree(input: {
  repoRoot: string;
  name?: string;
  branch?: string;
  baseRef?: string;
  managedRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<WorktreeCreateResult> {
  await assertWorkspaceGitRepo(input.repoRoot, input.env);

  const hasName = input.name !== undefined && input.name !== "";
  const hasBranch = input.branch !== undefined && input.branch !== "";
  const validatedName = hasName ? validateSlug(input.name!) : undefined;
  const validatedBranch = hasBranch ? validateBranchName(input.branch!) : undefined;

  const slug = validatedName ?? (validatedBranch ? deriveSlugFromBranch(validatedBranch) : generateDefaultSlug());
  const branch = validatedBranch ?? validateBranchName(`mymate/${slug}`);
  const baseRef = input.baseRef !== undefined && input.baseRef !== "" ? validateBaseRef(input.baseRef) : "HEAD";

  await git(input.repoRoot, ["check-ref-format", "--branch", branch]).catch(() => {
    throw new WorkspaceGitError("invalid_arguments", "branch is not a valid git branch name.");
  });

  let baseCommit: string;
  try {
    baseCommit = (await git(input.repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  } catch (error) {
    throw new WorkspaceGitError("invalid_arguments", `Unable to resolve base_ref '${baseRef}': ${gitErrorMessage(error, "not a valid commit")}`);
  }

  const branchAlreadyExists = await git(input.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
    .then(() => true)
    .catch(() => false);
  if (branchAlreadyExists) {
    throw new WorkspaceGitError("worktree_branch_exists", `Branch '${branch}' already exists.`);
  }

  const managedRoot = resolveManagedRoot(input.repoRoot, input.managedRoot);
  const targetPath = canonicalizePath(path.join(managedRoot, slug));
  if (!isStrictlyInsideRoot(targetPath, managedRoot)) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Computed worktree path escapes the managed worktree root.");
  }
  if (fs.existsSync(targetPath)) {
    throw new WorkspaceGitError("worktree_already_exists", `Worktree directory '${targetPath}' already exists.`);
  }

  fs.mkdirSync(managedRoot, { recursive: true });
  try {
    await git(input.repoRoot, ["worktree", "add", "-b", branch, targetPath, baseCommit]);
  } catch (error) {
    throw new WorkspaceGitError("worktree_create_failed", gitErrorMessage(error, "Failed to create git worktree."));
  }

  const canonicalWorktreePath = canonicalizePath(targetPath);
  const head = (await git(canonicalWorktreePath, ["rev-parse", "HEAD"])).trim();
  return {
    ok: true,
    command: "create",
    worktree_path: canonicalWorktreePath,
    branch,
    base_ref: baseRef,
    head,
    managed_root: canonicalizePath(managedRoot),
  };
}

export async function inspectWorkspaceWorktree(input: {
  repoRoot: string;
  worktreePath: string;
  managedRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<WorktreeStatusResult> {
  await assertWorkspaceGitRepo(input.repoRoot, input.env);
  if (typeof input.worktreePath !== "string" || !input.worktreePath.trim()) {
    throw new WorkspaceGitError("invalid_arguments", "worktreePath is required.");
  }

  const managedRoot = resolveManagedRoot(input.repoRoot, input.managedRoot);
  const target = canonicalizePath(input.worktreePath);
  if (!isStrictlyInsideRoot(target, managedRoot)) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Refusing to inspect a path outside the managed worktree root.");
  }

  const worktrees = await listWorkspaceWorktrees(input.repoRoot, { managedRoot, env: input.env });
  const targetNorm = normalizeForCompare(target);
  const matched = worktrees.find((entry) => normalizeForCompare(entry.path) === targetNorm);
  if (!matched || !matched.managed) {
    throw new WorkspaceGitError("worktree_not_found", "The specified path is not a registered managed worktree.");
  }
  if (!fs.existsSync(matched.path)) {
    throw new WorkspaceGitError("worktree_not_found", "The worktree directory does not exist on disk.");
  }

  await assertWorkspaceGitRepo(matched.path, input.env);

  const branchName = (await git(matched.path, ["symbolic-ref", "--short", "HEAD"]).catch(() => "")).trim() || null;
  const statusRaw = await git(matched.path, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  const statusLines = statusRaw.split(/\r?\n/u).filter((line) => line.length >= 4);
  const changedFiles = statusLines.slice(0, MAX_STATUS_ENTRIES).map((line) => ({
    status: line.slice(0, 2),
    path: line.slice(3),
  }));

  const diffStat = (
    await git(matched.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--stat=200", "HEAD"]).catch(() =>
      git(matched.path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--stat=200"]),
    )
  ).trim();

  return {
    ok: true,
    command: "status",
    worktree_path: matched.path,
    branch: branchName,
    dirty: changedFiles.length > 0,
    changed_files: changedFiles,
    diff_stat: diffStat,
  };
}

export async function removeWorkspaceWorktree(input: {
  repoRoot: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
  managedRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<WorktreeRemoveResult> {
  await assertWorkspaceGitRepo(input.repoRoot, input.env);
  if (typeof input.worktreePath !== "string" || !input.worktreePath.trim()) {
    throw new WorkspaceGitError("invalid_arguments", "worktreePath is required.");
  }

  const managedRoot = resolveManagedRoot(input.repoRoot, input.managedRoot);
  const target = canonicalizePath(input.worktreePath);
  const targetNorm = normalizeForCompare(target);
  const mainRepoRoot = canonicalizePath((await git(input.repoRoot, ["rev-parse", "--show-toplevel"])).trim());

  if (targetNorm === normalizeForCompare(mainRepoRoot)) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Refusing to remove the main repository worktree.");
  }
  if (!isStrictlyInsideRoot(target, managedRoot)) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Refusing to remove a worktree outside the managed worktree root.");
  }

  const worktrees = await listWorkspaceWorktrees(input.repoRoot, { managedRoot, env: input.env });
  const matchIndex = worktrees.findIndex((entry) => normalizeForCompare(entry.path) === targetNorm);
  if (matchIndex === 0) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Refusing to remove the primary repository worktree.");
  }
  if (matchIndex < 0) {
    throw new WorkspaceGitError("worktree_not_found", "The specified path is not a registered managed worktree.");
  }
  const matched = worktrees[matchIndex]!;
  if (!matched.managed) {
    throw new WorkspaceGitError("worktree_outside_managed_root", "Refusing to remove an unmanaged worktree.");
  }

  if (input.force !== true && fs.existsSync(matched.path)) {
    const statusRaw = await git(matched.path, ["status", "--porcelain=v1", "--untracked-files=normal"]);
    const isDirty = statusRaw.split(/\r?\n/u).some((line) => line.length >= 4);
    if (isDirty) {
      throw new WorkspaceGitError(
        "worktree_dirty",
        "Worktree has uncommitted changes. Commit, discard, or pass force=true to remove it.",
      );
    }
  }

  try {
    await git(input.repoRoot, ["worktree", "remove", ...(input.force === true ? ["--force"] : []), matched.path]);
  } catch (error) {
    throw new WorkspaceGitError("worktree_remove_failed", gitErrorMessage(error, "Failed to remove git worktree."));
  }

  let branchDeleted = false;
  if (input.deleteBranch === true && matched.branch) {
    try {
      await git(input.repoRoot, ["branch", input.force === true ? "-D" : "-d", "--", matched.branch]);
      branchDeleted = true;
    } catch {
      branchDeleted = false;
    }
  }

  return {
    ok: true,
    command: "remove",
    worktree_path: matched.path,
    branch_deleted: branchDeleted,
  };
}

export async function pruneWorkspaceWorktrees(
  repoRoot: string,
  options?: { env?: NodeJS.ProcessEnv },
): Promise<WorktreePruneResult> {
  await assertWorkspaceGitRepo(repoRoot, options?.env);
  try {
    await git(repoRoot, ["worktree", "prune"]);
  } catch (error) {
    throw new WorkspaceGitError("worktree_prune_failed", gitErrorMessage(error, "Failed to prune git worktrees."));
  }
  return { ok: true, command: "prune" };
}

export async function runWorkspaceGitWorktree(input: {
  root: string;
  args: Record<string, unknown>;
  managedRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>> {
  const command = typeof input.args.command === "string" ? input.args.command.trim() : "";
  if (command === "list") {
    const worktrees = await listWorkspaceWorktrees(input.root, { managedRoot: input.managedRoot, env: input.env });
    return {
      ok: true,
      command: "list",
      managed_root: resolveManagedRoot(input.root, input.managedRoot),
      worktrees,
    };
  }
  if (command === "create") {
    const result = await createWorkspaceWorktree({
      repoRoot: input.root,
      name: optionalStringArg(input.args, "name"),
      branch: optionalStringArg(input.args, "branch"),
      baseRef: optionalStringArg(input.args, "base_ref", "baseRef"),
      managedRoot: input.managedRoot,
      env: input.env,
    });
    return { ...result };
  }
  if (command === "status") {
    const result = await inspectWorkspaceWorktree({
      repoRoot: input.root,
      worktreePath: requiredStringArg(input.args, "worktree_path", "worktreePath"),
      managedRoot: input.managedRoot,
      env: input.env,
    });
    return { ...result };
  }
  if (command === "remove") {
    const result = await removeWorkspaceWorktree({
      repoRoot: input.root,
      worktreePath: requiredStringArg(input.args, "worktree_path", "worktreePath"),
      force: optionalBooleanArg(input.args, "force"),
      deleteBranch: optionalBooleanArg(input.args, "delete_branch", "deleteBranch"),
      managedRoot: input.managedRoot,
      env: input.env,
    });
    return { ...result };
  }
  if (command === "prune") {
    const result = await pruneWorkspaceWorktrees(input.root, { env: input.env });
    return { ...result };
  }
  throw new WorkspaceGitError("invalid_arguments", "command must be one of list, create, status, remove, prune.");
}
