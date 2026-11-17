import { assertWorkspaceGitRepo, git, WorkspaceGitError } from "./workspace-git.js";

/**
 * Local-only git write tools. Never pushes and never rewrites history
 * (no reset, rebase, amend, force). Repository-provided hooks are NOT run by
 * default (core.hooksPath points at an empty directory) because a repo hook is
 * arbitrary code; set MY_MATE_GIT_WRITE_REPO_HOOKS=1 in the trusted-local
 * profile to opt in. Author comes from repo-local user.name/user.email, else a
 * fixed "My Mate <noreply@local>" identity.
 */
export type GitWriteTool = "workspace_git_commit" | "workspace_git_branch" | "workspace_git_stash";

const FALLBACK_NAME = "My Mate";
const FALLBACK_EMAIL = "noreply@local";
const BRANCH_NAME = /^(?!-)[A-Za-z0-9._/-]{1,200}$/u;

const fail = (code: string, message: string): never => { throw new WorkspaceGitError(code, message); };

function hooksMode(env: NodeJS.ProcessEnv): "repo" | "isolated" {
  return env.MY_MATE_GIT_WRITE_REPO_HOOKS === "1" ? "repo" : "isolated";
}

async function identity(root: string, hooks: "repo" | "isolated"): Promise<string[]> {
  const read = async (key: string): Promise<string> => (await git(root, ["config", "--local", "--get", key], { hooks }).catch(() => "")).trim();
  const name = (await read("user.name")) || FALLBACK_NAME;
  const email = (await read("user.email")) || FALLBACK_EMAIL;
  return [`user.name=${name}`, `user.email=${email}`, "commit.gpgsign=false"];
}

export async function runWorkspaceGitWrite(input: {
  root: string;
  tool: GitWriteTool;
  args: Record<string, unknown>;
  /** Already normalized and write-authorized relative paths. */
  paths: string[];
  env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>> {
  const env = input.env || process.env;
  await assertWorkspaceGitRepo(input.root, env);
  const hooks = hooksMode(env);
  const run = (args: string[], extra: string[] = []) => git(input.root, args, { hooks, extraConfig: extra });
  const pathArgs = input.paths.length ? ["--", ...input.paths] : [];
  if (input.tool === "workspace_git_commit") {
    const message = typeof input.args.message === "string" ? input.args.message.trim() : "";
    if (!message || message.length > 4000) fail("invalid_arguments", "message must be 1-4000 characters.");
    if (input.paths.length) await run(["add", ...pathArgs]);
    const staged = (await run(["diff", "--cached", "--name-only", "--no-ext-diff", ...pathArgs])).split(/\r?\n/u).filter(Boolean);
    if (!staged.length) {
      fail("workspace_git_nothing_to_commit", "Nothing to commit: no staged or listed changes. Pass paths for the files to commit, or check workspace_git status.");
    }
    await run(["commit", "--no-verify", "-m", message, ...pathArgs], await identity(input.root, hooks));
    const commit = (await run(["rev-parse", "HEAD"])).trim();
    return { ok: true, tool: input.tool, commit, files: staged.slice(0, 200) };
  }
  if (input.tool === "workspace_git_branch") {
    const action = String(input.args.action || "");
    const name = String(input.args.name || "");
    if (action !== "create" && action !== "switch") fail("invalid_arguments", "action must be create or switch.");
    if (!BRANCH_NAME.test(name) || name.includes("..") || name.endsWith("/") || name.endsWith(".lock")) fail("invalid_arguments", "name is not a valid branch name.");
    await run(["check-ref-format", "--branch", name]).catch(() => fail("invalid_arguments", "name is not a valid branch name."));
    await run(action === "create" ? ["switch", "--create", name] : ["switch", name]);
    return { ok: true, tool: input.tool, action, branch: name };
  }
  const action = String(input.args.action || "");
  if (action === "list") return { ok: true, tool: input.tool, action, stashes: (await run(["stash", "list"])).split(/\r?\n/u).filter(Boolean).slice(0, 100) };
  if (action === "push") {
    const message = typeof input.args.message === "string" && input.args.message.trim() ? input.args.message.trim().slice(0, 500) : "my-mate stash";
    const output = (await run(["stash", "push", "--message", message, ...pathArgs])).trim();
    return { ok: true, tool: input.tool, action, output, stashed: !/No local changes/iu.test(output) };
  }
  if (action === "pop") return { ok: true, tool: input.tool, action, output: (await run(["stash", "pop"])).trim() };
  return fail("invalid_arguments", "action must be push, pop or list.");
}
