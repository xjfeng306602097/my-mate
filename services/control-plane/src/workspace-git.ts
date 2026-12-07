import { execFile } from "node:child_process";
import { spawnIsolated } from "./spawn-isolated.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 96 * 1024;
const TIMEOUT_MS = 15_000;

export class WorkspaceGitError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * Repository-local config can make read-only git commands run arbitrary
 * programs (filters, fsmonitor, textconv, external diff, includes). Refuse
 * such repositories instead of trying to neutralize every key.
 */
const UNSAFE_CONFIG_KEY = /^(?:filter\.|core\.fsmonitor|core\.sshcommand|core\.pager|core\.editor|core\.askpass|diff\.external|diff\.[^.]+\.(?:textconv|command)|merge\.[^.]+\.driver|include\.|includeif\.|credential\.|uploadpack\.|gpg\.)/iu;

const REVISION = /^(?!-)[A-Za-z0-9._/~^@{}:-]{1,200}$/u;

function hostGitAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const profile = env.MY_MATE_EXECUTION_PROFILE || (env.NODE_ENV === "production" ? "restricted" : "trusted-local");
  return env.NODE_ENV !== "production" && profile === "trusted-local";
}

/** Empty config file and hooks dir; os.devNull is rejected by Git for Windows. */
function isolationPaths(): { config: string; hooks: string } {
  const base = path.join(os.tmpdir(), "my-mate-git-isolation");
  const hooks = path.join(base, "hooks");
  const config = path.join(base, "empty.gitconfig");
  fs.mkdirSync(hooks, { recursive: true });
  if (!fs.existsSync(config)) fs.writeFileSync(config, "");
  return { config, hooks };
}

/**
 * `hooks: "repo"` lets the repository's own hooks run (git write tools in a
 * trusted-local workspace only); the default points hooksPath at an empty dir.
 */
export async function git(root: string, args: string[], options: { hooks?: "isolated" | "repo"; extraConfig?: string[]; githubToken?: string; commitDate?: string } = {}): Promise<string> {
  const isolation = isolationPaths();
  const safeRoot = root.replaceAll("\\", "/");
  const gitArgs = [
    "-c", `safe.directory=${safeRoot}`,
    "-c", "core.fsmonitor=false",
    ...(options.hooks === "repo" ? [] : ["-c", `core.hooksPath=${isolation.hooks}`]),
    ...(options.extraConfig || []).flatMap((entry) => ["-c", entry]),
    "-c", "core.untrackedCache=false",
    "-c", "protocol.allow=never",
    "--no-pager",
    ...args,
  ];
  const gitOptions = {
    cwd: root,
    timeout: TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: {
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "",
      HOME: os.tmpdir(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: isolation.config,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      LC_ALL: "C",
      ...(options.githubToken ? {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${options.githubToken}`).toString("base64")}`,
      } : {}),
      ...(options.commitDate ? { GIT_AUTHOR_DATE: options.commitDate, GIT_COMMITTER_DATE: options.commitDate } : {}),
    },
  };
  if (process.platform === "win32") {
    // Trusted client binary: Job Object containment (see spawn-isolated.ts).
    const result = await spawnIsolated("git", gitArgs, { cwd: root, env: gitOptions.env, timeoutMs: TIMEOUT_MS, maxBuffer: gitOptions.maxBuffer, clientTool: true });
    if (result.code !== 0 || result.timedOut) throw Object.assign(new Error(result.stderr.trim() || "git failed"), { code: result.timedOut ? "ETIMEDOUT" : result.code, stderr: result.stderr });
    return result.stdout;
  }
  const { stdout } = await execFileAsync("git", gitArgs, gitOptions);
  return stdout;
}

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > MAX_OUTPUT_CHARS
    ? { text: `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated]`, truncated: true }
    : { text, truncated: false };
}

function revisionArg(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !REVISION.test(value) || value.includes("..") && value.split("..").length > 3) {
    throw new WorkspaceGitError("invalid_arguments", "revision must be a commit, branch, tag or range such as HEAD~3 or main..HEAD.");
  }
  return value;
}

/** Shared preflight: trusted-local profile, inside a work tree, no program-running local config. */
export async function assertWorkspaceGitRepo(root: string, env?: NodeJS.ProcessEnv): Promise<void> {
  if (!hostGitAllowed(env)) {
    throw new WorkspaceGitError("workspace_git_unavailable", "Host git inspection is only available in the trusted-local execution profile. Use workspace_run_command with git inside the sandbox instead.");
  }
  let inside: string;
  try {
    inside = (await git(root, ["rev-parse", "--is-inside-work-tree"])).trim();
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw code === "ENOENT"
      ? new WorkspaceGitError("workspace_git_unavailable", "git is not installed on this host.")
      : new WorkspaceGitError("workspace_not_git_repository", "The authorized Workspace is not a git repository.");
  }
  if (inside !== "true") throw new WorkspaceGitError("workspace_not_git_repository", "The authorized Workspace is not a git repository.");
  const config = await git(root, ["config", "--local", "--name-only", "--list"]);
  const unsafe = config.split(/\r?\n/u).map((key) => key.trim()).filter((key) => key && UNSAFE_CONFIG_KEY.test(key));
  if (unsafe.length) {
    throw new WorkspaceGitError("workspace_git_config_untrusted", `This repository's local git config can run external programs (${unsafe.slice(0, 5).join(", ")}). Inspect it with workspace_run_command inside the sandbox instead.`);
  }
}

export async function runWorkspaceGit(input: {
  root: string;
  args: Record<string, unknown>;
  /** Already normalized and authorized relative path, or null for the whole repository. */
  path: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>> {
  await assertWorkspaceGitRepo(input.root, input.env);
  const pathArgs = input.path ? ["--", input.path] : [];
  const command = String(input.args.command || "");
  const revision = revisionArg(input.args.revision);
  if (command === "status") {
    const raw = await git(input.root, ["status", "--porcelain=v1", "--branch", "--untracked-files=normal", ...pathArgs]);
    const [branchLine, ...entries] = raw.split(/\r?\n/u).filter(Boolean);
    return {
      ok: true,
      command,
      branch: branchLine?.startsWith("## ") ? branchLine.slice(3) : null,
      entries: entries.slice(0, 500).map((line) => ({ status: line.slice(0, 2), path: line.slice(3) })),
      truncated: entries.length > 500,
    };
  }
  if (command === "diff") {
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
    if (input.args.staged === true) args.push("--cached");
    if (revision) args.push(revision);
    const stat = await git(input.root, [...args, "--stat=200", ...pathArgs]);
    const patch = bounded(await git(input.root, [...args, ...pathArgs]));
    return { ok: true, command, stat: stat.trim(), patch: patch.text, truncated: patch.truncated };
  }
  if (command === "log") {
    const maxCount = Math.max(1, Math.min(100, Math.floor(Number(input.args.max_count) || 20)));
    const raw = await git(input.root, ["log", `--max-count=${maxCount}`, "--date=iso-strict", "--pretty=format:%H%x1f%an%x1f%ad%x1f%s", ...(revision ? [revision] : []), ...pathArgs]);
    return {
      ok: true,
      command,
      commits: raw.split(/\r?\n/u).filter(Boolean).map((line) => {
        const [commit, author, date, subject] = line.split("\u001f");
        return { commit, author, date, subject };
      }),
    };
  }
  if (command === "show") {
    const patch = bounded(await git(input.root, ["show", "--no-ext-diff", "--no-textconv", "--no-color", "--stat", "--patch", revision || "HEAD", ...pathArgs]));
    return { ok: true, command, revision: revision || "HEAD", output: patch.text, truncated: patch.truncated };
  }
  if (command === "blame") {
    if (!input.path) throw new WorkspaceGitError("invalid_arguments", "blame requires path.");
    const start = Math.max(1, Math.floor(Number(input.args.start_line) || 1));
    const end = Math.max(start, Math.min(start + 399, Math.floor(Number(input.args.end_line) || start + 99)));
    const raw = await git(input.root, ["blame", "--line-porcelain", "-L", `${start},${end}`, ...(revision ? [revision] : []), "--", input.path]);
    const lines: Array<Record<string, unknown>> = [];
    let current: Record<string, unknown> = {};
    for (const line of raw.split(/\r?\n/u)) {
      const header = /^([0-9a-f]{40}) \d+ (\d+)/u.exec(line);
      if (header) current = { commit: header[1], line: Number(header[2]) };
      else if (line.startsWith("author ")) current.author = line.slice(7);
      else if (line.startsWith("author-time ")) current.date = new Date(Number(line.slice(12)) * 1000).toISOString();
      else if (line.startsWith("summary ")) current.summary = line.slice(8);
      else if (line.startsWith("\t")) lines.push({ ...current, text: line.slice(1) });
    }
    return { ok: true, command, path: input.path, lines };
  }
  throw new WorkspaceGitError("invalid_arguments", "command must be one of status, diff, log, show, blame.");
}
