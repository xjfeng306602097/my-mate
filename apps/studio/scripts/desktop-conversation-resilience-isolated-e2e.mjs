import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

// Launch the existing UI recovery scenario against a disposable Desktop.
// The test restarts services, so attaching to an everyday profile is unsafe.
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/desktop-resilience-isolated-e2e", stamp);
const profile = path.join(output, "profile");
const workspace = path.join(output, "workspace");
const portBase = 23560;
const evidence = { scope: "Source Electron with local deterministic Provider; renderer input and service restart", profile, workspace, port_base: portBase, cdp_port: portBase + 3, ok: false };
let desktop;
let scenario;
let desktopLog = "";
let scenarioLog = "";
let scenarioStdout = "";
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("close", resolve); killer.once("error", resolve);
  });
}
try {
  await Promise.all([mkdir(profile, { recursive: true }), mkdir(workspace, { recursive: true })]);
  for (let port = portBase; port <= portBase + 3; port += 1) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(resolve));
    });
  }
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "resilience-project", projects: [{ projectId: "resilience-project", capabilityId: "resilience-capability", rootPath: workspace, name: "Isolated resilience", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "resilience-isolated-fixture-secret-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1" };
  for (const key of ["ELECTRON_RUN_AS_NODE", "MY_MATE_CONTROL_PLANE_URL", "MY_MATE_DESKTOP_E2E_GATEWAY_URL", "MY_MATE_DESKTOP_URL", "MY_MATE_DESKTOP_LAUNCH_RECORD", "MY_MATE_E2E_ALLOW_PRIMARY_DESKTOP", "MY_MATE_DESKTOP_E2E_AUTO_APPROVE"]) delete env[key];
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let spawnError;
  desktop.once("error", (error) => { spawnError = error; });
  desktop.stdout.on("data", (chunk) => { desktopLog += String(chunk); });
  desktop.stderr.on("data", (chunk) => { desktopLog += String(chunk); });
  const deadline = Date.now() + 120_000;
  while (!(await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => "")).includes("studio-loaded")) {
    if (spawnError) throw spawnError;
    if (desktop.exitCode !== null || Date.now() > deadline) throw new Error("Isolated Desktop did not start.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const launchRecord = path.join(output, "launch.json");
  await writeFile(launchRecord, JSON.stringify(evidence));
  env.MY_MATE_DESKTOP_LAUNCH_RECORD = launchRecord;
  evidence.desktop_pid = desktop.pid;
  const code = await new Promise((resolve, reject) => {
    scenario = spawn(process.execPath, ["apps/studio/scripts/desktop-conversation-resilience-e2e.mjs"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => reject(new Error("Recovery scenario exceeded 8 minutes.")), 480_000);
    scenario.stdout.on("data", (chunk) => { scenarioLog += String(chunk); scenarioStdout += String(chunk); });
    scenario.stderr.on("data", (chunk) => { scenarioLog += String(chunk); });
    scenario.once("error", (error) => { clearTimeout(timer); reject(error); });
    scenario.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  evidence.scenario_exit_code = code;
  if (code !== 0) throw new Error(`Recovery scenario failed (${code}); see scenario.log.`);
  const summary = scenarioStdout.split(/\r?\n/u).find((line) => line.startsWith('{"ok":') && line.includes('"evidence_file":'));
  assert.ok(summary, "Recovery scenario must return its own evidence receipt.");
  const result = JSON.parse(summary);
  assert.equal(result.ok, true);
  const evidencePath = path.resolve(result.evidence_file);
  const relative = path.relative(path.join(root, "output/desktop-conversation-resilience-e2e"), evidencePath);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  const childEvidence = JSON.parse(await readFile(evidencePath, "utf8"));
  assert.equal(childEvidence.ok, true);
  assert.equal(childEvidence.desktop_endpoints.controlPlanePort, portBase);
  evidence.scenario_evidence = evidencePath;
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  await stop(scenario);
  await stop(desktop);
  await writeFile(path.join(output, "desktop.log"), desktopLog);
  await writeFile(path.join(output, "scenario.log"), scenarioLog);
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ ok: evidence.ok, evidence: path.join(output, "evidence.json"), error: evidence.error || null }, null, 2));
}
