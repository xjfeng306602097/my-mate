import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";
import { assertDesktopLaunchRecord } from "./desktop-e2e-endpoints.mjs";

const outputDir = path.resolve(process.env.MY_MATE_CDP_BISECT_OUT || "output/desktop-cdp-step-bisect", new Date().toISOString().replace(/[:.]/gu, "-"));
const cdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || "9223");
const maxStep = Number(process.env.MY_MATE_CDP_BISECT_MAX_STEP || "5");
const holdMs = Number(process.env.MY_MATE_CDP_BISECT_HOLD_MS || "0");
const execFileAsync = promisify(execFile);
const evidence = { started_at: new Date().toISOString(), cdp_port: cdpPort, max_step: maxStep, hold_ms: holdMs, steps: [], unhandled: [] };
process.on("unhandledRejection", (reason) => evidence.unhandled.push(String(reason)));

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 5_000);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(message.error.message || "CDP error")) : entry.resolve(message.result || {});
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const commandId = ++id;
        const timer = setTimeout(() => { pending.delete(commandId); reject(new Error(`CDP timeout: ${method}`)); }, 5_000);
        pending.set(commandId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: commandId, method, params }));
      });
    },
  };
}

async function step(name, action) {
  const startedAt = Date.now();
  try {
    const value = await action();
    evidence.steps.push({ name, ok: true, elapsed_ms: Date.now() - startedAt, value });
    return value;
  } catch (error) {
    evidence.steps.push({ name, ok: false, elapsed_ms: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function desktopProcessSnapshot() {
  const pid = Number(process.env.MY_MATE_DESKTOP_PID || "0");
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const script = [
    `$process = Get-Process -Id ${pid} -ErrorAction Stop`,
    `$threads = Get-CimInstance Win32_Thread -Filter \"ProcessHandle='${pid}'\" | Select-Object ThreadState,ThreadWaitReason`,
    '[pscustomobject]@{ id = $process.Id; cpu = $process.CPU; working_set = $process.WorkingSet64; threads = @($threads) } | ConvertTo-Json -Compress',
  ].join("; ");
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, timeout: 5_000 });
  return JSON.parse(stdout);
}

let client;
try {
  const recordPath = process.env.MY_MATE_DESKTOP_LAUNCH_RECORD?.trim();
  if (recordPath) assertDesktopLaunchRecord(JSON.parse(await readFile(recordPath, "utf8")), process.env);
  if (maxStep === 0) {
    evidence.steps.push({ name: "no_cdp", ok: true, elapsed_ms: 0 });
    if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
    evidence.desktop_process_after_hold = await desktopProcessSnapshot();
    evidence.ok = true;
  } else {
  const targets = await step("list_targets", async () => {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`CDP target list returned ${response.status}`);
    return response.json();
  });
  const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!page) throw new Error("No debuggable Electron page target.");
  client = connect(page.webSocketDebuggerUrl);
  await step("connect_websocket", async () => { await client.ready; return { target_id: page.id }; });
  if (maxStep >= 3) await step("evaluate_1_plus_1", async () => (await client.send("Runtime.evaluate", { expression: "1+1", returnByValue: true })).result?.value);
  if (maxStep >= 4) await step("read_document", async () => (await client.send("Runtime.evaluate", { expression: "({ readyState: document.readyState, title: document.title, bodyLength: document.body?.innerText.length || 0 })", returnByValue: true })).result?.value);
  if (maxStep >= 5) await step("click_advanced", async () => {
    const point = (await client.send("Runtime.evaluate", { expression: `(() => { const el = document.querySelector('#nav-tab-advanced'); const r = el?.getBoundingClientRect(); return r && r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`, returnByValue: true })).result?.value;
    if (!point) throw new Error("Advanced navigation target is absent.");
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
    return point;
  });
  evidence.ok = true;
  }
} catch (error) {
  evidence.ok = false;
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  client?.close();
  evidence.finished_at = new Date().toISOString();
  await mkdir(outputDir, { recursive: true });
  await writeFile(path.join(outputDir, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(path.join(outputDir, "evidence.json"));
}
