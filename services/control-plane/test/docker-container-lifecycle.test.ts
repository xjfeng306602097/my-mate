import assert from "node:assert/strict";
import test from "node:test";
import { runDockerContainer } from "../src/docker-container-lifecycle.js";

function state(running: boolean, exitCode = 0): { stdout: string; stderr: string } {
  return { stdout: JSON.stringify({ Running: running, ExitCode: exitCode }), stderr: "" };
}

test("Docker lifecycle removes its UUID-named container after success and container failure", async () => {
  const calls: string[][] = [];
  for (const exitCode of [0, 7]) {
    calls.length = 0;
    const execution = runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: 1_000,
      namePrefix: "my-mate-test",
      options: {},
      execute: async (_executable, args) => {
        calls.push(args);
        if (args[0] === "inspect") return state(false, exitCode);
        if (args[0] === "logs") return { stdout: "worker output", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    if (exitCode === 0) await execution;
    else await assert.rejects(() => execution, (error: unknown) => (error as { code?: number }).code === 7);
    const name = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    assert.match(name, /^my-mate-test-[0-9a-f-]{36}$/u);
    assert.deepEqual(calls.at(-1), ["rm", "--force", name]);
  }
});

test("Docker lifecycle preserves application argv that looks like a Docker option", async () => {
  const calls: string[][] = [];
  await runDockerContainer({
    executable: "docker-test",
    args: ["run", "--rm", "--entrypoint", "echo", "image", "--rm"],
    timeoutMs: 1_000,
    namePrefix: "my-mate-test",
    options: {},
    execute: async (_executable, args) => {
      calls.push(args);
      if (args[0] === "inspect") return state(false);
      if (args[0] === "logs") return { stdout: "--rm", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  const create = calls.find((args) => args[0] === "create");
  assert.ok(create);
  assert.deepEqual(create.slice(-2), ["image", "--rm"]);
  assert.equal(create.filter((value) => value === "--rm").length, 1);
});

test("Docker lifecycle force-removes a container after timeout or abort", async () => {
  for (const aborted of [false, true]) {
    const calls: string[][] = [];
    const controller = new AbortController();
    const execution = runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: aborted ? 1_000 : 0,
      namePrefix: "my-mate-test",
      options: {},
      signal: controller.signal,
      execute: async (_executable, args) => {
        calls.push(args);
        if (args[0] === "create" && aborted) controller.abort(Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }));
        if (args[0] === "inspect") return state(true);
        return { stdout: "", stderr: "" };
      },
    });
    await assert.rejects(() => execution, (error: unknown) => (error as { code?: string }).code === (aborted ? "ABORT_ERR" : "ETIMEDOUT"));
    const name = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    assert.deepEqual(calls.at(-1), ["rm", "--force", name]);
  }
});

test("Docker lifecycle does not start a created container after its deadline expires", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    () => runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: 0,
      namePrefix: "my-mate-test",
      options: {},
      execute: async (_executable, args) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "ETIMEDOUT",
  );
  assert.equal(calls.some((args) => args[0] === "start"), false);
  assert.equal(calls.at(-1)?.[0], "rm");
});

test("Docker lifecycle force-removes a container when log collection fails", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    () => runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: 1_000,
      namePrefix: "my-mate-test",
      options: {},
      execute: async (_executable, args) => {
        calls.push(args);
        if (args[0] === "inspect") return state(false);
        if (args[0] === "logs") throw Object.assign(new Error("logs unavailable"), { code: "EIO" });
        return { stdout: "", stderr: "" };
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "EIO",
  );
  assert.equal(calls.at(-1)?.[0], "rm");
});

test("Docker lifecycle does not report completion when force removal fails", async () => {
  await assert.rejects(
    () => runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: 1_000,
      namePrefix: "my-mate-test",
      options: {},
      execute: async (_executable, args) => {
        if (args[0] === "inspect") return state(false);
        if (args[0] === "rm") throw Object.assign(new Error("cleanup failed"), { code: "EIO" });
        return { stdout: "", stderr: "" };
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "docker_container_cleanup_failed",
  );
});

test("Docker lifecycle preserves a missing daemon before creation instead of replacing it with cleanup failure", async () => {
  const calls: string[] = [];
  const unavailable = Object.assign(new Error("Docker daemon unavailable"), { code: 1,
    stderr: "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine" });
  await assert.rejects(() => runDockerContainer({ executable: "docker-test", args: ["run", "--rm", "image"],
    timeoutMs: 1_000, namePrefix: "my-mate-test", options: {}, execute: async (_executable, args) => {
      calls.push(args[0]!);
      throw unavailable;
    } }), error => error === unavailable);
  assert.deepEqual(calls, ["create"]);
});

test("Docker lifecycle never starts a container when create times out and still recovers its name", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    () => runDockerContainer({
      executable: "docker-test",
      args: ["run", "--rm", "image"],
      timeoutMs: 1_000,
      namePrefix: "my-mate-test",
      options: {},
      execute: async (_executable, args) => {
        calls.push(args);
        if (args[0] === "create") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        throw Object.assign(new Error("No such container"), { stderr: "No such container" });
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "ETIMEDOUT",
  );
  assert.equal(calls.some((args) => args[0] === "start"), false);
  assert.equal(calls.filter((args) => args[0] === "rm").length, 3);
});

test("Docker lifecycle still cleans up ambiguous create failures mentioning the Docker engine", async () => {
  for (const failure of [new Error("Docker engine returned an unexpected response"),
    Object.assign(new Error("failed to connect to the docker API: request timed out"), { code: "ETIMEDOUT", killed: true })]) {
    const calls: string[] = [];
    await assert.rejects(() => runDockerContainer({ executable: "docker-test", args: ["run", "--rm", "image"],
      timeoutMs: 1_000, namePrefix: "my-mate-test", options: {}, execute: async (_executable, args) => {
        calls.push(args[0]!);
        if (args[0] === "create") throw failure;
        return { stdout: "", stderr: "" };
      } }), error => error === failure);
    assert.deepEqual(calls, ["create", "rm"]);
  }
});

test("Docker lifecycle retains cleanup and the primary cause if the daemon disappears after creation", async () => {
  const calls: string[] = [];
  const failure = new Error("Cannot connect to the Docker daemon");
  await assert.rejects(() => runDockerContainer({ executable: "docker-test", args: ["run", "--rm", "image"],
    timeoutMs: 1_000, namePrefix: "my-mate-test", options: {}, execute: async (_executable, args) => {
      calls.push(args[0]!);
      if (args[0] !== "create") throw failure;
      return { stdout: "", stderr: "" };
    } }), (error: unknown) => error instanceof AggregateError && error.cause === failure
      && (error as AggregateError & { code: string }).code === "docker_container_cleanup_failed");
  assert.deepEqual(calls, ["create", "start", "rm"]);
});
