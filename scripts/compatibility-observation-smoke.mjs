import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-compat-observation-"));
const port = Number(process.env.MY_MATE_COMPATIBILITY_SMOKE_PORT || (4400 + (process.pid % 300)));
const baseUrl = `http://127.0.0.1:${port}`;
const tsxLoader = pathToFileURL(path.join(
  repoRoot,
  "services",
  "control-plane",
  "node_modules",
  "tsx",
  "dist",
  "loader.mjs",
)).href;
const serverScript = path.join(repoRoot, "services", "control-plane", "src", "server.ts");
const outputArg = process.argv.find((value) => value.startsWith("--output="));
const outputPath = outputArg
  ? path.resolve(repoRoot, outputArg.slice("--output=".length))
  : null;

function childEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)/i.test(key)) delete env[key];
  }
  return {
    ...env,
    PORT: String(port),
    MY_MATE_PUBLIC_BASE_URL: baseUrl,
    MY_MATE_DATA_DIR: dataDir,
    MY_MATE_STORAGE_BACKEND: "file-json",
    MY_MATE_ALLOW_DEV_IDENTITY: "1",
    MY_MATE_RUNTIME_DISPATCHER: "local",
    MY_MATE_EXECUTION_ADAPTER: "local",
    MY_MATE_DESKTOP_RUNTIME: "1",
    MY_MATE_DESKTOP_PRODUCT_INTELLIGENCE: "0",
    MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "0",
    MY_MATE_DESKTOP_STARTUP_SCHEDULE_SCAN: "0",
    MY_MATE_STARTUP_RECOVERY_GRACE_MS: "1000",
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // The server binds after module initialization and recovery setup.
    }
    await wait(100);
  }
  throw new Error(`Control Plane did not become healthy at ${baseUrl}.`);
}

async function requestJson(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-my-mate-workspace-id": "default",
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${pathname} returned non-JSON (${response.status}).`);
  }
  if (!response.ok) {
    throw new Error(`${pathname} returned ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

let child;
const logs = [];
try {
  child = spawn(process.execPath, [
    "--experimental-sqlite",
    "--import",
    tsxLoader,
    serverScript,
  ], {
    cwd: path.join(repoRoot, "services", "control-plane"),
    env: childEnvironment(),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  await waitForHealth();
  const catalogBefore = await requestJson("/api/agents");
  const started = await requestJson(
    "/api/agents/workflow-migration/compatibility-observation/start",
    { method: "POST", body: "{}" },
  );
  const rehearsal = await requestJson(
    "/api/agents/workflow-migration/backup-restore-rehearsal",
    { method: "POST", body: JSON.stringify({ evidence_ref: "fixture:compatibility-observation-smoke/not-production" }) },
  );
  const catalogAfter = await requestJson("/api/agents");
  const effectiveness = await requestJson("/api/execution-effectiveness");
  const result = {
    schema_version: 1,
    kind: "my-mate.compatibility-observation-smoke",
    generated_at: new Date().toISOString(),
    workspace_id: "default",
    isolation: {
      data_dir: "temporary-and-removed-after-run",
      port,
      external_provider_requests: 0,
    },
    before: {
      compatibility_mode: catalogBefore.workflow_migration?.compatibility_mode || null,
      removal_ready: catalogBefore.workflow_migration?.removal_ready || false,
      fallback_read_telemetry: catalogBefore.workflow_migration?.fallback_read_telemetry || null,
    },
    observation_start: started,
    backup_restore_rehearsal: rehearsal,
    after: {
      compatibility_mode: catalogAfter.workflow_migration?.compatibility_mode || null,
      removal_ready: catalogAfter.workflow_migration?.removal_ready || false,
      removal_gate: catalogAfter.workflow_migration?.removal_gate || null,
      fallback_read_telemetry: catalogAfter.workflow_migration?.fallback_read_telemetry || null,
    },
    execution_effectiveness: effectiveness,
    interpretation: {
      observation_window_satisfied: Boolean(catalogAfter.workflow_migration?.fallback_read_telemetry?.observation_window_days && catalogAfter.workflow_migration?.fallback_read_telemetry?.agent_dag_only_observation_days_elapsed >= catalogAfter.workflow_migration?.fallback_read_telemetry?.observation_window_days),
      live_samples_available: (effectiveness.metrics || []).some((metric) => metric.samples > 0),
      deletion_allowed: Boolean(catalogAfter.workflow_migration?.removal_ready),
    },
  };
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const tail = logs.join("").slice(-4000);
  throw new Error(`${error instanceof Error ? error.message : String(error)}\n${tail}`);
} finally {
  await stop(child);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
