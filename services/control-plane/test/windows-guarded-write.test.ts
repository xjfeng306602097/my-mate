import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeWindowsWorkspaceFile } from "../src/windows-guarded-write.js";

for (const scenario of ["empty", "stale", "nonzero"] as const) test(`Windows guarded write rejects ${scenario === "empty" ? "an" : "a"} ${scenario} acknowledgement`, async () => {
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawnSync;
  try {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = ((_command: string, _args: readonly string[] | undefined, options?: { input?: string | Buffer }) => {
      const receipt = String(JSON.parse(String(options?.input || "{}")).receipt || "");
      return { status: scenario === "nonzero" ? 1 : 0, signal: null, output: [], pid: 1,
        stdout: scenario === "empty" ? "" : `my-mate-guarded-write:${scenario === "stale" ? "stale-receipt" : receipt}\n`, stderr: "", error: undefined };
    }) as unknown as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    const { invokeWindowsGuardedWriter } = await import(`../src/windows-guarded-write.js?invalid-receipt=${scenario}-${Date.now()}`);
    assert.throws(
      () => invokeWindowsGuardedWriter("test-writer.exe", "C:\\workspace", "result.txt", "private payload"),
      (error: unknown) => (error as { code?: string; message?: string }).code === "workspace_guarded_write_failed" && (error as Error).message.includes(scenario === "empty" ? "acknowledgement=missing" : scenario === "stale" ? "acknowledgement=mismatched" : "status=1"),
    );
  } finally {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = original;
    syncBuiltinESMExports();
  }
});

test("Windows guarded write accepts only its matching receipt", async () => {
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawnSync;
  let receipt = "";
  try {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = ((_command: string, _args: readonly string[] | undefined, options?: { input?: string | Buffer }) => {
      receipt = String(JSON.parse(String(options?.input || "{}")).receipt || "");
      return { status: 0, signal: null, output: [], pid: 1, stdout: `my-mate-guarded-write:${receipt}\n`, stderr: "", error: undefined };
    }) as unknown as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    const { invokeWindowsGuardedWriter } = await import(`../src/windows-guarded-write.js?matching-receipt=${Date.now()}`);
    assert.doesNotThrow(() => invokeWindowsGuardedWriter("test-writer.exe", "C:\\workspace", "result.txt", "private payload"));
    assert.match(receipt, /^[0-9a-f-]{36}$/u);
  } finally {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = original;
    syncBuiltinESMExports();
  }
});

test("Windows guarded write retries a clean process that returned no receipt", async () => {
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawnSync;
  let attempts = 0;
  try {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = ((_command: string, _args: readonly string[] | undefined, options?: { input?: string | Buffer }) => {
      attempts += 1;
      const receipt = String(JSON.parse(String(options?.input || "{}")).receipt || "");
      return { status: 0, signal: null, output: [], pid: attempts, stdout: attempts === 1 ? "" : `my-mate-guarded-write:${receipt}\n`, stderr: "", error: undefined };
    }) as unknown as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    const { invokeWindowsGuardedWriter } = await import(`../src/windows-guarded-write.js?retrying-receipt=${Date.now()}`);
    assert.doesNotThrow(() => invokeWindowsGuardedWriter("test-writer.exe", "C:\\workspace", "result.txt", "private payload"));
    assert.equal(attempts, 2);
  } finally {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = original;
    syncBuiltinESMExports();
  }
});

test("native Windows guarded writes return matching receipts and exact bytes across parallel processes", { skip: process.platform !== "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-native-write-"));
  const helperUrl = new URL("../src/windows-guarded-write.ts", import.meta.url).href;
  const payload = Buffer.from("Native parallel delivery\n中文\u0000\xff", "utf8");
  try {
    const results = await Promise.allSettled(Array.from({ length: 4 }, (_, worker) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { writeWindowsWorkspaceFile } from ${JSON.stringify(helperUrl)};
        const [root, worker, content] = process.argv.slice(1);
        for (let index = 0; index < 4; index += 1) {
          writeWindowsWorkspaceFile(root, worker + '/result-' + index + '.bin', Buffer.from(content, 'base64'));
        }
      `, root, String(worker), payload.toString("base64")], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Native writer exited ${code}: ${stderr}`)));
    })));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    for (let worker = 0; worker < 4; worker += 1) {
      const directory = path.join(root, String(worker));
      assert.equal(fs.readdirSync(directory).length, 4, "No abandoned staging files remain.");
      for (let index = 0; index < 4; index += 1) assert.deepEqual(fs.readFileSync(path.join(directory, `result-${index}.bin`)), payload);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("native Windows helper rejects junction ancestors and hard-linked targets without changing outside bytes", { skip: process.platform !== "win32" }, () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-native-link-"));
  const root = path.join(fixture, "root");
  const outside = path.join(fixture, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const existing = path.join(outside, "original.txt");
  fs.writeFileSync(existing, "outside original");
  fs.linkSync(existing, path.join(root, "linked.txt"));
  fs.symlinkSync(outside, path.join(root, "junction"), "junction");
  try {
    const failedClosed = (error: unknown) => (error as { code?: string }).code === "workspace_guarded_write_failed";
    assert.throws(() => writeWindowsWorkspaceFile(root, "linked.txt", "must not replace"), failedClosed);
    assert.throws(() => writeWindowsWorkspaceFile(root, "junction/new.txt", "must not escape"), failedClosed);
    assert.equal(fs.readFileSync(existing, "utf8"), "outside original");
    assert.equal(fs.readFileSync(path.join(root, "linked.txt"), "utf8"), "outside original");
    assert.deepEqual(fs.readdirSync(outside), ["original.txt"]);
    assert.deepEqual(fs.readdirSync(root).sort(), ["junction", "linked.txt"]);
  } finally {
    fs.unlinkSync(path.join(root, "junction"));
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
