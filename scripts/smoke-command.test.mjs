import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { executeSmokeCommand } from "./smoke-command.mjs";

test("smoke commands preserve output and reject failed or timed-out processes", async () => {
  const output = await executeSmokeCommand(process.execPath, ["-e", "console.log('ready')"]);
  assert.equal(output.stdout.trim(), "ready");
  await assert.rejects(
    executeSmokeCommand(process.execPath, ["-e", "console.error('failed'); process.exit(2)"]),
    (error) => error.code === 2 && error.stderr.includes("failed"),
  );
  await assert.rejects(
    executeSmokeCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 100 }),
    (error) => error.killed === true,
  );
});

test("waiting for a smoke command processes expired HTTP sockets before the next mutation", { timeout: 15_000 }, async () => {
  const serverSource = `
    const http = require('node:http');
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') posts++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ posts }));
    });
    server.keepAliveTimeout = 5000;
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `;
  const server = spawn(process.execPath, ["-e", serverSource], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  try {
    const [port] = await once(server, "message", { signal: AbortSignal.timeout(5000) });
    const url = `http://127.0.0.1:${port}`;
    await (await fetch(url, { signal: AbortSignal.timeout(3000) })).json();
    // Let fetch return its connection to the idle pool before the child runs.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await executeSmokeCommand(process.execPath, ["-e", "setTimeout(() => {}, 6100)"]);
    const response = await fetch(url, {
      method: "POST", body: "{}", signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { posts: 1 });
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  }
});
