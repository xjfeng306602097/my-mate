import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startMockModel, FINAL_TEXT } from "./fixtures/headless-mock-model.mjs";
import { findSecretLeaks, flattenMessages, killTree, parseExecJson, peakRssMb, toolResultsFromBody, verifyHeadlessDelivery } from "./lib/headless-smoke-lib.mjs";
import { sourceBinding } from "./desktop-release-binding.mjs";

// Real Control Plane + Gateway + built CLI; scripted by default, existing verified provider with --live.
const root = path.resolve(import.meta.dirname, "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const started = Date.now();
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-headless-smoke-")));
const dataDir = path.join(tmp, "data");
const workspace = path.join(tmp, "roots", "ws");
const hookLog = path.join(tmp, "hook.log");
const MARKER = "AGENTS_MARKER_7f3a91c2 always greet politely";
const API_KEY = "headless-smoke-synthetic-key-0001";
let connectionId = "smoke-mock", model = "smoke-model";
const evidence = { ok: false, steps: [] };
let cp, gw, mock;
const direct = process.argv.includes("--direct");
const live = process.argv.includes("--live");
const INTERNAL_SECRET = "headless-smoke-internal-secret-0001";
const GATEWAY_TOKEN = "headless-smoke-gateway-token-0001";
const BRIDGE_TOKEN = "headless-smoke-desktop-bridge-0001";
const providerSecret = live ? process.env.MY_MATE_PROVIDER_SECRET_KEY : "headless-smoke-synthetic-secret-32-bytes";
const secrets = [API_KEY, GATEWAY_TOKEN, INTERNAL_SECRET, BRIDGE_TOKEN, providerSecret, process.env[process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV || ""]].filter(Boolean);
const redact = value => secrets.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), String(value));
const clientEnv = { ...process.env };
delete clientEnv.MY_MATE_PROVIDER_SECRET_KEY;
if (process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV) delete clientEnv[process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV];
const authHeaders = direct ? {} : { authorization: `Bearer ${GATEWAY_TOKEN}` };
const logs = [];

function build() {
  if (process.env.HEADLESS_SMOKE_SKIP_BUILD === "1") return;
  for (const args of [["run", "build:protocol"], ["--prefix", "apps/cli", "run", "build"]]) {
    const r = spawnSync(npm, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    if (r.status !== 0) throw new Error(`build failed: npm ${args.join(" ")}`);
  }
}
function resolveRipgrepPathSync() {
  try {
    const req = createRequire(path.join(root, "services", "control-plane", "package.json"));
    return fs.existsSync(req.resolve(`@vscode/ripgrep-${process.platform}-${process.arch}/bin/${process.platform === "win32" ? "rg.exe" : "rg"}`));
  } catch { return false; }
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(base, route, body, method = body === undefined ? "GET" : "POST", headers = authHeaders) {
  const r = await fetch(`${base}${route}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
  const value = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${method} ${route}: ${r.status} ${JSON.stringify(value)}`);
  return value;
}
function seedWorkspace() {
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".my-mate"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), `# Project\n\n${MARKER}.\n`);
  fs.writeFileSync(path.join(workspace, "src", "greeting.txt"), "hello world\n");
  fs.writeFileSync(path.join(workspace, "notes.txt"), "second file\n");
  const hookScript = path.join(tmp, "hook.mjs");
  fs.writeFileSync(hookScript, `import fs from "node:fs";fs.appendFileSync(${JSON.stringify(hookLog)},"hook-fired"+String.fromCharCode(10));`);
  fs.writeFileSync(path.join(workspace, ".my-mate", "hooks.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "*", type: "command", command: [process.execPath, hookScript], timeout_ms: 10000 }] } }));
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "commit", "-q", "-m", "init"]]) {
    assert.equal(spawnSync("git", args, { cwd: workspace }).status, 0, "Temporary repository setup failed");
  }
  return Object.fromEntries(["AGENTS.md", "notes.txt", ".my-mate/hooks.json"].map(file => [file, fs.readFileSync(path.join(workspace, file), "utf8")]));
}
async function startControlPlane(port) {
  cp = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "src/server.ts"], {
    cwd: path.join(root, "services", "control-plane"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    env: { ...process.env, NODE_ENV: "development", PORT: String(port), MY_MATE_DATA_DIR: dataDir, MY_MATE_SQLITE_PATH: path.join(dataDir, "_storage", "control-plane.sqlite3"), MY_MATE_STORAGE_BACKEND: live ? "file-json" : "sqlite", MY_MATE_ALLOW_DEV_IDENTITY: "1", MY_MATE_INTERNAL_AUTH_SECRET: direct ? "" : INTERNAL_SECRET, MY_MATE_DESKTOP_BRIDGE_TOKEN: BRIDGE_TOKEN, MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "0", MY_MATE_PROVIDER_SECRET_KEY: providerSecret || "", MY_MATE_MEMORY_SECRET_KEY: "headless-smoke-memory-synthetic-secret", MY_MATE_RUNTIME_DISPATCHER: "local", MY_MATE_EXECUTION_ADAPTER: "local", MY_MATE_ENABLE_LOCAL_EXECUTION: "true", MY_MATE_STARTUP_RECOVERY_GRACE_MS: "1000", MY_MATE_DESKTOP_CONTROL_DIR: path.join(dataDir, "desktop-control"), MY_MATE_HEADLESS_WORKSPACE_ROOTS: path.join(tmp, "roots"), MY_MATE_HEADLESS_APPROVALS: "1" },
  });
  cp.stdout.on("data", (v) => logs.push(String(v)));
  cp.stderr.on("data", (v) => logs.push(String(v)));
  for (let i = 0; i < 150; i++) {
    if (cp.exitCode !== null) throw new Error(`Control Plane exited ${cp.exitCode}: ${logs.slice(-6).join("")}`);
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch { /* booting */ }
    await sleep(400);
  }
  throw new Error("Control Plane did not become healthy");
}

async function startGateway(gwPort, cpPort) {
  gw = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: path.join(root, "services", "api-gateway"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    env: { ...clientEnv, NODE_ENV: "development", PORT: String(gwPort), MY_MATE_CONTROL_PLANE_BASE_URL: `http://127.0.0.1:${cpPort}`, MY_MATE_INTERNAL_AUTH_SECRET: INTERNAL_SECRET, MY_MATE_API_GATEWAY_API_KEY: GATEWAY_TOKEN, MY_MATE_API_GATEWAY_IDENTITIES_JSON: "", MY_MATE_ALLOW_DEV_IDENTITY: "", MY_MATE_DESKTOP_BRIDGE_TOKEN: BRIDGE_TOKEN },
  });
  gw.stdout.on("data", (v) => logs.push(String(v)));
  gw.stderr.on("data", (v) => logs.push(String(v)));
  for (let i = 0; i < 100; i++) {
    if (gw.exitCode !== null) throw new Error(`Gateway exited ${gw.exitCode}: ${logs.slice(-6).join("")}`);
    try { if ((await fetch(`http://127.0.0.1:${gwPort}/health`)).ok) return; } catch { /* booting */ }
    await sleep(300);
  }
  throw new Error("Gateway did not become healthy");
}

function runCli(base, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "apps", "cli", "dist", "src", "index.js"), "--base-url", base, ...(direct ? [] : ["--api-key", GATEWAY_TOKEN]), ...args], { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...clientEnv, MY_MATE_API_KEY: "", HOME: tmp, USERPROFILE: tmp } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (v) => { stdout += v; });
    child.stderr.on("data", (v) => { stderr += v; });
    const timer = setTimeout(() => killTree(child), 210_000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function main() {
  build();
  evidence.source_binding = sourceBinding(root);
  evidence.model_mode = live ? "live" : "scripted";
  const unchangedFiles = seedWorkspace();
  if (live) {
    assert.ok(providerSecret || process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV, "Live mode requires the existing provider vault key or MY_MATE_LIVE_PROVIDER_API_KEY_ENV");
    const { prepareLiveDataDir } = await import("../services/control-plane/scripts/bench/live-setup.ts");
    ({ connectionId, model } = prepareLiveDataDir(dataDir, root));
    const connectionPath = path.join(dataDir, "provider-connections", `${connectionId}.json`);
    const connection = JSON.parse(fs.readFileSync(connectionPath, "utf8"));
    connection.max_tool_rounds = 8;
    connection.max_output_tokens = 4096;
    fs.writeFileSync(connectionPath, JSON.stringify(connection));
    evidence.provider = { connection_id: connectionId, model, source_database_read_only: true };
  } else mock = await startMockModel();
  const port = await freePort();
  const cpBase = `http://127.0.0.1:${port}`;
  await startControlPlane(port);
  let base = cpBase;
  if (!direct) { const gwPort = await freePort(); await startGateway(gwPort, port); base = `http://127.0.0.1:${gwPort}`; }
  evidence.mode = direct ? "direct" : "gateway";
  evidence.steps.push("control-plane-up");
  if (!live) await api(base, "/api/registry/provider-connections", { connection_id: connectionId, name: "Headless smoke mock", agent_runtime: "codex", provider: "e2e-local", protocol: "openai-compatible", base_url: `http://127.0.0.1:${mock.port}`, models: [model], default_model: model, credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: API_KEY, status: "active" });
  const tested = await api(base, `/api/registry/provider-connections/${connectionId}/test`, { model });
  assert.equal(tested.verification.status, "verified", JSON.stringify(tested));
  const { session } = await api(base, "/api/sessions", { title: "headless smoke", created_by: "cli-exec", autonomy_mode: "assisted", provider_connection_id: connectionId, model });
  const sid = session.session_id;
  await api(base, `/api/sessions/${sid}/headless-workspace`, { path: workspace });
  {
    const hooks = await api(base, `/api/registry/workspace-hooks?session_id=${sid}`, undefined);
    assert.ok(hooks.present && hooks.digest, "hooks.json not detected");
    await api(base, "/api/registry/workspace-hooks/approve", { session_id: sid, digest: hooks.digest });
  }
  evidence.steps.push("provider-verified-hooks-approved");

  const task = "In this repository, use workspace_search to find hello world, workspace_glob to list **/*.txt, workspace_apply_patch to change src/greeting.txt from hello world to exactly hello patched world (keep its final newline), and workspace_read_text to read the patched file back. Run these four tools in that order. Leave every other file unchanged. Do not use commands, delegate, or browse. Do not apply the Change Set; the reviewer will do that. In the final reply include SMOKE_DONE and quote the entire line from AGENTS.md containing AGENTS_MARKER verbatim, including its full marker identifier.";
  const cli = await runCli(base, ["exec", "--cwd", workspace, "--resume", sid, "--connection", connectionId, "--model", model, "--autonomy", "assisted", "--auto-approve-safe", "--max-tool-calls", "12", "--timeout", "180", "--output", "json", "--quiet", task]);
  evidence.cli = { code: cli.code, stderr: cli.stderr.slice(0, 2000) };
  assert.equal(cli.code, 0, `exec exit ${cli.code}\n${cli.stdout}\n${cli.stderr}`);
  const summary = parseExecJson(cli.stdout);
  evidence.summary = summary;
  assert.equal(summary.status, "completed", JSON.stringify(summary));
  assert.ok(String(summary.final_message).includes("SMOKE_DONE"), "final message missing");
  const detail = await api(base, `/api/sessions/${sid}`);
  const actions = detail.conversation_actions || [];
  evidence.tool_actions = actions.map(action => ({ tool_name: action.tool_name, status: action.status }));
  for (const name of ["workspace_search", "workspace_glob", "workspace_apply_patch", "workspace_read_text"]) {
    assert.ok(actions.some(action => action.tool_name === name && action.status === "succeeded"), `Missing successful tool receipt: ${name}`);
  }
  if (live) assert.ok(summary.final_message.includes(MARKER), "AGENTS.md marker not recalled by the live model");
  else {
    assert.ok(summary.final_message.startsWith(FINAL_TEXT), "unexpected final message");
    assert.match(summary.final_message, /isolated Workspace/u, "sandbox notice missing");
    const first = mock.requests.find((r) => r.phase === "tools");
    assert.ok(first && flattenMessages(first.body).includes(MARKER), "AGENTS.md marker not injected");
    const final = mock.requests.filter((r) => r.phase === "final").at(-1);
    assert.ok(final, "model never reached the final round");
    const results = toolResultsFromBody(final.body);
    const text = results.map((r) => r.raw).join("\n");
    evidence.tool_results = results.map((r) => r.raw.slice(0, 400));
    assert.ok(results.length >= 4, `expected 4 tool results, got ${results.length}`);
    const engine = /"engine":"([a-z]+)"/u.exec(results[0].raw)?.[1];
    evidence.search_engine = engine;
    assert.equal(engine, resolveRipgrepPathSync() ? "ripgrep" : "js", "unexpected search engine");
    const searchRaw = results[0].raw;
    assert.ok(searchRaw.includes("src/greeting.txt") && searchRaw.includes("hello world"), "search did not match greeting.txt");
    assert.match(text, /greeting\.txt/u, "glob/search did not list greeting.txt");
    assert.match(text, /notes\.txt/u, "glob missed notes.txt");
    assert.match(text, /hello patched world/u, "read-back does not show the patched sandbox content");
  }

  const hookLines = fs.existsSync(hookLog) ? fs.readFileSync(hookLog, "utf8").trim().split("\n").length : 0;
  evidence.hook_entries = hookLines;
  assert.ok(hookLines >= 4, "PostToolUse hooks did not cover the four required tools");
  assert.equal(findSecretLeaks([cli.stdout, cli.stderr], secrets).length, 0, "secret leaked into CLI output");
  // The launcher reviews an exact fixture and holds the Desktop capability; the model never receives it.
  evidence.delivery = await verifyHeadlessDelivery({
    api: route => api(base, route), sessionId: sid, workspace,
    files: [{ path: "src/greeting.txt", before: "hello world\n", after: "hello patched world\n" }],
    unchangedFiles,
    apply: (id, key) => api(cpBase, `/api/internal/desktop/workspace-change-sets/${encodeURIComponent(id)}/apply`, {
      desktop_instance_id: "headless-cli", capability_id: "headless.workspace", idempotency_key: key,
      comment: "Smoke launcher reviewed fixture bytes and preview digest",
    }, "POST", { authorization: `Bearer ${BRIDGE_TOKEN}` }),
    onStep: step => evidence.steps.push(step),
  });
  assert.equal(sourceBinding(root).source_tree_digest, evidence.source_binding.source_tree_digest, "Source changed during acceptance");
  evidence.ok = true;
}

async function teardown() {
  killTree(gw);
  killTree(cp);
  await mock?.close().catch(() => {});
  await sleep(300);
  let cleanupError;
  try {
    assert.equal(path.dirname(tmp), fs.realpathSync(os.tmpdir()), "Refusing cleanup outside the temporary directory");
    assert.ok(path.basename(tmp).startsWith("my-mate-headless-smoke-"));
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    evidence.cleanup_completed = true;
  } catch (error) {
    cleanupError = error;
    evidence.ok = false;
    evidence.cleanup_error = String(error);
  }
  evidence.duration_ms = Date.now() - started;
  evidence.peak_rss_mb_runner = peakRssMb();
  const out = path.join(root, "output", "headless-smoke", stamp);
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "evidence.json"), redact(JSON.stringify({ ...evidence, mock_requests: mock?.requests.map((r) => r.phase), first_final_tool_results: toolResultsFromBody(mock?.requests.find((r) => r.phase === "final")?.body).map((r) => r.raw.slice(0, 700)), control_plane_log_tail: logs.join("").slice(-3000) }, null, 2)));
    console.log(`evidence: ${out}`);
  } catch { /* best effort */ }
  return cleanupError;
}

const watchdog = setTimeout(() => { console.error("headless smoke: global timeout"); killTree(gw); killTree(cp); process.exit(1); }, 480_000);
let failure = null;
try { await main(); } catch (e) { failure = e; evidence.error = String(e?.stack || e); }
const cleanupError = await teardown();
failure ||= cleanupError;
clearTimeout(watchdog);
if (failure) { console.error(redact(failure.stack || failure)); console.error(redact(logs.join("").slice(-2500))); process.exit(1); }
console.log(`headless smoke OK in ${evidence.duration_ms}ms; hook entries ${evidence.hook_entries}`);
process.exit(0);
