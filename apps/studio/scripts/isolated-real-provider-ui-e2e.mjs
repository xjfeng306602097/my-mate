import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdir, copyFile, writeFile, readFile, open } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const root = path.resolve(import.meta.dirname, "../../..");
const sourceRoot = process.env.MY_MATE_ISOLATED_E2E_SOURCE_ROOT ? path.resolve(process.env.MY_MATE_ISOLATED_E2E_SOURCE_ROOT) : root;
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/isolated-real-provider-ui-e2e", stamp);
const resumeProfile = process.env.MY_MATE_HUMAN_E2E_RESUME_PROFILE || process.env.MY_MATE_SMALL_E2E_RESUME_PROFILE;
const resumeSession = process.argv.find(argument => argument.startsWith("--resume="));
assert.ok(!resumeSession || /^--resume=sess_[A-Za-z0-9_]+$/u.test(resumeSession));
const profile = resumeProfile ? path.resolve(resumeProfile) : path.join(root, "tmp/isolated-real-provider-ui-e2e", stamp);
const data = path.join(profile, "runtime");
const portBase = Number(process.env.MY_MATE_ISOLATED_E2E_PORT_BASE || 4690);
assert.ok(Number.isInteger(portBase) && portBase >= 1024 && portBase <= 65532, "Isolated E2E requires four valid unprivileged ports");
const studio = `http://127.0.0.1:${portBase + 2}/`;
const cdp = `http://127.0.0.1:${portBase + 3}`;
const connectionId = process.env.MY_MATE_TEST_PROVIDER_CONNECTION_ID || "deepseek";
const humanLoopReal = process.argv.includes("--human-loop-real");
const resumeWeb = resumeSession && process.argv.includes("--web-recovery");
const resumeChild = resumeSession && process.argv.includes("--normal-collaboration") && process.argv.includes("--child-tool-trace");
assert.ok(!resumeProfile || (humanLoopReal || resumeWeb || resumeChild) && profile.startsWith(`${path.join(root, "tmp/isolated-real-provider-ui-e2e")}${path.sep}`), "Resume only a previous isolated UI profile with an explicit recovery mode");
assert.ok(!resumeSession || resumeProfile, "A resumed Session requires its original isolated profile");
const connectionIds = humanLoopReal ? ["deepseek", "quya-api"] : [connectionId];
const nativeSearch = process.env.MY_MATE_TEST_NATIVE_WEB_SEARCH === "1";
assert.match(connectionId, /^[a-z0-9_-]+$/iu);
assert.ok(!nativeSearch || process.argv.includes("--web-lookup"), "Native search is a web-lookup test mode");
const reviewerFanIn = process.argv.includes("--reviewer-fan-in");
const systemFanIn = process.argv.includes("--system-fan-in");
assert.ok(!systemFanIn || !process.argv.some(argument => ["--reviewer-fan-in", "--web-recovery", "--followup-recovery"].includes(argument)), "System fan-in is an independent local-only mode");
const evidence = { scope: `Isolated source Electron; real ${connectionId}; UI input and approval; production database read-only`, connection_id: connectionId, native_search_requested: nativeSearch, output, profile, studio, cdp, copied_configuration: [], ok: false };
if (systemFanIn) evidence.system_fan_in = { pressure_48k_coverage: false, previous_reviewer_fan_in_failures_unchanged: true };
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let desktop;
let log;
let fanInManifestPath;
try {
  await mkdir(output, { recursive: true });
  await mkdir(data, { recursive: true });
  if (humanLoopReal) {
    const runFile = promisify(execFile);
    const version = process.env.MY_MATE_RUNTIME_WORKER_RELEASE_VERSION || JSON.parse(await readFile(path.join(root, "services/runtime-worker/package.json"), "utf8")).version;
    const image = process.env.MY_MATE_RUNTIME_WORKER_IMAGE || `${process.env.MY_MATE_RUNTIME_WORKER_IMAGE_REPOSITORY || "my-mate-runtime-worker"}:${version}`;
    const engine = await runFile("docker", ["info", "--format", "{{.ServerVersion}}"], { windowsHide: true, timeout: 20000 });
    const runtime = await runFile("docker", ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=512m", "--env", "HOME=/tmp", "--entrypoint", "sh", image,
      "-c", "node --version && python3 --version && python3 -m venv /tmp/preflight-venv && /tmp/preflight-venv/bin/python -m pip --version && chromium --version && chromium --headless --no-sandbox --disable-dev-shm-usage --disable-gpu --dump-dom about:blank"], { windowsHide: true, timeout: 60000 });
    assert.match(runtime.stdout, /<html[\s>]/iu, "Chromium must actually launch under the command sandbox, not merely report its version");
    evidence.environment_preflight = { engine: engine.stdout.trim(), image, versions: runtime.stdout.trim(), browser_launch: "passed", browser_business_e2e: "not_run" };
    await writeFile(path.join(output, "environment-preflight.json"), JSON.stringify(evidence.environment_preflight, null, 2));
  }
  for (let port = portBase; port <= portBase + 3; port += 1) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(resolve));
    });
  }
  if (!resumeProfile) {
  const source = new DatabaseSync(path.join(root, "services/control-plane/data/_storage/control-plane.sqlite3"), { readOnly: true });
  try {
    const rows = source.prepare("select path, parent_path, json_text from json_records where parent_path in ('provider-connections','provider-secrets','provider-definitions','model-deployments','agent-definitions') or parent_path like 'agent-versions/default-agent%'").all();
    for (const row of rows) {
      const record = JSON.parse(row.json_text);
      const selected = connectionIds.some(id => row.path === `provider-connections/${id}.json` || row.path === `provider-secrets/${id}.json`)
        || row.path === "agent-definitions/default-agent.json"
        || row.parent_path.startsWith("agent-versions/default-agent")
        || (row.parent_path === "provider-definitions" && connectionIds.some(id => record.provider_id === `provider_${id.replaceAll("-", "_")}`))
        || (row.parent_path === "model-deployments" && connectionIds.includes(record.provider_connection_id));
      if (!selected) continue;
      const target = path.resolve(data, row.path);
      assert.ok(target.startsWith(`${data}${path.sep}`), "Configuration path escaped isolated data directory");
      await mkdir(path.dirname(target), { recursive: true });
      if (nativeSearch && row.path === `provider-connections/${connectionId}.json`) {
        record.protocol = "openai-responses";
        record.metadata = { ...record.metadata, native_web_search: true };
      }
      await writeFile(target, JSON.stringify(record), { mode: 0o600 });
      evidence.copied_configuration.push(row.path);
    }
    for (const id of connectionIds) {
      assert.ok(evidence.copied_configuration.includes(`provider-connections/${id}.json`));
      assert.ok(evidence.copied_configuration.includes(`provider-secrets/${id}.json`));
    }
  } finally {
    source.close();
  }
  await copyFile(path.join(process.env.APPDATA, "@my-mate/desktop/control-plane-provider-key.json"), path.join(profile, "control-plane-provider-key.json"));
  await copyFile(path.join(process.env.APPDATA, "@my-mate/desktop/Local State"), path.join(profile, "Local State"));
  const workspace = path.join(profile, "test-workspace");
  await mkdir(workspace, { recursive: true });
  if (reviewerFanIn) {
    assert.ok(!process.argv.includes("--web-recovery"), "Reviewer fan-in is a local, offline workload");
    const files = [];
    await mkdir(path.join(workspace, "reviewer-fan-in"));
    for (let worker = 1; worker <= 4; worker += 1) {
      const workerId = `worker-${worker}`;
      const relativePath = `reviewer-fan-in/${workerId}.txt`;
      const head = `FAN_IN_HEAD_${worker}`;
      const tail = `FAN_IN_TAIL_${worker}_COMPLETE`;
      const common = "FAN_IN_COMMON_20261009_TEST_ONLY";
      const content = `${head}\nTEST_DATA_ONLY=true\nNOT_BUSINESS_DATA=true\nworker_id=${workerId}\ncommon=${common}\nshard_value=${worker * 101}\nexpected_shard_total=1010\n` +
        "这是独立审核压力回归的人工测试填充数据不代表任何真实业务事实请完整保留用于核对工具执行回执和依赖读取尾部完整性".repeat(100).slice(0, 4100) +
        `\n${tail}\n`;
      const bytes = Buffer.byteLength(content, "utf8");
      assert.ok(bytes >= 12 * 1024 && bytes <= 14 * 1024, "Fixture must exceed 48 KiB across four receipts without exceeding 16 KiB per worker");
      await writeFile(path.join(workspace, relativePath), content, "utf8");
      files.push({ worker_id: workerId, path: relativePath, head, tail, common, shard_value: worker * 101,
        size_bytes: bytes, sha256: createHash("sha256").update(content).digest("hex") });
    }
    fanInManifestPath = path.join(profile, "reviewer-fan-in-manifest.json");
    await writeFile(fanInManifestPath, JSON.stringify({ workspace, files }, null, 2));
    evidence.reviewer_fan_in = { fixture_manifest: fanInManifestPath, files, total_source_bytes: files.reduce((sum, file) => sum + file.size_bytes, 0) };
  }
  await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "real-provider-e2e-project", projects: [{ projectId: "real-provider-e2e-project", capabilityId: "real-provider-e2e-workspace", rootPath: workspace, name: "Real Provider UI E2E", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  evidence.initial_setup = `Provider credentials and ${reviewerFanIn ? "four test-only text files in" : "empty"} isolated Workspace configured before launch; no prebuilt DAG; all task creation and approvals through UI`;
  } else {
    if (humanLoopReal) assert.ok(process.env.MY_MATE_HUMAN_E2E_RESUME_EVIDENCE, "Resuming requires the recorded isolated UI evidence");
    await readFile(path.join(data, "_storage/control-plane.sqlite3"));
    evidence.initial_setup = "Resumed previous isolated profile without reseeding configuration, changing results or creating another plan";
  }
  const env = { ...process.env, MY_MATE_DATA_DIR: data, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_STORAGE_AUTO_MIGRATE: "true", MY_MATE_DESKTOP_USER_DATA_DIR: profile, MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.MY_MATE_PROVIDER_SECRET_KEY;
  delete env.MY_MATE_SQLITE_PATH;
  log = await open(path.join(output, "electron.log"), "w");
  const launchedAt = new Date().toISOString();
  evidence.source_root = sourceRoot;
  desktop = spawn(path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe"), [path.join(sourceRoot, "apps/desktop")], { cwd: sourceRoot, env, windowsHide: true, stdio: ["ignore", log.fd, log.fd] });
  evidence.desktop_pid = desktop.pid;
  const deadline = Date.now() + 120_000;
  let ready = false;
  while (Date.now() < deadline) {
    assert.equal(desktop.exitCode, null, "Isolated desktop exited during startup");
    const startup = (await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => ""))
      .split(/\r?\n/u).filter(line => line.slice(0, 24) >= launchedAt).join("\n");
    assert.ok(!startup.includes("startup-failed"), "Isolated desktop startup failed; see electron.log");
    if (startup.includes("studio-loaded")) { ready = true; break; }
    await delay(500);
  }
  assert.ok(ready, "Isolated desktop did not load current source Studio");
  evidence.source_started_at = new Date().toISOString();
  console.log(JSON.stringify({ studio, cdp, output, desktop_pid: desktop.pid, phase: "actual_ui_task" }));
  const driverPath = humanLoopReal ? "apps/studio/scripts/human-loop-real-provider-ui-e2e.mjs"
    : process.argv.includes("--planning-repair") ? "apps/studio/scripts/planning-repair-real-ui-e2e.mjs"
    : process.argv.some(argument => ["--model-picker", "--web-lookup", "--source-failure", "--tool-trace"].includes(argument)) ? "apps/studio/scripts/desktop-model-picker-regression-e2e.mjs" : "apps/studio/scripts/desktop-small-multiagent-e2e.mjs";
  const driver = spawn(process.execPath, [...(humanLoopReal ? ["--experimental-sqlite"] : []), path.join(root, driverPath), ...process.argv.filter(argument => argument === resumeSession || ["--web-recovery", "--optional-empty-source", "--followup-recovery", "--approve-existing-plan", "--reviewer-fan-in", "--system-fan-in", "--normal-collaboration", "--child-source-failure", "--child-tool-trace", "--expect-regression", "--web-lookup", "--source-failure", "--tool-trace"].includes(argument))], { cwd: root, windowsHide: true, env: { ...process.env, MY_MATE_SMALL_E2E_STUDIO_URL: studio, MY_MATE_SMALL_E2E_CDP_URL: cdp,
    MY_MATE_SMALL_E2E_ISOLATED_PROFILE: profile, MY_MATE_SMALL_E2E_DESKTOP_PID: String(desktop.pid), MY_MATE_SMALL_E2E_FAN_IN_MANIFEST: fanInManifestPath || "" }, stdio: ["ignore", "pipe", "pipe"] });
  let driverOutput = "";
  driver.stdout.on("data", chunk => { driverOutput += String(chunk); process.stdout.write(chunk); });
  driver.stderr.on("data", chunk => { driverOutput += String(chunk); process.stderr.write(chunk); });
  const exitCode = await new Promise((resolve, reject) => { driver.once("error", reject); driver.once("exit", resolve); });
  await writeFile(path.join(output, "ui-driver.log"), driverOutput);
  evidence.driver_exit_code = exitCode;
  assert.equal(exitCode, 0, "Actual UI real Provider task failed; see ui-driver.log and its failure screenshot");
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  if (desktop && !(process.argv.includes("--keep-open") && (evidence.ok || process.argv.includes("--keep-open-on-failure")))) {
    await new Promise(resolve => execFile("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true }, error => { evidence.cleanup = { pid: desktop.pid, ok: !error }; resolve(); }));
  } else if (desktop) {
    evidence.keep_open_requested = true;
    if (!evidence.ok && process.argv.includes("--keep-open-on-failure")) {
      console.log(JSON.stringify({ phase: "failure_retained_for_inspection", desktop_pid: desktop.pid, profile }));
      await new Promise(resolve => desktop.once("exit", resolve));
    }
    desktop.unref();
  }
  await log?.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
