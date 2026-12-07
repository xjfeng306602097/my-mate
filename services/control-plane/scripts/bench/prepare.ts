import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BenchTask } from "./types.js";

export interface CommandOutcome { exit_code: number | null; timed_out: boolean; output: string }

export function runArgv(argv: string[], cwd: string, timeoutMs: number): CommandOutcome {
  // A nested `node --test` must not inherit the parent test runner context, or it reports success unconditionally.
  const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "VIRTUAL_ENV"]);
  const env: NodeJS.ProcessEnv = { CI: "1", PYTHONDONTWRITEBYTECODE: "1" };
  for (const [name, value] of Object.entries(process.env)) if (allowed.has(name.toUpperCase())) env[name] = value;
  const result = spawnSync(argv[0]!, argv.slice(1), {
    cwd, timeout: timeoutMs, encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    env,
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const output = `${result.stdout || ""}${result.stderr || ""}${result.error && !timedOut ? String(result.error.message) : ""}`;
  return { exit_code: result.status, timed_out: timedOut, output: output.slice(-20_000) };
}

function git(cwd: string, args: string[]): CommandOutcome {
  return runArgv(["git", "-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "core.autocrlf=false", ...args], cwd, 600_000);
}

function must(outcome: CommandOutcome, what: string): void {
  if (outcome.exit_code !== 0) throw new Error(`${what} failed: ${outcome.output.trim().slice(-500)}`);
}

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv"]);

export function copyRepo(source: string, target: string): void {
  fs.cpSync(source, target, { recursive: true, filter: (src) => !SKIP_DIRS.has(path.basename(src)) || src === source });
}

export interface PreparedRepo { root: string; cleanup: () => void }

/** Create an isolated working copy of the task repo at its base commit. */
export function prepareRepo(task: BenchTask, tempRoot = os.tmpdir()): PreparedRepo {
  const base = fs.mkdtempSync(path.join(tempRoot, "my-mate-bench-"));
  const root = path.join(base, "repo");
  const cleanup = () => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  try {
    if (task.fixture_files) {
      fs.mkdirSync(root, { recursive: true });
      for (const [rel, content] of Object.entries(task.fixture_files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), content, "utf8");
      }
      must(git(root, ["init", "-q"]), "git init");
      must(git(root, ["add", "-A"]), "git add");
      must(git(root, ["commit", "-q", "-m", "fixture"]), "git commit");
    } else if (task.repo_path) {
      const source = path.resolve(task.repo_path);
      if (!fs.existsSync(source)) throw new Error(`repo_path does not exist: ${source}`);
      copyRepo(source, root);
      if (task.base_commit && fs.existsSync(path.join(source, ".git"))) {
        // Reproduce the commit from a clone of the local repo instead of mutating the original.
        fs.rmSync(root, { recursive: true, force: true });
        must(git(base, ["clone", "-q", "--no-checkout", source, "repo"]), "git clone");
        must(git(root, ["checkout", "-q", task.base_commit]), "git checkout");
      }
    } else {
      must(git(base, ["clone", "-q", "--no-checkout", task.repo!, "repo"]), "git clone");
      must(git(root, ["checkout", "-q", task.base_commit!]), "git checkout");
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return { root, cleanup };
}

export function expandTestCommand(command: string[], tests: string[]): string[] {
  return command.includes("{tests}")
    ? command.flatMap(part => part === "{tests}" ? tests : [part])
    : [...command, ...tests];
}
