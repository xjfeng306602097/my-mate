import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

for (const backend of ["file-json", "sqlite"]) for (const point of ["before", "after"]) {
  test(`hard crash ${point} external commit requires reconciliation (${backend})`, { timeout: 40_000 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "side-effect-crash-"));
    let commits = 0;
    const server = http.createServer((_request, response) => {
      commits += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ receipt: `external-${commits}` }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const launch = (mode: string) => {
      const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "test/fixtures/side-effect-crash-worker.ts", mode, directory, endpoint, point], {
        windowsHide: true, env: { ...process.env, MY_MATE_DATA_DIR: path.join(directory, "data"), MY_MATE_STORAGE_BACKEND: backend, MY_MATE_SQLITE_PATH: path.join(directory, "data.sqlite3"), MY_MATE_ALLOW_DEV_IDENTITY: "1" }, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
      const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        child.once("error", reject); child.once("close", code => resolve({ code, output }));
      });
      return { child, done };
    };
    const first = launch("execute");
    try {
      const deadline = Date.now() + 20_000;
      while (!fs.existsSync(path.join(directory, "ready"))) {
        if (first.child.exitCode !== null) assert.fail((await first.done).output);
        assert.ok(Date.now() < deadline, "No durable in-flight action reached the crash point");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(commits, point === "before" ? 0 : 1);
      first.child.kill("SIGKILL"); await first.done;
      const recovered = launch("recover");
      const timer = setTimeout(() => recovered.child.kill("SIGKILL"), 15_000);
      const result = await recovered.done.finally(() => clearTimeout(timer));
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /"blocked_before_reconciliation":true/u);
      assert.equal(commits, 1, "The external operation must commit once across crashes, reconciliation and repeated calls");
    } finally {
      if (first.child.exitCode === null && first.child.signalCode === null) { first.child.kill("SIGKILL"); await first.done; }
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}
