import { spawn } from "node:child_process";
import http from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const executable = process.env.MY_MATE_PACKAGED_DESKTOP_EXE?.trim();
if (!executable) throw new Error("MY_MATE_PACKAGED_DESKTOP_EXE must name an existing Electron executable.");
const appDir = process.env.MY_MATE_DESKTOP_APP_DIR?.trim();
if (appDir && !existsSync(path.join(appDir, "package.json"))) throw new Error("MY_MATE_DESKTOP_APP_DIR must name an Electron app directory containing package.json.");

const durationMs = Number(process.env.MY_MATE_LIFECYCLE_PROBE_DURATION_MS || "15000");
if (!Number.isSafeInteger(durationMs) || durationMs < 5_000) {
  throw new Error("MY_MATE_LIFECYCLE_PROBE_DURATION_MS must be an integer of at least 5000.");
}
const uiDriver = process.env.MY_MATE_LIFECYCLE_UI_DRIVER?.trim();
const driverMode = process.env.MY_MATE_LIFECYCLE_DRIVER_MODE || "spawn";
const directCdp = process.env.MY_MATE_LIFECYCLE_DIRECT_CDP === "1";
const visible = process.env.MY_MATE_LIFECYCLE_VISIBLE === "1";

const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const runRoot = path.join(root, "tmp", "desktop-harness-acceptance", "lifecycle", stamp);
const profile = path.join(runRoot, "profile");
const portBase = Number(process.env.MY_MATE_LIFECYCLE_PORT_BASE || "20120");
const cdpPort = Number(process.env.MY_MATE_LIFECYCLE_CDP_PORT || String(portBase + 3));
if (!Number.isSafeInteger(portBase) || portBase < 1 || portBase > 65_533 || !Number.isSafeInteger(cdpPort) || cdpPort < 1 || cdpPort > 65_535) {
  throw new Error("Lifecycle probe ports must be valid integers.");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function probe(url) {
  const startedAt = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
    return { url, ok: response.ok, status: response.status, elapsed_ms: Date.now() - startedAt };
  } catch (error) {
    return { url, ok: false, error: error instanceof Error ? error.message : String(error), elapsed_ms: Date.now() - startedAt };
  }
}

function stopTree(child) {
  if (!child.pid) return Promise.resolve();
  return new Promise((resolve) => {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    killer.once("close", resolve);
    killer.once("error", resolve);
  });
}

async function runDirectCdpProbe(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) })).json();
  const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!page) throw new Error("No CDP page target.");
  const socket = new CdpWebSocket(page.webSocketDebuggerUrl);
  const message = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket timeout")), 5_000);
    socket.once("open", () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1+1", returnByValue: true } })));
    socket.once("message", (raw) => { clearTimeout(timer); resolve(JSON.parse(String(raw))); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  const result = await message;
  return { socket, value: result.result?.result?.value };
}

const controlServer = http.createServer((_request, response) => {
  response.writeHead(204);
  response.end();
});
const stdout = [];
const stderr = [];
const driverStdout = [];
const driverStderr = [];
let desktop;
let driver;
let driverResult;
let driverPromise;
let directCdpResult;
let directCdpSocket;
const evidence = {
  scope: appDir ? "same-process source Electron lifecycle probe" : "same-process packaged Electron lifecycle probe",
  started_at: new Date().toISOString(),
  executable: path.resolve(executable),
  app_dir: appDir ? path.resolve(appDir) : null,
  profile,
  ports: { control_plane: portBase, api_gateway: portBase + 1, studio: portBase + 2, cdp: cdpPort },
  samples: [],
};
const evidencePath = path.join(runRoot, "lifecycle.json");

try {
  await mkdir(profile, { recursive: true });
  const controlPort = await listen(controlServer);
  const controlUrl = `http://127.0.0.1:${controlPort}/`;
  const launchRecordPath = path.join(runRoot, "desktop-instance.json");
  await writeFile(launchRecordPath, JSON.stringify({ port_base: portBase, cdp_port: cdpPort, profile, executable: path.resolve(executable), app_dir: appDir ? path.resolve(appDir) : null }, null, 2));

  evidence.samples.push({ phase: "before_desktop", control: await probe(controlUrl) });
  const env = {
    ...process.env,
    MY_MATE_DATA_DIR: path.join(profile, "runtime"),
    MY_MATE_STORAGE_BACKEND: "sqlite",
    MY_MATE_PROVIDER_SECRET_KEY: "desktop-acceptance-fixture-secret-key-at-least-32",
    MY_MATE_DESKTOP_PORT_BASE: String(portBase),
    MY_MATE_DESKTOP_CDP_PORT: String(cdpPort),
    MY_MATE_DESKTOP_DISABLE_GPU: "1",
  };
  const desktopArgs = appDir ? [path.resolve(appDir), `--user-data-dir=${profile}`] : [`--user-data-dir=${profile}`];
  desktop = spawn(path.resolve(executable), desktopArgs, { cwd: root, env, windowsHide: !visible, stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", (chunk) => stdout.push(String(chunk)));
  desktop.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  desktop.once("error", (error) => { evidence.spawn_error = error.message; });

  const until = Date.now() + durationMs;
  while (Date.now() < until) {
    const sample = {
      at: new Date().toISOString(),
      control: await probe(controlUrl),
      studio: await probe(`http://127.0.0.1:${portBase + 2}/`),
      cdp: await probe(`http://127.0.0.1:${cdpPort}/json/version`),
      desktop_pid: desktop.pid || null,
      desktop_exit_code: desktop.exitCode,
      driver_pid: driver?.pid || null,
      driver_result: driverResult || null,
    };
    evidence.samples.push(sample);
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
    if (directCdp && directCdpResult === undefined && sample.studio.ok && sample.cdp.ok) {
      try {
        const result = await runDirectCdpProbe(cdpPort);
        directCdpSocket = result.socket;
        directCdpResult = { ok: true, value: result.value, connection: "held_open" };
      } catch (error) {
        directCdpResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      evidence.direct_cdp = directCdpResult;
      await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
    }
    if (uiDriver && !driver && sample.studio.ok && sample.cdp.ok) {
      const driverPath = path.resolve(root, uiDriver);
      const driverEnvironment = {
        ...env,
        MY_MATE_DESKTOP_PID: String(desktop.pid || ""),
        MY_MATE_DESKTOP_LAUNCH_RECORD: launchRecordPath,
        MY_MATE_DESKTOP_E2E_GATEWAY_URL: `http://127.0.0.1:${portBase + 1}`,
        MY_MATE_DESKTOP_URL: `http://127.0.0.1:${portBase + 2}`,
      };
      if (driverMode === "import") {
        Object.assign(process.env, driverEnvironment);
        driver = { pid: null };
        driverPromise = import(`${pathToFileURL(driverPath).href}?lifecycle=${encodeURIComponent(stamp)}`)
          .then(async (module) => {
            if (typeof module.runDesktopConversationResilienceE2e === "function") await module.runDesktopConversationResilienceE2e();
            driverResult = { code: 0, signal: null };
          })
          .catch((error) => { driverResult = { error: error instanceof Error ? error.message : String(error) }; });
      } else driver = spawn(process.execPath, [driverPath], {
        cwd: root,
        env: driverEnvironment,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (driverMode !== "import") {
        driver.stdout.on("data", (chunk) => driverStdout.push(String(chunk)));
        driver.stderr.on("data", (chunk) => driverStderr.push(String(chunk)));
        driver.once("error", (error) => { driverResult = { error: error.message }; });
        driver.once("close", (code, signal) => { driverResult = { code, signal }; });
      }
    }
    if (driverResult) break;
    await delay(1_000);
  }
} finally {
  if (driver && driverMode !== "import" && !driverResult) await stopTree(driver);
  if (driverPromise) await driverPromise;
  if (desktop) await stopTree(desktop);
  await close(controlServer);
  evidence.finished_at = new Date().toISOString();
  evidence.desktop_stdout = stdout.join("").slice(-20_000);
  directCdpSocket?.close();
  evidence.desktop_stderr = stderr.join("").slice(-20_000);
  evidence.direct_cdp = directCdpResult;
  evidence.driver = uiDriver ? { path: uiDriver, result: driverResult || { error: "timed out" }, stdout: driverStdout.join("").slice(-20_000), stderr: driverStderr.join("").slice(-20_000) } : null;
  await mkdir(runRoot, { recursive: true });
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  console.log(evidencePath);
}
