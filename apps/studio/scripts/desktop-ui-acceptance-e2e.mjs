import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";
import { resolveDesktopE2eEndpoints } from "./desktop-e2e-endpoints.mjs";

// This is intentionally a read-only renderer acceptance run. It never creates
// Providers, Agents, Sessions, Memory, or user-profile data.
const cdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || "9223");
const studioBase = resolveDesktopE2eEndpoints().studioBase;
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.resolve(process.cwd(), process.env.MY_MATE_DESKTOP_UI_E2E_OUT || `output/desktop-ui-acceptance-e2e/${stamp}`);
const inboxSessionId = String(process.env.MY_MATE_DESKTOP_UI_E2E_SESSION_ID || "").trim();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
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
        const requestId = ++id;
        const timeout = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`Desktop CDP command timed out: ${method}`));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
  };
}

async function evaluate(client, expression) {
  const response = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "Renderer evaluation failed.");
  return response.result?.value;
}

async function waitFor(client, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await delay(120);
  }
  throw new Error(`Timed out waiting for renderer state: ${expression}`);
}

async function navigate(client, url) {
  const marker = `desktop-ui-navigation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await evaluate(client, `globalThis.__desktopUiNavigationMarker = ${JSON.stringify(marker)}`);
  await client.send("Page.navigate", { url });
  await waitFor(client, `globalThis.__desktopUiNavigationMarker !== ${JSON.stringify(marker)}`, 30_000);
  await waitFor(client, "document.readyState === 'complete'", 45_000);
}

async function click(client, selector, dataset = {}) {
  await client.send("Page.bringToFront");
  const point = await evaluate(client, `(() => {
    const dataset = ${JSON.stringify(dataset)};
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return !candidate.disabled && rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" &&
        Object.entries(dataset).every(([key, value]) => candidate.dataset?.[key] === value);
    });
    if (!element) return null;
    element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && element.contains(hit) ? { x, y } : null;
  })()`);
  if (!point) throw new Error(`Cannot send CDP mouse input to ${selector}; it is absent or obstructed.`);
  for (const event of [
    { type: "mouseMoved", ...point },
    { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 },
  ]) await client.send("Input.dispatchMouseEvent", event);
}

async function inputSnapshot(client, selector) {
  return evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    return element ? {
      focused: document.activeElement === element,
      value: element.value,
      selection_start: element.selectionStart,
      selection_end: element.selectionEnd,
    } : null;
  })()`);
}

async function setInput(client, selector, value, trace) {
  trace.before = await inputSnapshot(client, selector);
  await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    globalThis.__desktopUiInputEvents = [];
    element?.addEventListener("input", (event) => globalThis.__desktopUiInputEvents.push({ value: element.value, inputType: event.inputType || "" }));
  })()`);
  await click(client, selector);
  await waitFor(client, `document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
  trace.after_focus = await inputSnapshot(client, selector);
  const existingValue = await evaluate(client, `document.querySelector(${JSON.stringify(selector)})?.value || ""`);
  if (existingValue) {
    await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
    trace.after_select_all = await inputSnapshot(client, selector);
    await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
    await waitFor(client, `document.querySelector(${JSON.stringify(selector)})?.value === ""`);
    trace.after_clear = await inputSnapshot(client, selector);
  }
  await client.send("Input.insertText", { text: value });
  await waitFor(client, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`);
  trace.after_insert = await inputSnapshot(client, selector);
  trace.input_events = await evaluate(client, "globalThis.__desktopUiInputEvents || []");
}

async function capture(client, evidence, name) {
  const screenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
  const file = path.join(outputDir, `${name}.png`);
  await writeFile(file, screenshot.data, "base64");
  evidence.screenshots.push(file);
}

function injectedFetchSource(responses) {
  return `(() => {
    const responses = ${JSON.stringify(responses)};
    const originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const fixture = responses[url.pathname + url.search] ?? responses[url.pathname];
      if (!fixture) return originalFetch(input, init);
      return new Response(JSON.stringify(fixture.body), { status: fixture.status || 200, headers: { "content-type": "application/json" } });
    };
  })();`;
}

async function withFetchFixtures(client, responses, run) {
  const { identifier } = await client.send("Page.addScriptToEvaluateOnNewDocument", { source: injectedFetchSource(responses) });
  try {
    return await run();
  } finally {
    await client.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => null);
    await navigate(client, `${studioBase}/?nav=orchestrator`).catch(() => null);
  }
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const evidence = { schema_version: 1, started_at: new Date().toISOString(), studio_base: studioBase, cdp_port: cdpPort, phases: [], input_transactions: [], presentation: {}, screenshots: [], ok: false };
  let client;
  try {
    const targets = await json(`http://127.0.0.1:${cdpPort}/json/list`);
    const target = targets.find((item) => item.type === "page" && item.title === "My Mate Studio");
    if (!target?.webSocketDebuggerUrl) throw new Error("My Mate Studio Electron page was not found on CDP.");
    client = connect(target.webSocketDebuggerUrl);
  await client.ready;
    await Promise.all([client.send("Page.enable"), client.send("Runtime.enable"), client.send("Emulation.clearDeviceMetricsOverride").catch(() => null)]);

    if (!inboxSessionId) throw new Error("MY_MATE_DESKTOP_UI_E2E_SESSION_ID must name an existing isolated Session for the Inbox navigation check.");
    const inboxDetail = await json(`${studioBase}/api/sessions/${encodeURIComponent(inboxSessionId)}?include=summary`);
    const inboxTitle = String(inboxDetail?.session?.title || inboxDetail?.mission?.title || "").trim();
    const inboxSummary = String(inboxDetail?.mission?.mission_projection?.view?.summary || "");
    const inboxConversationMarker = inboxSummary.includes("RECOVERY_COMPLETE") ? "RECOVERY_COMPLETE" : "";
    if (!inboxTitle) throw new Error(`Could not resolve a visible title for Inbox Session ${inboxSessionId}.`);
    evidence.presentation.inbox_expected = { session_id: inboxSessionId, title: inboxTitle, conversation_marker: inboxConversationMarker || null };
    await navigate(client, `${studioBase}/?nav=orchestrator`);
    await waitFor(client, "!!document.querySelector('[data-field=\"planner.intent\"]')");
    const draft = `UI acceptance draft ${stamp}`;
    const inputTransaction = { selector: '[data-field="planner.intent"]', expected_value: draft };
    evidence.input_transactions.push(inputTransaction);
    await setInput(client, '[data-field="planner.intent"]', draft, inputTransaction);
    await click(client, '[data-action="switch-nav"][data-nav="settings"]');
    await waitFor(client, "!!document.querySelector('[data-action=\"open-studio-setup\"]')");
    await click(client, '[data-action="open-studio-setup"]');
    await waitFor(client, "!!document.querySelector('.setup-modal') && document.querySelector('.setup-modal').contains(document.activeElement)");
    await capture(client, evidence, "01-setup-focus");
    await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor(client, `!document.querySelector('.setup-modal') && document.activeElement?.dataset?.action === "open-studio-setup"`);
    await click(client, '[data-action="switch-navigation-tab"][data-tab="task"]');
    await waitFor(client, `document.querySelector('[data-field="planner.intent"]')?.value === ${JSON.stringify(draft)}`);
    evidence.phases.push({ name: "setup_focus_draft_and_trigger_restore", ok: true });

    await withFetchFixtures(client, {
      "/api/approvals": { body: { items: [{ approval_id: "ui-approval", session_id: inboxSessionId, summary: "Renderer fallback approval" }] } },
      "/api/human-inputs": { body: { items: [] } },
      "/api/supervision/alerts?status=open": { body: { items: [] } },
      "/api/runtime/workspace-change-sets": { body: { items: [] } },
      "/api/memory-candidates?status=pending": { body: { items: [] } },
      "/api/notifications?status=active": { body: { items: [] } },
    }, async () => {
      await navigate(client, `${studioBase}/?nav=inbox`);
      const inboxTaskSelector = '[data-action="open-inbox-task"]';
      await waitFor(client, `[...document.querySelectorAll(${JSON.stringify(inboxTaskSelector)})].some((item) => item.dataset.sessionId === ${JSON.stringify(inboxSessionId)})`);
      await click(client, inboxTaskSelector, { sessionId: inboxSessionId });
      await waitFor(client, `(() => {
        const text = document.body.innerText;
        return new URL(location.href).searchParams.get("session") === ${JSON.stringify(inboxSessionId)} &&
          document.querySelector(".workspace .topbar h2")?.textContent?.trim() === ${JSON.stringify(inboxTitle)} &&
          !!document.querySelector(".task-active-workbench") &&
          !document.querySelector(".task-home-workbench") &&
          !!document.querySelector("[aria-label='Message My Mate']") &&
          !text.includes("NEW TASK") &&
          ${inboxConversationMarker ? `text.includes(${JSON.stringify(inboxConversationMarker)})` : "true"};
      })()`, 45_000);
      await capture(client, evidence, "02-inbox-session-fallback");
      evidence.phases.push({ name: "inbox_session_fallback_navigated", ok: true, session_id: inboxSessionId });
    });

    await withFetchFixtures(client, {
      "/api/memory-observability": { status: 503, body: { error: "intentional UI acceptance fault" } },
      "/api/memories": { body: { items: [{ memory_id: "ui-memory", content: "Fixture Memory remains visible during optional panel failure.", kind: "preference", scope_kind: "workspace", scope_id: "default", version: 1, status: "active", sensitivity: "normal", tags: [], updated_at: "2026-09-17T00:00:00.000Z" }] } },
    }, async () => {
      await navigate(client, `${studioBase}/?nav=memory`);
      await waitFor(client, "document.body.innerText.includes('1 Memory panels could not refresh; showing the last saved data.') && document.body.innerText.includes('Fixture Memory remains visible during optional panel failure.')", 45_000);
      await capture(client, evidence, "03-memory-partial-failure");
      evidence.phases.push({ name: "memory_partial_failure_visible", ok: true, endpoint: "/api/memory-observability" });
    });

    await withFetchFixtures(client, {
      "/api/memory-retrieval/status": { status: 503, body: { error: "intentional core Memory fault" } },
      "/api/memories": { status: 503, body: { error: "intentional core Memory fault" } },
    }, async () => {
      await navigate(client, `${studioBase}/?nav=memory`);
      await waitFor(client, "document.body.innerText.includes('Core Memory data could not refresh.') && document.body.innerText.includes('Memory data is unavailable') && document.querySelector('.memory-workspace .badge')?.textContent?.trim() === 'Unavailable'", 45_000);
      await capture(client, evidence, "04-memory-core-failure");
      evidence.phases.push({ name: "memory_core_failure_not_presented_as_empty_success", ok: true });
    });

    await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await navigate(client, `${studioBase}/?nav=orchestrator`);
    await waitFor(client, `(() => {
      const summary = document.querySelector(".task-start-ownership-summary");
      const values = [...(summary?.querySelectorAll("strong") || [])].map((item) => item.textContent.trim());
      return values.length === 3 && values[0] !== "Choose a Workspace" && values[2] !== "Choose a model" &&
        !document.body.innerText.includes("Loading model connections");
    })()`, 45_000);
    evidence.presentation.ownership_summary = await evaluate(client, `(() => [...document.querySelectorAll(".task-start-ownership-summary strong")].map((item) => item.textContent.trim()))()`);
    const zooms = [];
    for (const scale of [1, 1.25, 1.5]) {
      await client.send("Emulation.setPageScaleFactor", { pageScaleFactor: scale });
      await delay(180);
      const metrics = await evaluate(client, `(() => {
        const summary = document.querySelector('.task-start-ownership-summary');
        const computed = getComputedStyle(summary);
        return summary ? {
          scale: ${scale}, font_size: computed.fontSize, color: computed.color,
          client_width: summary.clientWidth, scroll_width: summary.scrollWidth,
          visible: summary.getBoundingClientRect().width > 0,
          labels: [...summary.querySelectorAll('small')].map((item) => item.textContent.trim()),
        } : null;
      })()`);
      if (!metrics?.visible || Number.parseFloat(metrics.font_size) < 12 || metrics.scroll_width > metrics.client_width || !metrics.labels.includes("Main model")) {
        throw new Error(`Ownership summary failed at ${scale * 100}%: ${JSON.stringify(metrics)}`);
      }
      zooms.push(metrics);
      await capture(client, evidence, `05-pinch-${Math.round(scale * 100)}`);
    }
    await client.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await client.send("Emulation.clearDeviceMetricsOverride");
    evidence.phases.push({ name: "ownership_summary_pinch_scale", ok: true, scope: "CDP page-scale visual evidence; Electron webContents zoom is not changed by this run.", zooms });
    evidence.ok = evidence.phases.every((phase) => phase.ok);
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await client?.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 }).catch(() => null);
    await client?.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
    client?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
