import assert from "node:assert/strict";
import test from "node:test";
import { extractAttemptIsolated } from "../src/web-document-reader.js";
import { spawnIsolated, type SpawnIsolatedOptions } from "../src/spawn-isolated.js";

const windowsOnly = { skip: process.platform !== "win32" };

test("reader parser runs inside a Job Object and reports it", windowsOnly, async () => {
  let mode = "";
  await assert.rejects(extractAttemptIsolated(Buffer.from("%PDF-invalid"), "pdf", async (file, args, options) => {
    const result = await spawnIsolated(file, args, { ...options, mode: "job_object" });
    mode = result.mode;
    return result;
  }), { code: "web_document_unreadable" });
  assert.equal(mode, "job_object");
});

test("reader timeout kills the whole job tree", windowsOnly, async () => {
  let childPid = 0;
  await assert.rejects(extractAttemptIsolated(Buffer.from("x"), "pdf", async (file, _args, options: SpawnIsolatedOptions = {}) => {
    const script = 'const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(c.pid);setInterval(()=>{},1000)';
    const pending = spawnIsolated(file, ["-e", script], { ...options, mode: "job_object", timeoutMs: 4000 });
    const result = await pending;
    childPid = Number(result.stdout.trim().split("\n")[0]);
    return result;
  }), { code: "web_document_timeout" });
  assert.ok(childPid > 0);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.throws(() => process.kill(childPid, 0), "grandchild must die with the job");
});
