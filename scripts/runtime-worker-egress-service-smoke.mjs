import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");
const runtimeWorkerDir = path.join(repoRoot, "services", "runtime-worker");
const tsx = path.join(runtimeWorkerDir, "node_modules", "tsx", "dist", "cli.mjs");
const probe = path.join(repoRoot, "scripts", "runtime-worker-egress-probe.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-egress-service-"));
const output = path.join(root, "probe.json");
const port = 4517 + (process.pid % 100);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startWorker(url, stubPort) {
  const child = spawn(process.execPath, [tsx, path.join(runtimeWorkerDir, "src", "daemon.ts")], {
    cwd: runtimeWorkerDir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PORT: String(port),
      MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "allowlist",
      MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST: `127.0.0.1:${stubPort}`,
      MY_MATE_EGRESS_PROBE_URL: url,
      MY_MATE_EGRESS_PROBE_OUTPUT: output,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(probe).href}`.trim(),
    },
  });
  child.stdoutText = "";
  child.stderrText = "";
  child.stdout.on("data", (chunk) => { child.stdoutText += chunk.toString(); });
  child.stderr.on("data", (chunk) => { child.stderrText += chunk.toString(); });
  return child;
}

async function waitForHealth() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return await response.json();
    } catch {}
    await wait(100);
  }
  throw new Error("Runtime Worker did not become healthy.");
}

async function readProbe() {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(output)) return JSON.parse(fs.readFileSync(output, "utf8"));
    await wait(50);
  }
  throw new Error("Runtime Worker egress probe did not produce evidence.");
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    wait(3_000),
  ]);
}

let stub;
let stubPort;
try {
  stub = http.createServer((_request, response) => {
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stubPort = stub.address().port;

  const cases = [
    {
      name: "allowlisted host is reachable",
      url: `http://127.0.0.1:${stubPort}/probe`,
      expected: "allowed",
    },
    {
      name: "non-allowlisted host is blocked",
      url: "https://blocked.example.test/probe",
      expected: "blocked",
    },
  ];
  const results = [];
  for (const item of cases) {
    fs.rmSync(output, { force: true });
    const worker = startWorker(item.url, stubPort);
    let health;
    try {
      health = await waitForHealth();
      const probeResult = await readProbe();
      if (probeResult.status !== item.expected) {
        throw new Error(`${item.name} expected ${item.expected}, got ${JSON.stringify(probeResult)}`);
      }
      results.push({
        name: item.name,
        expected: item.expected,
        actual: probeResult.status,
        probe_code: probeResult.code || null,
        health_status: health.status,
      });
    } catch (error) {
      throw new Error([
        error instanceof Error ? error.message : String(error),
        "--- Worker stdout ---",
        worker.stdoutText,
        "--- Worker stderr ---",
        worker.stderrText,
      ].join("\n"));
    } finally {
      await stop(worker);
    }
  }
  console.log(JSON.stringify({
    status: "passed",
    mode: "allowlist",
    service: "runtime-worker",
    results,
    credentials_used: false,
    temporary_worker_processes_cleaned_up: true,
  }, null, 2));
} finally {
  await new Promise((resolve) => stub?.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
}
