import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import http from "node:http";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

// This test deliberately drives the installed Electron window.  The Provider is
// local only so the recovery assertions are deterministic and never bill a user
// connection.  It is not a mock of Studio: every conversation request still
// crosses the Gateway, Control Plane, durable checkpoint store, and WebSocket.
const cdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || "9223");
const studioBase = process.env.MY_MATE_DESKTOP_URL || "http://127.0.0.1:6374";
const controlPlaneBase = process.env.MY_MATE_CONTROL_PLANE_URL || "http://127.0.0.1:6372";
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.resolve(process.cwd(), "output", "desktop-conversation-resilience-e2e", stamp);
const providerModel = "my-mate-resilience-slow";
const providerConnectionId = `desktop-resilience-${stamp.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
const resilienceAgentId = `desktop-resilience-agent-${stamp.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
const execFileAsync = promisify(execFile);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function json(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(45_000) });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${url} returned ${response.status}${body ? `: ${body.slice(0, 800)}` : ""}`);
  }
  return await response.json();
}

function createSlowProvider() {
  const state = { requests: 0, completed: 0, aborted: 0, requestLog: [] };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: providerModel, object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      state.requests += 1;
      const ordinal = state.requests;
      state.requestLog.push({ ordinal, at: new Date().toISOString(), bytes: Buffer.byteLength(body) });
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      response.write(": my-mate desktop resilience slow stream\n\n");
      let index = 0;
      // Keep the original turn active long enough to cross renderer disconnect,
      // reload, and the operator-triggered Desktop service restart.
      // The post-restart continuation (request 2) must remain active while a
      // competing Continue arrives. This proves the fence under a real resumed
      // stream rather than after the provider has already finished.
      const chunks = ordinal === 1 ? 200 : ordinal === 2 ? 80 : 24;
      const timer = setInterval(() => {
        if (response.destroyed || response.writableEnded) {
          clearInterval(timer);
          state.aborted += 1;
          return;
        }
        if (index < chunks) {
          const content = `${index + 1 === chunks ? "RECOVERY_COMPLETE " : ""}resilience-${ordinal}-${index + 1} `;
          response.write(`data: ${JSON.stringify({ id: `slow-${ordinal}`, object: "chat.completion.chunk", model: providerModel, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
          index += 1;
          return;
        }
        response.write(`data: ${JSON.stringify({ id: `slow-${ordinal}`, object: "chat.completion.chunk", model: providerModel, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 64, completion_tokens: chunks } })}\n\n`);
        response.write("data: [DONE]\n\n");
        clearInterval(timer);
        state.completed += 1;
        response.end();
      }, 350);
      response.once("close", () => {
        if (index < chunks) {
          clearInterval(timer);
          state.aborted += 1;
        }
      });
    });
  });
  return {
    state,
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Slow Provider did not bind a loopback port.");
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out connecting to Electron CDP.")), 12_000);
    socket.once("open", () => { clearTimeout(timeout); resolve(); });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timeout);
    if (message.error) item.reject(new Error(message.error.message || "CDP command failed."));
    else item.resolve(message.result || {});
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Desktop CDP command timed out: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Renderer evaluation failed.");
  return result.result?.value;
}

async function waitFor(client, expression, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await delay(150);
  }
  throw new Error(`Timed out waiting for renderer state: ${expression}`);
}

async function waitForValue(read, expected, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await read() === expected) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for expected value: ${expected}`);
}

async function waitForAtLeast(read, minimum, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    value = await read();
    if (Number(value) >= minimum) return value;
    await delay(100);
  }
  return value;
}

async function navigate(client, url) {
  await client.send("Page.navigate", { url });
  await waitFor(client, "document.readyState === 'complete'", 45_000);
}

async function mouseClick(client, selector) {
  const point = await evaluate(client, `(() => {
    const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const element = candidates.find((item) => {
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return !item.disabled && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, visible: !!hit && element.contains(hit), text: element.textContent?.trim() || '' };
  })()`);
  if (!point?.visible) throw new Error(`Cannot physically click ${selector}; it is absent or obstructed.`);
  await client.send("Page.bringToFront");
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
  await delay(65);
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
  await delay(90);
  return point;
}

async function typeInto(client, selector, text) {
  await mouseClick(client, selector);
  // The Studio renderer is a delegated-input application.  Electron's
  // Input.insertText is not delivered reliably after a remote CDP navigation,
  // so keep the physical focus action and dispatch the browser-standard input
  // event the renderer receives from a normal text edit.
  await evaluate(client, `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value === ${JSON.stringify(text)};
  })()`);
  await waitFor(client, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`);
}

async function captureWindowsDesktopFallback(pngPath) {
  if (process.platform !== "win32") return null;
  const literalPath = pngPath.replace(/'/gu, "''");
  const command = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type @'\nusing System;\nusing System.Runtime.InteropServices;\npublic static class MyMateWindowCapture {\n  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);\n  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\n}\n'@",
    "$window = Get-Process electron | Where-Object { $_.MainWindowTitle -eq 'My Mate Studio' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    "if ($null -eq $window) { throw 'My Mate Studio window is unavailable for screenshot fallback.' }",
    "[MyMateWindowCapture]::ShowWindow($window.MainWindowHandle, 9) | Out-Null",
    "[MyMateWindowCapture]::SetForegroundWindow($window.MainWindowHandle) | Out-Null",
    "Start-Sleep -Milliseconds 250",
    "$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height",
    "$graphics = [System.Drawing.Graphics]::FromImage($bitmap)",
    "$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)",
    `$bitmap.Save('${literalPath}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    "$graphics.Dispose()",
    "$bitmap.Dispose()",
  ].join("; ");
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 15_000 });
    const file = await stat(pngPath);
    return file.size > 0 ? await readFile(pngPath) : null;
  } catch {
    return null;
  }
}

async function capture(client, evidence, name) {
  const textPath = path.join(outputDir, `${name}.txt`);
  await writeFile(textPath, String(await evaluate(client, "document.body.innerText")), "utf8");
  await client.send("Page.bringToFront", {}, 5_000).catch(() => null);
  const attempts = [true, false, true];
  let lastError = null;
  for (const fromSurface of attempts) {
    try {
      const screenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface, captureBeyondViewport: false }, 5_000);
      const png = Buffer.from(screenshot.data, "base64");
      const pngPath = path.join(outputDir, `${name}.png`);
      await writeFile(pngPath, png);
      evidence.screenshots.push({ name, png: path.basename(pngPath), text: path.basename(textPath), sha256: createHash("sha256").update(png).digest("hex"), captured: true });
      return;
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }
  const fallbackPath = path.join(outputDir, `${name}.png`);
  const fallback = await captureWindowsDesktopFallback(fallbackPath);
  if (fallback) {
    evidence.screenshots.push({ name, png: path.basename(fallbackPath), text: path.basename(textPath), sha256: createHash("sha256").update(fallback).digest("hex"), captured: true, source: "windows_desktop_fallback" });
    return;
  }
  // Keep textual evidence and continue the fault test. A stalled compositor is
  // itself useful diagnostics, but must not mask the recovery assertion.
  evidence.screenshots.push({ name, text: path.basename(textPath), captured: false, error: lastError instanceof Error ? lastError.message : String(lastError) });
}

async function waitForHealth(url, timeoutMs = 100_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {}
    await delay(500);
  }
  throw new Error(`Service did not recover: ${url}`);
}

async function desktopService(client, id) {
  return await evaluate(client, `window.myMateDesktop?.getServiceStatus?.().then((items) => (items || []).find((item) => item.id === ${JSON.stringify(id)}) || null)`);
}

async function createVerifiedConnection(providerUrl) {
  const connection = await json(`${controlPlaneBase}/api/registry/provider-connections`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      connection_id: providerConnectionId,
      name: "Desktop resilience local Provider",
      agent_runtime: "kimi",
      provider: "desktop-resilience-local",
      protocol: "openai-compatible",
      base_url: providerUrl,
      models: [providerModel],
      default_model: providerModel,
      max_input_tokens: 65_536,
      max_output_tokens: 4_096,
      context_compression_enabled: true,
      context_compression_threshold_percent: 75,
      max_continuation_rounds: 4,
      max_tool_rounds: 16,
      api_key: "desktop-resilience-test-key",
      status: "active",
      metadata: { test_fixture: "desktop-conversation-resilience-e2e" },
    }),
  });
  const tested = await json(`${controlPlaneBase}/api/registry/provider-connections/${encodeURIComponent(providerConnectionId)}/test`, { method: "POST" });
  if (tested?.verification?.status !== "verified") throw new Error(`Local slow Provider did not verify: ${tested?.verification?.detail || "unknown"}`);
  return connection;
}

async function createResilienceAgent() {
  const response = await json(`${controlPlaneBase}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_id: resilienceAgentId,
      name: "Desktop resilience local Agent",
      description: "Disposable isolated Agent for Electron conversation recovery verification.",
      version: {
        role: "orchestrator",
        model_policy: {
          deployment_id: null,
          provider_connection_id: providerConnectionId,
          model: providerModel,
          allow_runtime_override: false,
        },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: false, write: false, allowed_project_ids: [] },
        autonomy_ceiling: "assisted",
      },
    }),
  });
  const version = response?.version?.version;
  if (!Number.isInteger(version) || version < 1) throw new Error("Could not publish the isolated Desktop resilience Agent.");
  return version;
}

async function createSession(agentVersion) {
  const result = await json(`${controlPlaneBase}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: `Desktop Conversation Resilience ${stamp}`,
      created_by: "desktop-conversation-resilience-e2e",
      provider_connection_id: providerConnectionId,
      model: providerModel,
      agent_id: resilienceAgentId,
      agent_version: agentVersion,
      agent_binding_mode: "pinned",
      initial_message: "Prepare a deterministic recovery exercise.",
      defer_conversation_reply: true,
    }),
  });
  const id = result?.session_id || result?.session?.session_id;
  if (!id) throw new Error("Could not create the isolated resilience Session.");
  return id;
}

async function competeContinue(client, sessionId) {
  const result = await evaluate(client, `(() => new Promise((resolve) => {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(protocol + '//' + location.host + '/api/sessions/' + encodeURIComponent(${JSON.stringify(sessionId)}) + '/conversation');
    const timeout = setTimeout(() => { try { socket.close(); } catch {} resolve({ timeout: true }); }, 10_000);
    socket.addEventListener('open', () => socket.send(JSON.stringify({
      type: 'conversation.send', request_id: ${JSON.stringify(`desktop-resilience-competing-${randomUUID()}`)}, resume_latest_user: true,
      provider_connection_id: ${JSON.stringify(providerConnectionId)}, model: ${JSON.stringify(providerModel)},
    })));
    socket.addEventListener('message', (event) => {
      const payload = JSON.parse(event.data);
      if (payload.type === 'conversation.error' || payload.type === 'conversation.completed') {
        clearTimeout(timeout); socket.close(); resolve(payload);
      }
    });
    socket.addEventListener('error', () => { clearTimeout(timeout); resolve({ socket_error: true }); });
  }))()`);
  if (result?.code !== "conversation_turn_in_progress") {
    throw new Error(`Competing Continue was not fenced: ${JSON.stringify(result)}`);
  }
  return result;
}

async function main() {
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  const evidence = {
    schema_version: 1,
    started_at: new Date().toISOString(),
    mode: "Electron CDP + physical mouse controls + local slow Provider",
    session_id: null,
    provider_connection_id: providerConnectionId,
    phases: [],
    screenshots: [],
    ok: false,
  };
  const provider = createSlowProvider();
  let client = null;
  try {
    const providerUrl = await provider.start();
    await createVerifiedConnection(providerUrl);
    const agentVersion = await createResilienceAgent();
    evidence.phases.push({ name: "slow_provider_verified", ok: true, endpoint: providerUrl, agent_id: resilienceAgentId, agent_version: agentVersion });

    const targets = await json(`http://127.0.0.1:${cdpPort}/json/list`);
    const target = targets.find((item) => item.type === "page" && item.title === "My Mate Studio");
    if (!target?.webSocketDebuggerUrl) throw new Error("My Mate Electron page was not found on CDP. Start Desktop with remote debugging first.");
    client = connect(target.webSocketDebuggerUrl);
    await client.ready;
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");
    await client.send("Emulation.clearDeviceMetricsOverride").catch(() => null);

    const sessionId = await createSession(agentVersion);
    evidence.session_id = sessionId;
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    await waitFor(client, "!!document.querySelector('[aria-label=\"Message My Mate\"]')");
    // This selects the isolated test target. The actual send and resume actions
    // below are physical mouse events through Electron's input path.
    await evaluate(client, `(() => {
      const select = document.querySelector('[data-field="planner.conversationTarget"]');
      if (!select) return false;
      const value = ${JSON.stringify(`${encodeURIComponent(providerConnectionId)}|${encodeURIComponent(providerModel)}`)};
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value === value;
    })()`);
    const targetSurface = await evaluate(client, `(() => {
      const select = document.querySelector('[data-field="planner.conversationTarget"]');
      const send = document.querySelector('.task-chat-send[data-action="orchestrator-send-message"]');
      return {
        selected: select?.value || '',
        options: [...(select?.options || [])].map((item) => ({ value: item.value, text: item.textContent, disabled: item.disabled })),
        send: send ? { disabled: send.disabled, text: send.textContent } : null,
      };
    })()`);
    if (targetSurface.selected !== `${encodeURIComponent(providerConnectionId)}|${encodeURIComponent(providerModel)}`) {
      throw new Error(`The isolated Provider target is not selectable in Desktop: ${JSON.stringify(targetSurface)}`);
    }
    await typeInto(client, '[aria-label="Message My Mate"]', "Run the resilience exercise slowly and end with RECOVERY_COMPLETE.");
    const sendSurface = await evaluate(client, `(() => { const button = document.querySelector('.task-chat-send[data-action="orchestrator-send-message"]'); return button ? { disabled: button.disabled, text: button.textContent } : null; })()`);
    if (!sendSurface || sendSurface.disabled) throw new Error(`Desktop message send is unavailable: ${JSON.stringify({ targetSurface, sendSurface })}`);
    await mouseClick(client, '.task-chat-send[data-action="orchestrator-send-message"]');
    // Button disabled state is renderer timing, not a delivery guarantee. The
    // local Provider request below is the authoritative assertion that this
    // physical Electron click entered the real Conversation path.
    let providerRequests = await waitForAtLeast(() => provider.state.requests, 1, 8_000);
    if (providerRequests < 1) {
      // CDP input can lose focus during a renderer refresh. Retry only while
      // there is no provider side effect, then continue to assert exactly one.
      await mouseClick(client, '.task-chat-send[data-action="orchestrator-send-message"]');
      providerRequests = await waitForAtLeast(() => provider.state.requests, 1, 30_000);
    }
    if (providerRequests !== 1) throw new Error(`Physical Send did not reach exactly one Provider request: ${providerRequests}`);
    await waitFor(client, "document.body.innerText.includes('resilience-1-')", 30_000);
    await capture(client, evidence, "01-turn-streaming");
    evidence.phases.push({ name: "physical_send_started", ok: provider.state.requests === 1, provider_requests: provider.state.requests });

    // Renderer-only network loss must close the Browser WebSocket. The Control
    // Plane keeps the durable turn alive, then the app reconnects and replays.
    await client.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await delay(1_200);
    await capture(client, evidence, "02-renderer-offline");
    await client.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await waitFor(client, "document.body.innerText.includes('resilience-1-')", 20_000);
    evidence.phases.push({ name: "websocket_disconnect_and_reconnect", ok: provider.state.requests === 1, provider_requests: provider.state.requests });

    await client.send("Page.reload", { ignoreCache: true });
    await waitFor(client, "document.readyState === 'complete' && !!document.querySelector('[aria-label=\"Message My Mate\"]')", 45_000);
    await capture(client, evidence, "03-renderer-refreshed");
    evidence.phases.push({ name: "renderer_refresh_replayed_session", ok: true });

    // This is intentionally a normal visible Desktop operation: open Advanced,
    // Settings, then click the same Restart services button an operator uses.
    await mouseClick(client, '#nav-tab-advanced');
    await waitFor(client, "!!document.querySelector('[data-action=\"switch-nav\"][data-nav=\"operations\"]')");
    await mouseClick(client, '[data-action="switch-nav"][data-nav="operations"]');
    await waitFor(client, "!!document.querySelector('[data-action=\"restart-desktop-services\"]')", 45_000);
    const controlPlaneBeforeRestart = await desktopService(client, "control-plane");
    if (!controlPlaneBeforeRestart?.managed || !Number.isInteger(controlPlaneBeforeRestart?.pid)) {
      throw new Error(`Desktop fault injection requires a Supervisor-managed Control Plane: ${JSON.stringify(controlPlaneBeforeRestart)}`);
    }
    await capture(client, evidence, "04-before-control-plane-restart");
    await mouseClick(client, '[data-action="restart-desktop-services"]');
    await waitFor(client, "document.querySelector('[data-action=\"restart-desktop-services\"]')?.disabled === true", 12_000);
    await waitForHealth(`${controlPlaneBase}/health`);
    await waitForHealth(`${studioBase}/`);
    await waitForValue(async () => {
      const service = await desktopService(client, "control-plane");
      return Number(service?.pid || 0) !== Number(controlPlaneBeforeRestart.pid || 0) && service?.status === "ready" ? "restarted" : "waiting";
    }, "restarted", 100_000);
    const controlPlaneAfterRestart = await desktopService(client, "control-plane");
    evidence.phases.push({ name: "physical_desktop_service_restart", ok: true, before_pid: controlPlaneBeforeRestart.pid, after_pid: controlPlaneAfterRestart?.pid || null });

    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    await waitFor(client, "document.readyState === 'complete' && !!document.querySelector('[aria-label=\"Message My Mate\"]')", 45_000);
    let detail = await json(`${studioBase}/api/sessions/${encodeURIComponent(sessionId)}`);
    const checkpoint = detail?.task_checkpoint;
    const transitions = Array.isArray(checkpoint?.transitions) ? checkpoint.transitions : [];
    const automaticRecovery = checkpoint?.status === "in_progress" && transitions.some((transition) => transition?.reason === "automatic_resume");
    if (checkpoint?.status !== "resumable" && !automaticRecovery) {
      throw new Error(`Restarted turn did not recover to a resumable checkpoint: ${JSON.stringify(checkpoint || null)}`);
    }
    await capture(client, evidence, "05-restart-resumable-checkpoint");
    evidence.phases.push({
      name: "control_plane_restart_checkpoint_recovery",
      ok: true,
      recovery_mode: automaticRecovery ? "automatic_resume" : "waiting_for_user_continue",
      transitions: transitions.map((transition) => transition?.reason).filter(Boolean),
    });

    if (!automaticRecovery) {
      await waitFor(client, "!!document.querySelector('[data-action=\"resume-task-checkpoint\"]')", 20_000);
      await mouseClick(client, '[data-action="resume-task-checkpoint"]');
      await waitFor(client, "document.body.innerText.includes('resilience-2-')", 30_000);
    } else {
      // This is the important race: checkpoint recovery has reacquired the
      // lease and the second Provider stream is live. Submit a competing
      // Continue now, before the recovered stream emits its first delta.
      await waitForValue(() => provider.state.requests, 2, 30_000);
    }
    const competing = await competeContinue(client, sessionId);
    evidence.phases.push({ name: "concurrent_continue_fenced", ok: true, result: competing });
    await capture(client, evidence, "06-concurrent-continue-rejected");

    // Control Plane completion is projected through Gateway and Studio. Poll
    // that durable user-facing projection rather than assuming a WebSocket
    // repaint reaches the DOM in the same scheduling tick.
    const projectionDeadline = Date.now() + 60_000;
    let finalText = "";
    while (Date.now() < projectionDeadline) {
      detail = await json(`${studioBase}/api/sessions/${encodeURIComponent(sessionId)}`);
      finalText = [
        detail?.mission_snapshot?.latestOrchestratorReply,
        detail?.mission_snapshot?.missionSummary,
        detail?.task_checkpoint?.progress_summary,
      ].filter((value) => typeof value === "string").join("\n");
      if (detail?.task_checkpoint?.status === "completed" && finalText.includes("resilience-2-")) break;
      await delay(500);
    }
    const expectedRequestCount = 2;
    const recoveryResponse = "resilience-2-";
    if (detail?.task_checkpoint?.status !== "completed" || !finalText.includes(recoveryResponse) || provider.state.requests !== expectedRequestCount) {
      throw new Error(`Recovery did not produce the expected single fenced continuation: ${JSON.stringify({ checkpoint_status: detail?.task_checkpoint?.status || null, requests: provider.state.requests, expectedRequestCount, finalText: finalText.slice(-400) })}`);
    }
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    await waitFor(client, "document.body.innerText.includes('RECOVERY_COMPLETE')", 30_000);
    await capture(client, evidence, "07-recovered-completed");
    evidence.phases.push({ name: "single_resumed_turn_completed", ok: true, provider_requests: provider.state.requests, provider_completed: provider.state.completed });
    evidence.ok = evidence.phases.every((phase) => phase.ok);
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    if (client) await capture(client, evidence, "99-failure").catch(() => null);
    throw error;
  } finally {
    evidence.provider = provider.state;
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await writeFile(
      path.resolve(process.cwd(), "output", "desktop-conversation-resilience-e2e", "latest.json"),
      `${JSON.stringify({ output_dir: outputDir, evidence_file: path.join(outputDir, "evidence.json"), ok: evidence.ok, completed_at: evidence.completed_at }, null, 2)}\n`,
      "utf8",
    );
    await provider.close().catch(() => null);
    client?.close();
  }
}

await main();
