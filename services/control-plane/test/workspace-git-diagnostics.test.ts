import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCommandDiagnostics } from "../src/workspace-diagnostics.js";
import { runWorkspaceGit } from "../src/workspace-git.js";

const gitAvailable = (() => {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-git-"));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  run("init", "-q");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "Test Author");
  run("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\nthree\n");
  run("add", "a.txt");
  run("commit", "-q", "-m", "first commit");
  fs.writeFileSync(path.join(root, "a.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(root, "new.txt"), "new\n");
  return root;
}

const trusted = { NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "trusted-local" } as NodeJS.ProcessEnv;

test("workspace git reports status, diff, log and blame", { skip: !gitAvailable }, async () => {
  const root = repo();
  try {
    const status = await runWorkspaceGit({ root, args: { command: "status" }, path: null, env: trusted });
    const entries = status.entries as Array<{ status: string; path: string }>;
    assert.deepEqual(entries.map(entry => [entry.status, entry.path]).sort(), [[" M", "a.txt"], ["??", "new.txt"]]);
    const diff = await runWorkspaceGit({ root, args: { command: "diff" }, path: "a.txt", env: trusted });
    assert.match(String(diff.patch), /-two\n\+TWO/u);
    const log = await runWorkspaceGit({ root, args: { command: "log", max_count: 5 }, path: null, env: trusted });
    assert.deepEqual((log.commits as Array<{ subject: string; author: string }>).map(commit => [commit.subject, commit.author]), [["first commit", "Test Author"]]);
    const blame = await runWorkspaceGit({ root, args: { command: "blame", start_line: 1, end_line: 2, revision: "HEAD" }, path: "a.txt", env: trusted });
    assert.deepEqual((blame.lines as Array<{ text: string; summary: string }>).map(line => [line.text, line.summary]), [["one", "first commit"], ["two", "first commit"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workspace git refuses repositories whose config can run programs", { skip: !gitAvailable }, async () => {
  const root = repo();
  try {
    execFileSync("git", ["config", "filter.evil.clean", "node -e 1"], { cwd: root });
    await assert.rejects(runWorkspaceGit({ root, args: { command: "status" }, path: null, env: trusted }), { code: "workspace_git_config_untrusted" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workspace git validates revisions and is disabled outside trusted-local", { skip: !gitAvailable }, async () => {
  const root = repo();
  try {
    await assert.rejects(runWorkspaceGit({ root, args: { command: "log", revision: "--output=/tmp/x" }, path: null, env: trusted }), { code: "invalid_arguments" });
    await assert.rejects(runWorkspaceGit({ root, args: { command: "status" }, path: null, env: { NODE_ENV: "production" } }), { code: "workspace_git_unavailable" });
    await assert.rejects(runWorkspaceGit({ root, args: { command: "status" }, path: null, env: { MY_MATE_EXECUTION_PROFILE: "restricted" } }), { code: "workspace_git_unavailable" });
    await assert.rejects(runWorkspaceGit({ root, args: { command: "push" }, path: null, env: trusted }), { code: "invalid_arguments" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("command diagnostics parse common compiler and linter formats", () => {
  const result = parseCommandDiagnostics({
    stdout: [
      "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(3,1): error TS2304: Cannot find name 'foo'.",
      "main.c:10:3: warning: unused variable 'x' [-Wunused-variable]",
      "app/models.py:42: error: Incompatible return value type  [return-value]",
      "  /work/pkg/mod.py:7:9 - error: \"bar\" is not defined (reportUndefinedVariable)",
      "lib.rs:5:9: error[E0425]: cannot find value `y` in this scope",
      "See https://example.com:443/docs for details",
      "Found 2 errors in 2 files.",
    ].join("\n"),
    stderr: "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
  });
  assert.ok(result);
  assert.deepEqual(result.diagnostic_counts, { error: 5, warning: 1, info: 0 });
  const tsc = result.diagnostics.find(item => item.code === "TS2322")!;
  assert.deepEqual([tsc.file, tsc.line, tsc.column, tsc.severity], ["src/a.ts", 12, 5, "error"]);
  assert.equal(result.diagnostics.find(item => item.file === "lib.rs")?.code, "E0425");
  assert.equal(result.diagnostics.find(item => item.file === "/work/pkg/mod.py")?.code, "reportUndefinedVariable");
  assert.equal(result.diagnostics.at(-1)?.severity, "warning", "errors are listed first");
  assert.equal(parseCommandDiagnostics({ stdout: "All tests passed\n", stderr: "" }), null);
});
