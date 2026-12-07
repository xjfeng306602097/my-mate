import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { registerWorkspaceTerminalRoutes } from "../src/routes/workspace-terminal-routes.js";
import {
  isLocalTerminalExecutionAllowed,
  resolveTerminalCwd,
  truncateTerminalOutput,
  WorkspaceTerminalHost,
  type DockerTerminalShellAdapter,
  type LocalTerminalCommandInput,
} from "../src/workspace-terminal-host.js";

function createTempWorkspace(): { baseDir: string; workspaceRoot: string; siblingRoot: string; cleanup: () => void } {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-terminal-test-"));
  const workspaceRoot = path.join(baseDir, "workspace");
  const siblingRoot = path.join(baseDir, "workspace-outside");
  fs.mkdirSync(path.join(workspaceRoot, "src", "nested"), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "README.md"), "# demo\n", "utf8");
  fs.mkdirSync(siblingRoot, { recursive: true });
  return {
    baseDir,
    workspaceRoot: fs.realpathSync(workspaceRoot),
    siblingRoot: fs.realpathSync(siblingRoot),
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }),
  };
}

async function startRouteServer(
  host: WorkspaceTerminalHost,
  workspaces: Record<string, string | null>,
  knownSessions?: Set<string>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  registerWorkspaceTerminalRoutes(app, {
    host,
    resolveWorkspaceRoot: (sessionId) => workspaces[sessionId] ?? null,
    resolveSessionExists: knownSessions ? (sessionId) => knownSessions.has(sessionId) : undefined,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral HTTP port.");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("resolveTerminalCwd allows navigation within workspace and blocks traversal, sibling-prefix, and symlink escapes", () => {
  const fixture = createTempWorkspace();
  try {
    const srcDir = resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, "src");
    assert.equal(srcDir, path.join(fixture.workspaceRoot, "src"));

    const nestedDir = resolveTerminalCwd(fixture.workspaceRoot, srcDir, "nested");
    assert.equal(nestedDir, path.join(fixture.workspaceRoot, "src", "nested"));

    // Navigate back up within workspace
    assert.equal(resolveTerminalCwd(fixture.workspaceRoot, nestedDir, "../.."), fixture.workspaceRoot);

    // Empty and ~ return workspace root
    assert.equal(resolveTerminalCwd(fixture.workspaceRoot, nestedDir, ""), fixture.workspaceRoot);
    assert.equal(resolveTerminalCwd(fixture.workspaceRoot, nestedDir, "~"), fixture.workspaceRoot);

    // Reject parent traversal outside workspace root
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, ".."),
      { code: "terminal_cwd_outside_workspace" },
    );
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, srcDir, "../.."),
      { code: "terminal_cwd_outside_workspace" },
    );

    // Reject sibling directory sharing workspaceRoot prefix
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, fixture.siblingRoot),
      { code: "terminal_cwd_outside_workspace" },
    );

    // Reject symlink / junction escaping workspace root
    const linkPath = path.join(fixture.workspaceRoot, "escape-link");
    fs.symlinkSync(fixture.siblingRoot, linkPath, process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, "escape-link"),
      { code: "terminal_cwd_outside_workspace" },
    );

    // Reject file target and missing directory inside workspace
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, "README.md"),
      { code: "terminal_cwd_not_directory" },
    );
    assert.throws(
      () => resolveTerminalCwd(fixture.workspaceRoot, fixture.workspaceRoot, "missing-dir"),
      { code: "terminal_cwd_not_found" },
    );
  } finally {
    fixture.cleanup();
  }
});

test("truncateTerminalOutput bounds output length and flags truncation", () => {
  const short = truncateTerminalOutput("hello", 100);
  assert.deepEqual(short, { text: "hello", truncated: false });

  const long = truncateTerminalOutput("x".repeat(250), 100);
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 100);
  assert.match(long.text, /truncated at 100 characters/);

  const tiny = truncateTerminalOutput("abcdef", 4);
  assert.deepEqual(tiny, { text: "abcd", truncated: true });
});

test("WorkspaceTerminalHost executes commands, tracks cd safely, bounds output and history ring buffer", async () => {
  const fixture = createTempWorkspace();
  try {
    let clock = 1_700_000_000_000;
    const calls: LocalTerminalCommandInput[] = [];
    const host = new WorkspaceTerminalHost({
      env: () => ({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "trusted-local" }),
      now: () => {
        clock += 10;
        return clock;
      },
      maxHistoryEntries: 3,
      maxOutputChars: 120,
      localRunner: async (input) => {
        calls.push(input);
        if (input.command === "big") {
          return { stdout: "A".repeat(200), stderr: "err-detail", exitCode: 0, timedOut: false };
        }
        return { stdout: `ran:${input.command} in ${path.basename(input.cwd)}`, stderr: "", exitCode: 0, timedOut: false };
      },
    });

    // Built-in cd updates cwd
    const cdOk = await host.exec({ sessionId: "s1", workspaceRoot: fixture.workspaceRoot, command: "cd src" });
    assert.equal(cdOk.exit_code, 0);
    assert.equal(cdOk.cwd, path.join(fixture.workspaceRoot, "src"));
    assert.equal(calls.length, 0);

    // Built-in cd outside workspace fails cleanly without changing cwd
    const cdEscape = await host.exec({ sessionId: "s1", workspaceRoot: fixture.workspaceRoot, command: "cd ../.." });
    assert.equal(cdEscape.exit_code, 1);
    assert.match(cdEscape.stderr, /outside the authorized workspace root/i);
    assert.equal(cdEscape.cwd, path.join(fixture.workspaceRoot, "src"));

    // Command runs in updated cwd
    const run1 = await host.exec({ sessionId: "s1", workspaceRoot: fixture.workspaceRoot, command: "echo hi" });
    assert.equal(run1.exit_code, 0);
    assert.equal(run1.stdout, "ran:echo hi in src");
    assert.equal(calls[0]?.cwd, path.join(fixture.workspaceRoot, "src"));

    // Large output is truncated while preserving stderr detail; history ring buffer caps at 3
    const big = await host.exec({ sessionId: "s1", workspaceRoot: fixture.workspaceRoot, command: "big" });
    assert.equal(big.truncated, true);
    assert.ok(big.stdout.length + big.stderr.length <= 120);
    assert.equal(big.stderr, "err-detail");

    const snapshot = host.getHistory("s1", fixture.workspaceRoot);
    assert.equal(snapshot.workspace_available, true);
    assert.equal(snapshot.running, false);
    assert.equal(snapshot.cwd, path.join(fixture.workspaceRoot, "src"));
    assert.equal(snapshot.entries.length, 3);
    assert.deepEqual(
      snapshot.entries.map((entry) => entry.command),
      ["cd ../..", "echo hi", "big"],
    );

    // Close clears history and resets cwd
    const closed = await host.closeSession("s1");
    assert.equal(closed.closed, true);
    const afterClose = host.getHistory("s1", fixture.workspaceRoot);
    assert.equal(afterClose.entries.length, 0);
    assert.equal(afterClose.cwd, fixture.workspaceRoot);
  } finally {
    fixture.cleanup();
  }
});

test("WorkspaceTerminalHost fails closed in production or non-trusted-local profiles when Docker shell is unavailable", async () => {
  const fixture = createTempWorkspace();
  try {
    assert.equal(isLocalTerminalExecutionAllowed({ NODE_ENV: "production" }), false);
    assert.equal(isLocalTerminalExecutionAllowed({ NODE_ENV: "production", MY_MATE_EXECUTION_PROFILE: "trusted-local" }), false);
    assert.equal(isLocalTerminalExecutionAllowed({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "restricted" }), false);
    assert.equal(isLocalTerminalExecutionAllowed({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "unrestricted" }), false);
    assert.equal(isLocalTerminalExecutionAllowed({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "trusted-local" }), true);

    let localInvoked = false;
    const prodHost = new WorkspaceTerminalHost({
      env: () => ({ NODE_ENV: "production" }),
      localRunner: async () => {
        localInvoked = true;
        return { stdout: "should-not-run", stderr: "", exitCode: 0, timedOut: false };
      },
    });
    await assert.rejects(
      prodHost.exec({ sessionId: "s-prod", workspaceRoot: fixture.workspaceRoot, command: "echo hi" }),
      { code: "terminal_isolation_unavailable", statusCode: 403 },
    );
    assert.equal(localInvoked, false);

    const restrictedHost = new WorkspaceTerminalHost({
      env: () => ({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "restricted" }),
      localRunner: async () => {
        localInvoked = true;
        return { stdout: "should-not-run", stderr: "", exitCode: 0, timedOut: false };
      },
    });
    await assert.rejects(
      restrictedHost.exec({ sessionId: "s-restricted", workspaceRoot: fixture.workspaceRoot, command: "echo hi" }),
      { code: "terminal_isolation_unavailable", statusCode: 403 },
    );
    assert.equal(localInvoked, false);

    // Production DOES work when persistent Docker shell is configured
    const dockerCalls: Array<{ command: string; cwd?: string }> = [];
    let dockerClosedSessions = 0;
    const dockerShell: DockerTerminalShellAdapter = {
      exec: async (input) => {
        dockerCalls.push({ command: input.command, cwd: input.cwd });
        return { stdout: "docker-ok\n", stderr: "" };
      },
      closeSession: async () => {
        dockerClosedSessions += 1;
        return 1;
      },
    };
    const dockerProdHost = new WorkspaceTerminalHost({
      env: () => ({ NODE_ENV: "production", MY_MATE_EXECUTION_PROFILE: "restricted" }),
      dockerShell,
    });
    await dockerProdHost.exec({ sessionId: "s-docker", workspaceRoot: fixture.workspaceRoot, command: "cd src" });
    const entry = await dockerProdHost.exec({ sessionId: "s-docker", workspaceRoot: fixture.workspaceRoot, command: "ls" });
    assert.equal(entry.stdout, "docker-ok\n");
    assert.equal(entry.exit_code, 0);
    assert.deepEqual(dockerCalls, [{ command: "ls", cwd: "/workspace/src" }]);
    await dockerProdHost.closeSession("s-docker");
    assert.equal(dockerClosedSessions, 1);
  } finally {
    fixture.cleanup();
  }
});

test("registerWorkspaceTerminalRoutes serves history, exec, close, and enforces validation and workspace binding", async () => {
  const fixture = createTempWorkspace();
  const host = new WorkspaceTerminalHost({
    env: () => ({ NODE_ENV: "development", MY_MATE_EXECUTION_PROFILE: "trusted-local" }),
    localRunner: async (input) => ({
      stdout: `ok:${input.command}`,
      stderr: "",
      exitCode: input.command === "fail" ? 2 : 0,
      timedOut: false,
    }),
  });
  const server = await startRouteServer(
    host,
    { "sess-1": fixture.workspaceRoot, "sess-unbound": null },
    new Set(["sess-1", "sess-unbound"]),
  );

  try {
    // Unknown session -> 404
    const missing = await fetch(`${server.baseUrl}/api/sessions/unknown/terminal/history`);
    assert.equal(missing.status, 404);

    // Unbound session history -> workspace_available: false
    const unboundHist = await fetch(`${server.baseUrl}/api/sessions/sess-unbound/terminal/history`);
    assert.equal(unboundHist.status, 200);
    const unboundBody = (await unboundHist.json()) as { workspace_available: boolean; entries: unknown[] };
    assert.equal(unboundBody.workspace_available, false);
    assert.deepEqual(unboundBody.entries, []);

    // Unbound session exec -> 409
    const unboundExec = await fetch(`${server.baseUrl}/api/sessions/sess-unbound/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "pwd" }),
    });
    assert.equal(unboundExec.status, 409);

    // Empty command -> 400
    const emptyExec = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "   " }),
    });
    assert.equal(emptyExec.status, 400);

    // Invalid timeout -> 400
    const badTimeout = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo hi", timeout_seconds: -5 }),
    });
    assert.equal(badTimeout.status, 400);

    // Valid exec -> 200 with TerminalEntry
    const execRes = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "npm test", timeout_seconds: 15 }),
    });
    assert.equal(execRes.status, 200);
    const entry = (await execRes.json()) as { entry_id: string; command: string; stdout: string; exit_code: number };
    assert.match(entry.entry_id, /^term_/);
    assert.equal(entry.command, "npm test");
    assert.equal(entry.stdout, "ok:npm test");
    assert.equal(entry.exit_code, 0);

    // History returns recorded entry
    const histRes = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/history`);
    assert.equal(histRes.status, 200);
    const hist = (await histRes.json()) as {
      session_id: string;
      cwd: string;
      running: boolean;
      workspace_available: boolean;
      entries: Array<{ command: string }>;
    };
    assert.equal(hist.session_id, "sess-1");
    assert.equal(hist.cwd, fixture.workspaceRoot);
    assert.equal(hist.running, false);
    assert.equal(hist.workspace_available, true);
    assert.equal(hist.entries.length, 1);
    assert.equal(hist.entries[0]?.command, "npm test");

    // Close clears history
    const closeRes = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/close`, { method: "POST" });
    assert.equal(closeRes.status, 200);
    const closedBody = (await closeRes.json()) as { session_id: string; closed: boolean };
    assert.deepEqual(closedBody, { session_id: "sess-1", closed: true });

    const histAfter = await fetch(`${server.baseUrl}/api/sessions/sess-1/terminal/history`);
    const histAfterBody = (await histAfter.json()) as { entries: unknown[] };
    assert.equal(histAfterBody.entries.length, 0);
  } finally {
    await server.close();
    fixture.cleanup();
  }
});
