import assert from "node:assert/strict";
import test from "node:test";
import { resolveIsolationMode, spawnIsolated } from "../src/spawn-isolated.js";
import { quoteWindowsArgument } from "../src/windows-job-object.js";

test("isolation policy selection", () => {
  assert.equal(resolveIsolationMode({ platform: "linux", env: {} }), "native");
  assert.equal(resolveIsolationMode({ platform: "darwin", env: { NODE_ENV: "production" } }), "native");
  assert.equal(resolveIsolationMode({ platform: "win32", env: {} }), "job_object");
  assert.equal(resolveIsolationMode({ platform: "win32", env: { MY_MATE_EXECUTION_PROFILE: "trusted-local" } }), "job_object");
  assert.equal(resolveIsolationMode({ platform: "win32", env: { NODE_ENV: "production" } }), "container_required");
  assert.equal(resolveIsolationMode({ platform: "win32", env: { MY_MATE_EXECUTION_PROFILE: "restricted" } }), "container_required");
});

test("container_required fails closed", async () => {
  await assert.rejects(spawnIsolated("x", [], { mode: "container_required" }), { code: "native_isolation_unavailable" });
});

test("windows argument quoting", () => {
  assert.equal(quoteWindowsArgument("a b"), '"a b"');
  assert.equal(quoteWindowsArgument('a"b'), '"a\\"b"');
  const bs = String.fromCharCode(92);
  assert.equal(quoteWindowsArgument(`C:${bs}x y${bs}`), `"C:${bs}x y${bs}${bs}"`);
});

test("isolated stdout is observable before exit and preserves split UTF-8", async () => {
  const script = [
    "process.stdout.write(Buffer.from([0xe4]));",
    "setTimeout(() => process.stdout.write(Buffer.from([0xb8, 0xad, 10])), 50);",
    "setInterval(() => {}, 1000);",
  ].join("");
  const controller = new AbortController();
  const chunks: string[] = [];
  const result = await spawnIsolated(process.execPath, ["-e", script], {
    timeoutMs: 20_000,
    signal: controller.signal,
    onStdout: chunk => {
      chunks.push(chunk);
      controller.abort();
    },
  });
  assert.deepEqual(chunks, ["\u4e2d\n"]);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, null);
});

test("Job Object kills the process tree on timeout", { skip: process.platform !== "win32", timeout: 60_000 }, async () => {
  const grandchild = "setInterval(()=>{},1000)";
  const parent = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});console.log('PID:'+c.pid);setInterval(()=>{},1000)`;
  const result = await spawnIsolated(process.execPath, ["-e", parent], { mode: "job_object", timeoutMs: 12_000 });
  const pid = Number(/PID:(\d+)/u.exec(result.stdout)?.[1]);
  assert.ok(pid > 0, `no grandchild pid: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, true);
  await new Promise((r) => setTimeout(r, 1_000));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false, "grandchild survived job close");
});
