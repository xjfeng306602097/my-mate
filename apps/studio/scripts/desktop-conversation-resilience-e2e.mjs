import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";
import { assertDesktopLaunchRecord, assertIsolatedDesktopTarget, resolveDesktopE2eEndpoints } from "./desktop-e2e-endpoints.mjs";

// This test deliberately drives the installed Electron window.  The Provider is
// local only so the recovery assertions are deterministic and never bill a user
// connection.  It is not a mock of Studio: every conversation request still
// crosses the Gateway, Control Plane, durable checkpoint store, and WebSocket.
const cdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || "9223");
const desktopEndpoints = resolveDesktopE2eEndpoints();
const studioBase = desktopEndpoints.studioBase;
// Registry and Session mutations deliberately cross the Gateway. A valid
// E2E run never reuses an arbitrary Control Plane URL from another Desktop.
const gatewayBase = desktopEndpoints.gatewayBase;
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.resolve(process.cwd(), "output", "desktop-conversation-resilience-e2e", stamp);
const runSlug = stamp.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
const providerModel = `my-mate-resilience-slow-${runSlug}`;
const providerConnectionId = `desktop-resilience-${runSlug}`;
// This is a disposable Task-scoped Agent, but it must still exercise the same
// real-task eligibility path as production. Fixture-marked or reserved IDs are
// intentionally rejected by the Control Plane.
const resilienceAgentId = `desktop-recovery-agent-${runSlug}`;
const inputTrace = [];
const existingSessionArgument = process.argv.find((argument) => argument === "--existing-session" || argument.startsWith("--existing-session="));
const existingSessionId = existingSessionArgument === "--existing-session"
  ? process.argv[process.argv.indexOf(existingSessionArgument) + 1]?.trim() || ""
  : existingSessionArgument?.slice("--existing-session=".length).trim() || "";

const launchRecordPath = process.env.MY_MATE_DESKTOP_LAUNCH_RECORD?.trim();
if (launchRecordPath) {
  let launchRecord;
  try {
    launchRecord = JSON.parse(await readFile(path.resolve(launchRecordPath), "utf8"));
  } catch (error) {
    throw new Error(`Could not read MY_MATE_DESKTOP_LAUNCH_RECORD: ${error instanceof Error ? error.message : String(error)}`);
  }
  assertDesktopLaunchRecord(launchRecord, process.env);
}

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
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      // Provider verification uses two non-streaming JSON requests to check
      // tool definitions and tool-result continuation before the real session
      // starts. Keep that probe fast; only conversation requests are slow.
      if (payload.stream === false) {
        const hasToolResult = Array.isArray(payload.messages) && payload.messages.some((message) => message?.role === "tool");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(hasToolResult
          ? { choices: [{ message: { role: "assistant", content: "OK" } }] }
          : { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "probe-call", type: "function", function: { name: "my_mate_connection_probe", arguments: "{}" } }] } }] }));
        return;
      }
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
      const chunks = ordinal === 1 ? 600 : ordinal === 2 ? 80 : 24;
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
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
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

async function waitForRecoveredCheckpoint(sessionId, readProviderRequestCount, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let resumableSince = null;
  let latest = null;
  while (Date.now() < deadline) {
    latest = await json(`${studioBase}/api/sessions/${encodeURIComponent(sessionId)}`);
    const checkpoint = latest?.task_checkpoint;
    const transitions = Array.isArray(checkpoint?.transitions) ? checkpoint.transitions : [];
    const automaticRecovery = checkpoint?.status === "in_progress" && transitions.some(
      (transition) => transition?.reason === "automatic_resume",
    );
    if (Number(await readProviderRequestCount()) >= 2 || automaticRecovery) {
      return {
        detail: latest,
        checkpoint,
        automaticRecovery: true,
        waited_ms: Math.max(0, Date.now() - (deadline - timeoutMs)),
      };
    }
    if (checkpoint?.status === "resumable") {
      // Startup recovery first persists the resumable boundary, then schedules
      // the automatic continuation. Keep observing this intentional handoff
      // instead of mistaking it for a manual-only checkpoint.
      resumableSince ??= Date.now();
      if (Date.now() - resumableSince >= 12_000) {
        return {
          detail: latest,
          checkpoint,
          automaticRecovery: false,
          waited_ms: Math.max(0, Date.now() - (deadline - timeoutMs)),
        };
      }
    } else {
      resumableSince = null;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for startup checkpoint recovery: ${JSON.stringify(latest?.task_checkpoint || null)}`);
}

async function navigate(client, url) {
  const marker = randomUUID();
  await evaluate(client, `globalThis.__resilienceNavigation = ${JSON.stringify(marker)}`);
  await client.send("Page.navigate", { url });
  await waitFor(client, `globalThis.__resilienceNavigation !== ${JSON.stringify(marker)} && document.readyState === 'complete'`, 45_000);
}

async function waitForSettledTerminalSurface(client, sessionId, detail, recoveryMarker = "RECOVERY_COMPLETE") {
  const session = detail?.session || {};
  const title = String(session.title || "").trim();
  const model = String(session.metadata?.conversation_model || "").trim();
  const registeredProjectId = String(detail?.task_workspace?.project?.project_id || "").trim();
  const workspaceId = String(session.workspace_id || "default").trim() || "default";
  if (!title || !model || !registeredProjectId) {
    throw new Error(`Settled terminal evidence requires a title, model, and Task Workspace Project: ${JSON.stringify({ title, model, registeredProjectId })}`);
  }
  const projects = await evaluate(client, `window.myMateDesktop.workspace.projects({ workspaceId: ${JSON.stringify(workspaceId)} })`);
  const localProject = projects?.items?.find((project) => project?.registeredProjectId === registeredProjectId && !project.archived);
  if (!localProject?.projectId) {
    throw new Error(`Desktop Project is not registered for the completed Task: ${JSON.stringify({ registeredProjectId, projects: projects?.items || [] })}`);
  }
  const expected = { sessionId, title, model, localProjectId: localProject.projectId, recoveryMarker };
  await waitFor(client, `(() => {
    const expected = ${JSON.stringify(expected)};
    const project = [...document.querySelectorAll(".workspace-tree-project")].find((item) => item.dataset.workspaceDropProjectId === expected.localProjectId);
    const projectTask = [...(project?.querySelectorAll('[data-action="select-session"]') || [])].find((item) => item.dataset.sessionId === expected.sessionId);
    const unassignedTask = [...document.querySelectorAll(".workspace-tree-project.unassigned [data-action='select-session']")].some((item) => item.dataset.sessionId === expected.sessionId);
    const badge = [...document.querySelectorAll(".workspace .topbar .badge")].some((item) => item.textContent.trim().toLowerCase() === "completed");
    const modelText = document.querySelector(".task-chat-model-picker summary strong")?.textContent?.trim() || "";
    return new URL(location.href).searchParams.get("session") === expected.sessionId &&
      document.querySelector(".workspace .topbar h2")?.textContent?.trim() === expected.title &&
      !!projectTask?.classList.contains("selected") && !unassignedTask &&
      modelText === expected.model && badge &&
      !document.querySelector(".task-title-status.is-running") &&
      !document.querySelector('[data-action="interrupt-conversation"]') &&
      document.body.innerText.includes(expected.recoveryMarker);
  })()`, 60_000);
  return evaluate(client, `(() => ({
    session_id: ${JSON.stringify(sessionId)},
    title: document.querySelector(".workspace .topbar h2")?.textContent?.trim() || "",
    model: document.querySelector(".task-chat-model-picker summary strong")?.textContent?.trim() || "",
    selected_project_task: !![...document.querySelectorAll(".workspace-tree-project")].find((item) => item.dataset.workspaceDropProjectId === ${JSON.stringify(localProject.projectId)})?.querySelector('[data-action="select-session"].selected[data-session-id="' + ${JSON.stringify(sessionId)} + '"]'),
    running: !!document.querySelector(".task-title-status.is-running"),
  }))()`);
}

export async function mouseClick(client, selector) {
  // Focus can resize the Electron surface. Measure after foregrounding it.
  await client.send("Page.bringToFront");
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
  if (!point?.visible) throw new Error(`Cannot click ${selector} through CDP; it is absent or obstructed.`);
  const trace = { selector, at: new Date().toISOString(), point, acknowledgement_errors: [] };
  inputTrace.push(trace);
  // A timed-out acknowledgement does not prove the event was lost. Send each
  // part once, including release after an uncertain press, then let the caller
  // verify the outcome. Never silently repeat a mutation with element.click().
  for (const event of [
    { type: "mouseMoved", x: point.x, y: point.y },
    { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 },
  ]) {
    try {
      await client.send("Input.dispatchMouseEvent", event, 3_000);
    } catch (error) {
      trace.acknowledgement_errors.push({ type: event.type, error: error instanceof Error ? error.message : String(error) });
    }
  }
  await delay(90);
  return point;
}

export async function typeInto(client, selector, text) {
  await mouseClick(client, selector);
  await evaluate(client, `document.querySelector(${JSON.stringify(selector)})?.focus()`);
  await waitFor(client, `document.activeElement === document.querySelector(${JSON.stringify(selector)})`, 5_000);
  await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  await client.send("Input.insertText", { text });
  await waitFor(client, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`);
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

async function assertManagedDesktopServices(client) {
  const renderer = await evaluate(client, "({ origin: location.origin, desktopBridge: !!window.myMateDesktop?.getServiceStatus })");
  if (renderer.origin !== studioBase || !renderer.desktopBridge) {
    throw new Error(`Electron renderer is not the isolated Desktop Studio: ${JSON.stringify(renderer)}`);
  }
  const services = await evaluate(client, "window.myMateDesktop.getServiceStatus()");
  const expected = ["control-plane", "api-gateway", "studio"];
  const invalid = expected.map((id) => services?.find((service) => service?.id === id) || { id, missing: true })
    .filter((service) => service.missing || service.status !== "ready" || service.managed !== true);
  if (invalid.length) {
    throw new Error(`Desktop E2E requires fresh Supervisor-managed services: ${JSON.stringify(invalid)}`);
  }
  return services;
}

async function ensureAcceptanceWorkspace() {
  // A fresh Desktop profile starts with an empty Control Plane database while
  // the development Gateway still authenticates the `default` workspace. The
  // provider registry has a real FK to workspaces, so create that workspace
  // through the same Gateway boundary before inserting the disposable fixture.
  const response = await fetch(`${gatewayBase}/api/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-my-mate-workspace-id": "default" },
    body: JSON.stringify({ workspace_id: "default", name: "Default" }),
    signal: AbortSignal.timeout(45_000),
  });
  if (response.ok) return { workspace_id: "default", created: true };
  const body = await response.text();
  if (response.status === 409 && body.includes("workspace_exists")) {
    return { workspace_id: "default", created: false };
  }
  throw new Error(`${gatewayBase}/api/workspaces returned ${response.status}${body ? `: ${body.slice(0, 800)}` : ""}`);
}

async function createVerifiedConnection(providerUrl) {
  const connection = await json(`${gatewayBase}/api/registry/provider-connections`, {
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
  const tested = await json(`${gatewayBase}/api/registry/provider-connections/${encodeURIComponent(providerConnectionId)}/test`, { method: "POST" });
  if (tested?.verification?.status !== "verified") throw new Error(`Local slow Provider did not verify: ${tested?.verification?.detail || "unknown"}`);
  return connection;
}

async function createResilienceAgent() {
  const response = await json(`${gatewayBase}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_id: resilienceAgentId,
      name: "Desktop resilience local Agent",
      metadata: { test_fixture: "desktop-conversation-resilience-e2e" },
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
  const result = await json(`${gatewayBase}/api/sessions`, {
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

export async function runDesktopConversationResilienceE2e() {
  // Checked here, not at import, so the unit tests can import the input helpers.
  assertIsolatedDesktopTarget();
  await mkdir(outputDir, { recursive: true });
  const evidence = {
    schema_version: 1,
    started_at: new Date().toISOString(),
    mode: "Electron Chromium input + local slow Provider (CDP, not native OS input)",
    desktop_endpoints: desktopEndpoints,
    input_trace: inputTrace,
    existing_session_mode: Boolean(existingSessionArgument),
    session_id: null,
    provider_connection_id: providerConnectionId,
    phases: [],
    screenshots: [],
    ok: false,
  };
  let provider = null;
  let client = null;
  try {
    const targets = await json(`http://127.0.0.1:${cdpPort}/json/list`);
    const target = targets.find((item) => item.type === "page" && item.title === "My Mate Studio");
    if (!target?.webSocketDebuggerUrl) throw new Error("My Mate Electron page was not found on CDP. Start Desktop with remote debugging first.");
    client = connect(target.webSocketDebuggerUrl);
    await client.ready;
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");
    await client.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
    if (existingSessionArgument) {
      if (!existingSessionId) throw new Error("--existing-session requires a Session ID.");
      evidence.mode = "Electron settled terminal UI evidence (CDP navigation only; no Provider, Session, Workspace, or service mutation)";
      evidence.session_id = existingSessionId;
      const existingDetail = await json(`${studioBase}/api/sessions/${encodeURIComponent(existingSessionId)}`);
      if (existingDetail?.task_checkpoint?.status !== "completed") {
        throw new Error(`Existing Session must be completed before terminal UI evidence: ${JSON.stringify({ session_id: existingSessionId, checkpoint_status: existingDetail?.task_checkpoint?.status || null })}`);
      }
      await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(existingSessionId)}`);
      const terminal = await waitForSettledTerminalSurface(client, existingSessionId, existingDetail);
      await capture(client, evidence, "01-settled-terminal");
      evidence.phases.push({ name: "settled_terminal_ui", ok: true, ...terminal });
      evidence.ok = true;
      return;
    }
    const services = await assertManagedDesktopServices(client);
    evidence.phases.push({ name: "isolated_desktop_services_verified", ok: true, services });

    const workspace = await ensureAcceptanceWorkspace();
    evidence.phases.push({ name: "acceptance_workspace_verified", ok: true, workspace });
    const desktopWorkspace = await evaluate(client, "window.myMateDesktop.workspace.get()");
    if (!desktopWorkspace?.projectId || !desktopWorkspace?.rootPath) {
      throw new Error("Desktop resilience requires a local Project in the isolated profile. Add one before running; a server Workspace alone is insufficient.");
    }
    evidence.phases.push({ name: "desktop_project_verified", ok: true, project_id: desktopWorkspace.projectId, root_path: desktopWorkspace.rootPath });

    provider = createSlowProvider();
    const providerUrl = await provider.start();
    await createVerifiedConnection(providerUrl);
    const agentVersion = await createResilienceAgent();
    evidence.phases.push({ name: "slow_provider_verified", ok: true, endpoint: providerUrl, agent_id: resilienceAgentId, agent_version: agentVersion });

    // Fixture records are hidden by default. Opt in through the real control
    // in this isolated profile instead of making test Providers look like users'.
    await navigate(client, `${studioBase}/?nav=operations`);
    await waitFor(client, "!!document.querySelector('[data-action=\"toggle-test-data-visibility\"]')");
    const fixtureToggle = '[data-action="toggle-test-data-visibility"]';
    if (await evaluate(client, `document.querySelector(${JSON.stringify(fixtureToggle)})?.textContent.trim() === 'Show in lists'`)) {
      await mouseClick(client, fixtureToggle);
    }
    await waitFor(client, "document.querySelector('[data-action=\"toggle-test-data-visibility\"]')?.textContent.trim() === 'Hide in lists'");
    evidence.phases.push({ name: "isolated_fixture_visibility_enabled_through_ui", ok: true });

    const sessionId = await createSession(agentVersion);
    evidence.session_id = sessionId;
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    await waitFor(client, "!!document.querySelector('[aria-label=\"Message My Mate\"]')");
    await waitFor(
      client,
      `!!document.querySelector(${JSON.stringify(`[data-action="select-conversation-model"][data-connection-id="${providerConnectionId}"][data-model="${providerModel}"]`)})`,
      45_000,
    );
    // Existing Sessions render the current model as a details picker. Select
    // the unique per-run target through that visible picker so stale global
    // selection state from an earlier isolated run cannot leak into this one.
    const modelOptionSelector = `[data-action="select-conversation-model"][data-connection-id="${providerConnectionId}"][data-model="${providerModel}"]`;
    const selectedModel = await evaluate(client, "document.querySelector('.task-chat-model-picker summary strong')?.textContent?.trim() || ''");
    if (selectedModel !== providerModel) {
      await mouseClick(client, ".task-chat-model-picker > summary");
      await waitFor(client, "document.querySelector('.task-chat-model-picker')?.open === true", 10_000);
      await mouseClick(client, modelOptionSelector);
    }
    await waitFor(client, `document.querySelector('.task-chat-model-picker summary strong')?.textContent?.trim() === ${JSON.stringify(providerModel)}`, 10_000);
    const targetSurface = await evaluate(client, `(() => {
      const picker = document.querySelector('.task-chat-model-picker');
      const option = document.querySelector(${JSON.stringify(`[data-action="select-conversation-model"][data-connection-id="${providerConnectionId}"][data-model="${providerModel}"]`)});
      const send = document.querySelector('.task-chat-send[data-action="orchestrator-send-message"]');
      return {
        selected: picker?.querySelector('summary strong')?.textContent?.trim() || '',
        option: option ? { text: option.textContent?.trim() || '', disabled: option.disabled } : null,
        send: send ? { disabled: send.disabled, text: send.textContent } : null,
      };
    })()`);
    if (targetSurface.selected !== providerModel || !targetSurface.option || targetSurface.option.disabled) {
      throw new Error(`The isolated Provider target is not selectable in Desktop: ${JSON.stringify(targetSurface)}`);
    }
    await typeInto(client, '[aria-label="Message My Mate"]', "Run the resilience exercise slowly and end with RECOVERY_COMPLETE.");
    const sendSurface = await evaluate(client, `(() => { const button = document.querySelector('.task-chat-send[data-action="orchestrator-send-message"]'); return button ? { disabled: button.disabled, text: button.textContent } : null; })()`);
    if (!sendSurface || sendSurface.disabled) throw new Error(`Desktop message send is unavailable: ${JSON.stringify({ targetSurface, sendSurface })}`);
    await mouseClick(client, '.task-chat-send[data-action="orchestrator-send-message"]');
    // Button disabled state is renderer timing, not a delivery guarantee. The
    // Provider request below proves the Conversation path was reached. Zero
    // requests could still mean a durably queued message, so never retry Send.
    const providerRequests = await waitForAtLeast(() => provider.state.requests, 1, 30_000);
    if (providerRequests !== 1) {
      const pending = await json(`${studioBase}/api/sessions/${encodeURIComponent(sessionId)}`);
      evidence.phases.push({ name: "send_not_confirmed", ok: false, provider_requests: providerRequests, checkpoint: pending?.task_checkpoint || null });
      throw new Error(`Send did not reach exactly one Provider request; no retry was sent: ${providerRequests}`);
    }
    await waitFor(client, "document.body.innerText.includes('resilience-1-')", 30_000);
    const lastVisibleChunkBeforeReload = await evaluate(client, `(() => Math.max(0, ...[...document.body.innerText.matchAll(/resilience-1-(\\d+)/gu)].map((match) => Number(match[1]))))()`);
    await capture(client, evidence, "01-turn-streaming");
    evidence.phases.push({ name: "cdp_send_started", ok: provider.state.requests === 1, provider_requests: provider.state.requests });

    // Renderer-only network loss must close the Browser WebSocket. The Control
    // Plane keeps the durable turn alive, then the app reconnects and replays.
    await client.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await delay(1_200);
    await capture(client, evidence, "02-renderer-offline");
    await client.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await waitFor(client, "document.body.innerText.includes('resilience-1-')", 20_000);
    evidence.phases.push({ name: "websocket_disconnect_and_reconnect", ok: provider.state.requests === 1, provider_requests: provider.state.requests });

    await client.send("Page.reload", { ignoreCache: true });
    await waitFor(client, `document.readyState === 'complete' && new URL(location.href).searchParams.get('session') === ${JSON.stringify(sessionId)} && !!document.querySelector('[aria-label="Message My Mate"]') && document.body.innerText.includes('resilience-1-') && document.querySelector('.task-chat-model-picker summary strong')?.textContent?.trim() === ${JSON.stringify(providerModel)}`, 45_000);
    await waitFor(client, `(() => Math.max(0, ...[...document.body.innerText.matchAll(/resilience-1-(\\d+)/gu)].map((match) => Number(match[1]))) > ${lastVisibleChunkBeforeReload})()`, 45_000);
    const lastVisibleChunkAfterReload = await evaluate(client, `(() => Math.max(0, ...[...document.body.innerText.matchAll(/resilience-1-(\\d+)/gu)].map((match) => Number(match[1]))))()`);
    const refreshed = await json(`${studioBase}/api/sessions/${encodeURIComponent(sessionId)}`);
    if (refreshed?.session?.session_id !== sessionId || !refreshed?.task_checkpoint || provider.state.requests !== 1) {
      throw new Error(`Refresh did not preserve the original session and single turn: ${JSON.stringify({ session_id: refreshed?.session?.session_id, checkpoint_status: refreshed?.task_checkpoint?.status, requests: provider.state.requests })}`);
    }
    await capture(client, evidence, "03-renderer-refreshed");
    evidence.phases.push({ name: "renderer_refresh_replayed_session", ok: true, session_id: sessionId, checkpoint_status: refreshed.task_checkpoint.status, provider_requests: provider.state.requests, last_visible_chunk_before_reload: lastVisibleChunkBeforeReload, last_visible_chunk_after_reload: lastVisibleChunkAfterReload });

    // Follow the product navigation: Advanced -> System details -> Restart
    // services. The top-level Settings page only hosts model/machine setup.
    await mouseClick(client, '#nav-tab-advanced');
    await waitFor(client, "!!document.querySelector('[data-action=\"switch-nav\"][data-nav=\"operations\"]')");
    await mouseClick(client, '[data-action="switch-nav"][data-nav="operations"]');
    try {
      await waitFor(client, "!!document.querySelector('.settings-panel')", 5_000);
    } catch {
      // Advanced loads the Agent catalog asynchronously and can move the
      // navigation during a CDP click. Navigation is idempotent: observe the
      // current button again and retry only this navigation, never Restart.
      await capture(client, evidence, "04-navigation-retry");
      await mouseClick(client, '[data-action="switch-nav"][data-nav="operations"]');
      await waitFor(client, "!!document.querySelector('.settings-panel')", 15_000);
    }
    await waitFor(client, "!!document.querySelector('[data-action=\"restart-desktop-services\"]')", 10_000);
    const controlPlaneBeforeRestart = await desktopService(client, "control-plane");
    if (!controlPlaneBeforeRestart?.managed || !Number.isInteger(controlPlaneBeforeRestart?.pid)) {
      throw new Error(`Desktop fault injection requires a Supervisor-managed Control Plane: ${JSON.stringify(controlPlaneBeforeRestart)}`);
    }
    await capture(client, evidence, "04-before-control-plane-restart");
    await mouseClick(client, '[data-action="restart-desktop-services"]');
    await waitFor(client, "document.querySelector('[data-action=\"restart-desktop-services\"]')?.disabled === true", 12_000);
    await waitForHealth(`${gatewayBase}/health`);
    await waitForHealth(`${studioBase}/`);
    await waitForValue(async () => {
      const service = await desktopService(client, "control-plane");
      return Number(service?.pid || 0) !== Number(controlPlaneBeforeRestart.pid || 0) && service?.status === "ready" ? "restarted" : "waiting";
    }, "restarted", 100_000);
    const controlPlaneAfterRestart = await desktopService(client, "control-plane");
    evidence.phases.push({ name: "cdp_desktop_service_restart", ok: true, before_pid: controlPlaneBeforeRestart.pid, after_pid: controlPlaneAfterRestart?.pid || null });

    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    await waitFor(client, "document.readyState === 'complete' && !!document.querySelector('[aria-label=\"Message My Mate\"]')", 45_000);
    const recoveredCheckpoint = await waitForRecoveredCheckpoint(
      sessionId,
      () => provider.state.requests,
    );
    let detail = recoveredCheckpoint.detail;
    const checkpoint = recoveredCheckpoint.checkpoint;
    const transitions = Array.isArray(checkpoint?.transitions) ? checkpoint.transitions : [];
    const automaticRecovery = recoveredCheckpoint.automaticRecovery;
    await capture(client, evidence, "05-restart-resumable-checkpoint");
    evidence.phases.push({
      name: "control_plane_restart_checkpoint_recovery",
      ok: true,
      recovery_mode: automaticRecovery ? "automatic_resume" : "waiting_for_user_continue",
      waited_ms: recoveredCheckpoint.waited_ms,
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
    const terminal = await waitForSettledTerminalSurface(client, sessionId, detail);
    await capture(client, evidence, "07-recovered-completed");
    evidence.phases.push({ name: "settled_terminal_ui", ok: true, ...terminal });
    evidence.phases.push({ name: "single_resumed_turn_completed", ok: true, provider_requests: provider.state.requests, provider_completed: provider.state.completed });
    evidence.ok = evidence.phases.every((phase) => phase.ok);
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    if (client) await capture(client, evidence, "99-failure").catch(() => null);
    throw error;
  } finally {
    evidence.provider = provider?.state || null;
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await writeFile(
      path.resolve(process.cwd(), "output", "desktop-conversation-resilience-e2e", "latest.json"),
      `${JSON.stringify({ output_dir: outputDir, evidence_file: path.join(outputDir, "evidence.json"), ok: evidence.ok, completed_at: evidence.completed_at }, null, 2)}\n`,
      "utf8",
    );
    await provider?.close().catch(() => null);
    client?.close();
    console.log(JSON.stringify({ ok: evidence.ok, evidence_file: path.join(outputDir, "evidence.json") }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runDesktopConversationResilienceE2e();
