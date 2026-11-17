import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stopHarnessProcess } from "../src/harness/process-tree.js";

test("Windows harness cleanup removes the owned child tree and releases its working directory", { skip: process.platform !== "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-tree-"));
  const pidFile = path.join(root, "child.pid");
  const code = `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:process.cwd(),stdio:'ignore',windowsHide:true});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ["-e", code], { cwd: root, stdio: "ignore", windowsHide: true });
  try {
    const end = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(fs.existsSync(pidFile), true);
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
    await stopHarnessProcess(child);
    assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    assert.equal(fs.existsSync(root), false);
  } finally {
    await stopHarnessProcess(child);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
