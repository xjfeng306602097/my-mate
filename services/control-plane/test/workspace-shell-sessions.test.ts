import assert from "node:assert/strict";
import test from "node:test";
import { recoverWorkspaceShellContainers, shellQuote, WorkspaceShellSessions, wrapShellScript } from "../src/workspace-shell-sessions.js";

function harness(extra: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  let clock = 1_000;
  const manager = new WorkspaceShellSessions({
    docker: async (_bin, args) => { calls.push(args); return { stdout: "", stderr: "" }; },
    capture: async (args) => { calls.push(args); return { stdout: "ok", stderr: "" }; },
    now: () => clock, idleTtlMs: 1_000, maxLifetimeMs: 10_000, maxSessionsPerUser: 2, ...extra,
  });
  const base = { sessionId: "s1", userId: "u1", workspaceRoot: "/w", dependencyCache: "/c", network: "none" as const };
  return { manager, calls, base, tick: (ms: number) => { clock += ms; } };
}
const runs = (calls: string[][]) => calls.filter((a) => a[0] === "run");

test("shell container is reused and hardened", async () => {
  const { manager, calls, base } = harness();
  await manager.exec({ ...base, command: "cd src" });
  await manager.exec({ ...base, command: "pwd" });
  assert.equal(runs(calls).length, 1);
  const run = runs(calls)[0]!;
  for (const flag of ["--read-only", "--cap-drop", "no-new-privileges", "--label", "my-mate.runtime=workspace-shell"]) assert.ok(run.includes(flag), flag);
  assert.equal(run[run.indexOf("--network") + 1], "none");
  assert.equal(calls.filter((a) => a[0] === "exec").length, 3, "two commands plus one bash probe");
});

test("network policy change creates a new container, never upgrades in place", async () => {
  const { manager, calls, base } = harness({ maxSessionsPerUser: 4 });
  await manager.exec({ ...base, command: "true" });
  await manager.exec({ ...base, network: "public", command: "true" });
  assert.equal(runs(calls).length, 2);
  assert.equal(manager.size, 2);
  assert.notEqual(runs(calls)[0]![runs(calls)[0]!.indexOf("--network") + 1], runs(calls)[1]![runs(calls)[1]!.indexOf("--network") + 1]);
});

test("idle TTL and max lifetime remove containers", async () => {
  const { manager, calls, base, tick } = harness();
  await manager.exec({ ...base, command: "true" });
  tick(2_000);
  assert.equal(await manager.reap(), 1);
  assert.ok(calls.some((a) => a[0] === "rm"));
  await manager.exec({ ...base, command: "true" });
  assert.equal(runs(calls).length, 2);
});

test("per-user limit and close cleanup", async () => {
  const { manager, base } = harness();
  await manager.exec({ ...base, workspaceRoot: "/a", sessionId: "a", command: "true" });
  await manager.exec({ ...base, workspaceRoot: "/b", sessionId: "b", command: "true" });
  await assert.rejects(manager.exec({ ...base, workspaceRoot: "/c1", sessionId: "c", command: "true" }), { code: "workspace_shell_limit" });
  assert.equal(await manager.closeSession("a"), 1);
  assert.equal(manager.size, 1);
});

test("execs in one shell are serialized and timeout drops the container", async () => {
  const order: string[] = [];
  const { manager, base } = harness({ capture: async (args: string[]) => {
    const tag = args.join(" ").includes("first") ? "first" : "second";
    order.push(`start-${tag}`); await new Promise((r) => setTimeout(r, tag === "first" ? 30 : 1)); order.push(`end-${tag}`);
    return { stdout: "", stderr: "" };
  } });
  await Promise.all([manager.exec({ ...base, command: "first" }), manager.exec({ ...base, command: "second" })]);
  assert.deepEqual(order, ["start-first", "end-first", "start-second", "end-second"]);
  const t = harness({ capture: async () => { throw Object.assign(new Error("t"), { code: "ETIMEDOUT" }); } });
  await assert.rejects(t.manager.exec({ ...t.base, command: "sleep 9" }));
  assert.equal(t.manager.size, 0);
});

test("startup recovery removes labelled orphans; scripts persist cwd/env", async () => {
  const removed: string[] = [];
  const result = await recoverWorkspaceShellContainers(async (_b, args) => {
    if (args[0] === "ps") return { stdout: "my-mate-shell-1\nmy-mate-shell-2\n", stderr: "" };
    removed.push(args[2]!); return { stdout: "", stderr: "" };
  });
  assert.deepEqual(result.removed, removed);
  assert.equal(removed.length, 2);
  assert.match(wrapShellScript("echo hi"), /trap .*export -p.*EXIT/su);
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test("shell probes bash once per container and falls back to sh", async () => {
  for (const [stdout, expected] of [["/usr/bin/bash\n", "bash"], ["", "sh"]] as const) {
    const calls: string[][] = [];
    const manager = new WorkspaceShellSessions({
      docker: async (_bin, args) => { calls.push(args); return { stdout: args.includes("command -v bash") ? stdout : "", stderr: "" }; },
      capture: async (args) => { calls.push(args); return { stdout: "ok", stderr: "" }; },
    });
    const base = { sessionId: "s1", userId: "u1", workspaceRoot: "/w", dependencyCache: "/c", network: "none" as const };
    const first = await manager.exec({ ...base, command: "echo hi" });
    await manager.exec({ ...base, command: "echo again" });
    assert.equal(first.shell, expected);
    assert.equal(calls.filter((a) => a.includes("command -v bash")).length, 1);
    const exec = calls.filter((a) => a[0] === "exec" && !a.includes("command -v bash"))[0]!;
    assert.ok(exec.includes(expected === "bash" ? "-lc" : "-c"));
    assert.ok(exec.includes(expected));
  }
});
