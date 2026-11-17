import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";
import { resolveDesktopE2eEndpoints } from "./desktop-e2e-endpoints.mjs";

// Renderer-only visual acceptance. It never sends a Task, writes a Provider,
// creates a Workspace, or replaces any desktop/runtime profile data.
const endpoints = resolveDesktopE2eEndpoints();
const cdpPort = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || "9223");
const existingSessionId = String(
  process.env.MY_MATE_DESIGN_UI_SESSION_ID || process.env.MY_MATE_DESKTOP_UI_E2E_SESSION_ID || "",
).trim();
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.resolve(
  process.cwd(),
  process.env.MY_MATE_DESIGN_UI_E2E_OUT || `output/desktop-ui-design-acceptance-e2e/${stamp}`,
);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to Electron CDP.")), 12_000);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(message.error.message || "CDP request failed.")) : entry.resolve(message.result || {});
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for CDP ${method}.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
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

async function waitFor(client, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await delay(120);
  }
  throw new Error(`Timed out waiting for: ${expression}`);
}

async function click(client, selector, dataset = {}) {
  await client.send("Page.bringToFront");
  const point = await evaluate(client, `(() => {
    const expected = ${JSON.stringify(dataset)};
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return !candidate.disabled && rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" &&
        Object.entries(expected).every(([key, value]) => candidate.dataset?.[key] === value);
    });
    if (!element) return null;
    element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && element.contains(hit) ? { x, y } : null;
  })()`);
  if (!point) throw new Error(`Cannot click ${selector}; it is absent, hidden, disabled, or covered.`);
  for (const event of [
    { type: "mouseMoved", ...point },
    { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 },
  ]) await client.send("Input.dispatchMouseEvent", event);
}

async function press(client, key, code, options = {}) {
  const modifiers = (options.control ? 2 : 0) | (options.shift ? 8 : 0);
  await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, modifiers, windowsVirtualKeyCode: options.keyCode || 0 });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: options.keyCode || 0 });
}

async function capture(client, evidence, name) {
  const screenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }, 45_000);
  const file = path.join(outputDir, `${name}.png`);
  await writeFile(file, screenshot.data, "base64");
  evidence.screenshots.push(file);
}

async function layoutSnapshot(client, label) {
  return evaluate(client, `(() => {
    const root = document.documentElement;
    const body = document.body;
    const viewport = { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, page_scale: window.visualViewport?.scale || 1 };
    return {
      label: ${JSON.stringify(label)},
      viewport,
      root_scroll_width: root.scrollWidth,
      root_client_width: root.clientWidth,
      body_scroll_width: body?.scrollWidth || 0,
      body_client_width: body?.clientWidth || 0,
      horizontal_overflow: root.scrollWidth > root.clientWidth + 1 || (body && body.scrollWidth > body.clientWidth + 1),
      title: document.querySelector('.workspace .topbar h2')?.textContent?.trim() || document.querySelector('.product-surface h3, .panel h3')?.textContent?.trim() || '',
    };
  })()`);
}

async function assertFits(client, evidence, label) {
  const snapshot = await layoutSnapshot(client, label);
  evidence.layouts.push(snapshot);
  if (snapshot.horizontal_overflow) throw new Error(`Horizontal overflow at ${label}: ${JSON.stringify(snapshot)}`);
  return snapshot;
}

async function openTab(client, tab, title, evidence, shot) {
  await click(client, '[data-action="switch-navigation-tab"]', { tab });
  await waitFor(client, `document.body.innerText.includes(${JSON.stringify(title)})`);
  await assertFits(client, evidence, `default-${tab}`);
  await capture(client, evidence, shot);
}

async function openAdvanced(client, nav, title, evidence, shot) {
  await click(client, '[data-action="switch-navigation-tab"]', { tab: "advanced" });
  await click(client, '[data-action="switch-nav"]', { nav });
  await waitFor(client, `document.body.innerText.includes(${JSON.stringify(title)})`);
  await assertFits(client, evidence, `default-advanced-${nav}`);
  await capture(client, evidence, shot);
}

async function captureNarrowPages(client, evidence) {
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const pages = [
    { tab: "task", title: "What should My Mate work on?", label: "task" },
    { tab: "scheduled", title: "Scheduled Tasks", label: "scheduled" },
    { tab: "inbox", title: "attention", label: "inbox", titleCheck: false },
  ];
  for (const page of pages) {
    await click(client, '[data-action="switch-navigation-tab"]', { tab: page.tab });
    if (page.titleCheck) await waitFor(client, `document.body.innerText.includes(${JSON.stringify(page.title)})`);
    else await waitFor(client, "!!document.querySelector('.product-surface, .task-home-workbench')");
    await assertFits(client, evidence, `narrow-${page.label}`);
    if (page.tab === "task") {
      const controls = await evaluate(client, `(() => {
        window.scrollTo(0, 0);
        const rect = (selector) => {
          const item = document.querySelector(selector);
          const bounds = item?.getBoundingClientRect();
          return bounds ? { top: bounds.top, bottom: bounds.bottom, width: bounds.width, height: bounds.height } : null;
        };
        return { input: rect('[aria-label="Task description"]'), send: rect('.task-start-button'),
          navigation: document.querySelector('[data-action="toggle-workspace-navigation"]')?.getAttribute('aria-expanded'), height: innerHeight };
      })()`);
      evidence.narrow_new_task_controls = controls;
      if (!controls.input?.height || !controls.send?.height || controls.input.top < 0 || controls.send.bottom > controls.height || controls.navigation !== "false") {
        throw new Error(`New task controls require scrolling past navigation: ${JSON.stringify(controls)}`);
      }
      await click(client, '[data-action="toggle-workspace-navigation"]');
      await waitFor(client, `document.querySelector('[data-action="toggle-workspace-navigation"]')?.getAttribute('aria-expanded') === 'true'`);
      await press(client, "Enter", "Enter", { keyCode: 13 });
      await waitFor(client, `document.activeElement?.dataset.action === 'toggle-workspace-navigation' && document.activeElement.getAttribute('aria-expanded') === 'false'`);
    }
    await capture(client, evidence, `narrow-${page.label}`);
  }
  for (const page of [
    { nav: "memory", title: "Memory Center", label: "memory" },
    { nav: "library", title: "Reusable workflows", label: "library" },
    { nav: "agents", title: "Agents", label: "agents" },
  ]) {
    await click(client, '[data-action="switch-navigation-tab"]', { tab: "advanced" });
    await click(client, '[data-action="switch-nav"]', { nav: page.nav });
    await waitFor(client, `document.body.innerText.includes(${JSON.stringify(page.title)})`);
    await assertFits(client, evidence, `narrow-${page.label}`);
    await capture(client, evidence, `narrow-${page.label}`);
  }
}

async function assertPaletteNotCovered(client, evidence) {
  await press(client, "k", "KeyK", { control: true, keyCode: 75 });
  await waitFor(client, "!!document.querySelector('.command-palette')");
  const snapshot = await evaluate(client, `(() => {
    const palette = document.querySelector('.command-palette');
    const rect = palette?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(24, rect.height / 2));
    return { rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, viewport_width: innerWidth, viewport_height: innerHeight, hit_inside: Boolean(hit && palette.contains(hit)) };
  })()`);
  if (!snapshot || snapshot.rect.left < -1 || snapshot.rect.right > snapshot.viewport_width + 1 || !snapshot.hit_inside) {
    throw new Error(`Command palette is clipped or covered: ${JSON.stringify(snapshot)}`);
  }
  evidence.palette = snapshot;
  await capture(client, evidence, "narrow-command-palette");
  await press(client, "Escape", "Escape", { keyCode: 27 });
  await waitFor(client, "!document.querySelector('.command-palette')");
  if (!await evaluate(client, "!!document.querySelector('.task-workspace-rail')")) throw new Error("Escape closed the background Task rail instead of only the command palette.");
}

async function assertSessionHeaderAndRail(client, evidence) {
  if (!existingSessionId) throw new Error("MY_MATE_DESIGN_UI_SESSION_ID must identify an existing isolated Task for breadcrumb and rail checks.");
  const detail = await getJson(`${endpoints.studioBase}/api/sessions/${encodeURIComponent(existingSessionId)}?include=summary`);
  const title = String(detail?.session?.title || detail?.mission?.title || "").trim();
  const registeredProjectId = String(detail?.task_workspace?.project?.project_id || detail?.session?.metadata?.local_project_id || "").trim();
  if (!title || !registeredProjectId) throw new Error("Existing Task must include a title and bound Workspace project for UI design acceptance.");

  // Navigate by a rendered sidebar Task item rather than a direct route.
  await click(client, '[data-action="switch-navigation-tab"]', { tab: "task" });
  await waitFor(client, "!!document.querySelector('.workspace-task-item')");
  // Restoring desktop metrics schedules a sidebar re-render. Re-observe and
  // retry a navigation click if that repaint removed its mouse-down target.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await click(client, '.workspace-task-item', { sessionId: existingSessionId });
    try {
      await waitFor(client, `document.querySelector('.workspace .topbar h2')?.textContent?.trim() === ${JSON.stringify(title)} && !!document.querySelector('.task-header-breadcrumb') && !document.querySelector('.task-switch-pending')`, 4_000);
      break;
    } catch (error) {
      if (attempt === 2) throw error;
      evidence.session_navigation_click_retries = attempt + 1;
    }
  }
  const header = await evaluate(client, `(() => {
    const expectedProject = ${JSON.stringify(registeredProjectId)};
    const sidebarProject = document.querySelector('.workspace-project-select[data-registered-project-id="' + CSS.escape(expectedProject) + '"] strong')?.textContent?.trim() || '';
    const breadcrumb = [...document.querySelectorAll('.task-header-breadcrumb strong')].map((item) => item.textContent.trim());
    const context = [...document.querySelectorAll('.task-header-context-item')].map((item) => item.textContent.trim());
    return { sidebar_project: sidebarProject, breadcrumb, context };
  })()`);
  if (header.breadcrumb[0] !== header.sidebar_project || header.breadcrumb[1] !== "Task") {
    throw new Error(`Task breadcrumb did not resolve its Session Workspace: ${JSON.stringify(header)}`);
  }
  evidence.session_header = { session_id: existingSessionId, title, registered_project_id: registeredProjectId, ...header };
  await assertFits(client, evidence, "default-existing-task");
  await capture(client, evidence, "existing-task-header");

  const trigger = '[data-action="open-task-rail-tab"][data-tab="task"]';
  await waitFor(client, `!!document.querySelector(${JSON.stringify(trigger)})`);
  await click(client, trigger);
  await waitFor(client, "!!document.querySelector('.task-workspace-rail')");
  await assertFits(client, evidence, "default-existing-task-rail-open");
  await capture(client, evidence, "existing-task-rail-open");
  await click(client, '[data-action="toggle-task-rail"]');
  await waitFor(client, "!document.querySelector('.task-workspace-rail')");
  evidence.rail = { opened_and_closed: true };
}

async function assertNarrowRail(client, evidence) {
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitFor(client, "!!document.querySelector('.task-header-breadcrumb')");
  await click(client, '[data-action="open-task-rail-tab"]', { tab: "task" });
  await waitFor(client, "!!document.querySelector('.task-workspace-rail')");
  await waitFor(client, "document.querySelector('.task-workspace-rail').getAnimations().every(animation => animation.playState === 'finished')");
  const rail = await evaluate(client, `(() => {
    const rect = document.querySelector('.task-workspace-rail')?.getBoundingClientRect();
    return rect ? { left: rect.left, right: rect.right, width: rect.width, viewport_width: document.documentElement.clientWidth } : null;
  })()`);
  if (!rail || rail.left < -1 || rail.right > rail.viewport_width + 1 || Math.abs(rail.right - rail.viewport_width) > 2) {
    throw new Error(`Narrow Task rail is not right aligned: ${JSON.stringify(rail)}`);
  }
  evidence.narrow_rail = rail;
  await capture(client, evidence, "narrow-existing-task-rail");
  await assertPaletteNotCovered(client, evidence);

  // Electron menu accelerators require native window input. Renderer CDP
  // keyboard events do not reach that path; do not label page scale as zoom.
  await client.send("Emulation.clearDeviceMetricsOverride");
  evidence.actual_electron_zoom = { verified_by_this_driver: false, required_method: "Native Electron window Ctrl+Shift+Equal; record viewport and DPR separately." };

}

async function assertCompactComposer(client, evidence) {
  // Reproduce the CSS viewport observed during native 157.7% zoom. This
  // geometry regression is distinct from the native shortcut verification.
  await client.send("Emulation.setDeviceMetricsOverride", { width: 929, height: 585, deviceScaleFactor: 1, mobile: false });
  await waitFor(client, "!!document.querySelector('.task-chat-send')");
  const composer = await evaluate(client, `(() => {
    const send = document.querySelector('.task-chat-send');
    const center = document.querySelector('.task-workspace-grid > .desktop-center');
    // Scroll only the user-scrollable center. scrollIntoView could also scroll
    // overflow:hidden ancestors and hide the exact clipping regression.
    center.scrollTop = center.scrollHeight;
    const rect = send.getBoundingClientRect();
    const panel = document.querySelector('.task-chat-composer').getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const clippedBy = [];
    for (let parent = send.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (!['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowY)) continue;
      const bounds = parent.getBoundingClientRect();
      if (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) clippedBy.push(parent.className);
    }
    return { viewport_height: innerHeight, composer_top: panel.top, composer_bottom: panel.bottom,
      send_top: rect.top, send_bottom: rect.bottom, send_hit: !!hit && send.contains(hit), clipped_by: clippedBy };
  })()`);
  evidence.compact_composer = composer;
  if (!composer.send_hit || composer.send_top < 0 || composer.send_bottom > 586 || composer.clipped_by.length) {
    throw new Error(`Compact composer send control is clipped: ${JSON.stringify(composer)}`);
  }
  await assertFits(client, evidence, "compact-existing-task-composer");
  await capture(client, evidence, "compact-existing-task-composer");
  await client.send("Emulation.clearDeviceMetricsOverride");
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const evidence = { schema_version: 1, mode: "Electron renderer CDP input only", started_at: new Date().toISOString(), endpoints, cdp_port: cdpPort, screenshots: [], layouts: [], phases: [], ok: false };
  let client;
  try {
    const targets = await getJson(`http://127.0.0.1:${cdpPort}/json/list`);
    const target = targets.find((item) => item.type === "page" && item.title === "My Mate Studio");
    if (!target?.webSocketDebuggerUrl) throw new Error("My Mate Studio Electron page was not found on CDP.");
    client = connect(target.webSocketDebuggerUrl);
    await client.ready;
    await Promise.all([client.send("Page.enable"), client.send("Runtime.enable"), client.send("Emulation.clearDeviceMetricsOverride")]);

    // The Tasks tab can restore an existing active Task. Verify the real
    // navigation target rather than assuming the draft home is always shown.
    await click(client, '[data-action="switch-navigation-tab"]', { tab: "task" });
    await waitFor(client, "!!document.querySelector('.desktop-nav-new-task')");
    await assertFits(client, evidence, "default-tasks");
    await capture(client, evidence, "default-tasks");
    await click(client, '.desktop-nav-new-task');
    await waitFor(client, "!!document.querySelector('.task-home-workbench') && !document.querySelector('.task-active-workbench')");
    await assertFits(client, evidence, "default-new-task");
    await capture(client, evidence, "default-new-task");
    await click(client, '[data-action="switch-nav"]', { nav: "settings" });
    await waitFor(client, "document.body.innerText.includes('Ready to work')");
    await assertFits(client, evidence, "default-settings");
    await capture(client, evidence, "default-settings");
    await openTab(client, "inbox", "attention", evidence, "default-inbox");
    await openTab(client, "scheduled", "Scheduled Tasks", evidence, "default-scheduled");
    await openAdvanced(client, "memory", "Memory Center", evidence, "default-memory");
    await openAdvanced(client, "library", "Reusable workflows", evidence, "default-library");
    await openAdvanced(client, "agents", "Agents", evidence, "default-agents");
    evidence.phases.push({ name: "default_navigation_and_overflow", ok: true });

    await captureNarrowPages(client, evidence);
    evidence.phases.push({ name: "narrow_navigation_and_overflow", ok: true });
    await client.send("Emulation.clearDeviceMetricsOverride");

    await assertSessionHeaderAndRail(client, evidence);
    await assertCompactComposer(client, evidence);
    await assertNarrowRail(client, evidence);
    evidence.phases.push({ name: "existing_task_header_rail_and_palette", ok: true });
    evidence.ok = true;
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
