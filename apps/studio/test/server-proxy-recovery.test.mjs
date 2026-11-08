import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";

test("upstream disconnect after response headers does not crash Studio", { timeout: 15_000 }, async () => {
  const upstream = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    response.write("{");
    setTimeout(() => response.destroy(), 50);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const studio = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: String(port), MY_MATE_API_GATEWAY_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  studio.stdout.on("data", chunk => { log += chunk; });
  studio.stderr.on("data", chunk => { log += chunk; });
  try {
    const ready = await Promise.race([
      new Promise(resolve => { studio.stdout.on("data", () => { if (log.includes("listening on")) resolve(true); }); }),
      new Promise(resolve => setTimeout(() => resolve(false), 5_000)),
    ]);
    assert.equal(ready, true, log);
    const address = `http://127.0.0.1:${port}`;
    await fetch(`${address}/api/test`).then(response => response.text()).catch(() => {});
    assert.equal(studio.exitCode, null, log);
    assert.equal((await fetch(address)).status, 200);
    assert.doesNotMatch(log, /ERR_HTTP_HEADERS_SENT/);
  } finally {
    studio.kill();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});
