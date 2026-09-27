import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import test from "node:test";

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
    const { writeWindowsWorkspaceFile } = await import(`../src/windows-guarded-write.js?invalid-receipt=${scenario}-${Date.now()}`);
    assert.throws(
      () => writeWindowsWorkspaceFile("C:\\workspace", "result.txt", "private payload"),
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
    const { writeWindowsWorkspaceFile } = await import(`../src/windows-guarded-write.js?matching-receipt=${Date.now()}`);
    assert.doesNotThrow(() => writeWindowsWorkspaceFile("C:\\workspace", "result.txt", "private payload"));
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
    const { writeWindowsWorkspaceFile } = await import(`../src/windows-guarded-write.js?retrying-receipt=${Date.now()}`);
    assert.doesNotThrow(() => writeWindowsWorkspaceFile("C:\\workspace", "result.txt", "private payload"));
    assert.equal(attempts, 2);
  } finally {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = original;
    syncBuiltinESMExports();
  }
});
