import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-process-restart-"));
const statePath = path.join(dataDir, "process-restart-state.json");
const port = Number(process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_PORT || (4300 + (process.pid % 500)));
const workerId = `worker-process-restart-${process.pid}`;
const runId = `run-process-restart-${process.pid}`;
const workerSpoolDir = path.join(dataDir, "worker-spool");
const workspaceDir = path.join(dataDir, "workspace");
const controlPlaneTsxLoader = pathToFileURL(path.join(repoRoot, "services", "control-plane", "node_modules", "tsx", "dist", "loader.mjs")).href;
const workerTsx = path.join(repoRoot, "services", "runtime-worker", "node_modules", "tsx", "dist", "cli.mjs");
const hubScript = path.join(repoRoot, "services", "control-plane", "scripts", "runtime-worker-process-restart-hub.ts");
const workerDaemon = path.join(repoRoot, "services", "runtime-worker", "src", "daemon.ts");
const controlPlaneNodeArgs = ["--experimental-sqlite", "--import", controlPlaneTsxLoader];

fs.mkdirSync(workspaceDir, { recursive: true });

function baseEnv() {
  return {
    ...process.env,
    MY_MATE_DATA_DIR: dataDir,
    MY_MATE_STORAGE_BACKEND: "file-json",
    MY_MATE_RUNTIME_PROCESS_SMOKE_STATE: statePath,
    MY_MATE_RUNTIME_PROCESS_SMOKE_PORT: String(port),
    MY_MATE_RUNTIME_PROCESS_SMOKE_WORKER_ID: workerId,
    MY_MATE_RUNTIME_PROCESS_SMOKE_RUN_ID: runId,
  };
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return {};
  }
}

async function waitForState(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState();
    if (predicate(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for process restart smoke state: ${JSON.stringify(readState())}`);
}

async function waitForWorkerRecordStatus(status, timeoutMs = 5000) {
  const workerPath = path.join(dataDir, "runtime-workers", `${encodeURIComponent(workerId)}.json`);
  return waitForState((state) => {
    if (state.worker_status === status) return true;
    try {
      const record = JSON.parse(fs.readFileSync(workerPath, "utf8"));
      if (record.status === status) {
        state.worker_status = record.status;
        return true;
      }
    } catch {
      // The Hub may not have persisted its first registration yet.
    }
    return false;
  }, timeoutMs);
}

async function waitForPortClosed(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/health`);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Runtime process smoke port ${port} remained occupied after Hub shutdown.`);
}

function spawnNode(label, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(`[${label}:stdout] ${chunk}`));
  child.stderr.on("data", (chunk) => output.push(`[${label}:stderr] ${chunk}`));
  child.on("error", (error) => output.push(`[${label}:error] ${error instanceof Error ? error.stack || error.message : String(error)}\n`));
  child.on("exit", (code, signal) => output.push(`[${label}:exit] code=${code ?? "null"} signal=${signal ?? "null"}\n`));
  child.captureOutput = () => output.join("");
  return child;
}

function runSeed() {
  const result = spawnSync(process.execPath, [...controlPlaneNodeArgs, hubScript, "seed"], {
    cwd: repoRoot,
    env: baseEnv(),
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`Process restart smoke seed failed:\n${result.stdout}\n${result.stderr}`);
  }
  return readState();
}

async function stop(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill(signal);
  await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
}

let firstHub;
let secondHub;
let worker;
try {
  const seeded = runSeed();
  const token = seeded.token;
  if (!token) throw new Error("Process restart smoke did not persist a worker token.");

  firstHub = spawnNode("hub-1", [...controlPlaneNodeArgs, hubScript, "first"], baseEnv());
  await waitForState((state) => state.listening === true);

  worker = spawnNode("worker", [workerTsx, workerDaemon], {
    ...baseEnv(),
    PORT: String(port + 1),
    MY_MATE_MANAGER_WS_URL: `ws://127.0.0.1:${port}/ws/runtime-workers/${encodeURIComponent(workerId)}`,
    MY_MATE_WORKER_ID: workerId,
    MY_MATE_WORKER_TOKEN: token,
    MY_MATE_WORKER_SPOOL_DIR: workerSpoolDir,
    MY_MATE_WORKSPACE: workspaceDir,
    MY_MATE_RUNTIME_WORKER_RECONNECT_DELAY_MS: "100",
    MY_MATE_RUNTIME_WORKER_DEBUG: "1",
  });
  await waitForWorkerRecordStatus("connected", 5000);
  await waitForState((state) => state.status === "waiting", 15000);

  // Kill the first Hub process at the restart boundary. The Worker remains
  // alive and must reconnect to a fresh Hub instance on the same port.
  await stop(firstHub, "SIGKILL");
  firstHub = null;
  await waitForPortClosed();

  secondHub = spawnNode("hub-2", [...controlPlaneNodeArgs, hubScript, "second"], baseEnv());
  await waitForState((state) => state.phase === "second" && state.listening === true, 5000);
  const completed = await waitForState((state) => state.status === "completed", 20000);
  if (!Array.isArray(completed.events) || !completed.events.includes("worker.waiting_human") || !completed.events.includes("worker.completed")) {
    throw new Error(`Process restart smoke did not observe waiting and completed events: ${JSON.stringify(completed)}`);
  }
  console.log(JSON.stringify({
    status: "passed",
    worker_id: workerId,
    run_id: runId,
    events: completed.events,
    last_sequence: completed.last_sequence,
    resumed: completed.resumed,
  }, null, 2));
} catch (error) {
  const logs = [firstHub, secondHub, worker].filter(Boolean).map((child) => child.captureOutput?.() || "").join("\n");
  throw new Error(`${error instanceof Error ? error.message : String(error)}\n${logs}`);
} finally {
  await Promise.all([stop(firstHub), stop(secondHub), stop(worker)]);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
