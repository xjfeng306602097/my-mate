import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

const port = process.env.MY_MATE_DESKTOP_CDP_PORT || "9223";
const base = process.env.MY_MATE_DESKTOP_URL || "http://127.0.0.1:6374";
const outputDir = path.resolve(process.env.MY_MATE_DESKTOP_CAPABILITY_E2E_OUT || "output/desktop-task-capability-e2e");
const procedureId = `desktop-e2e-procedure-${Date.now()}`;
const procedureOnly = process.env.MY_MATE_DESKTOP_CAPABILITY_SCOPE === "procedure";

async function json(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 800)}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to Desktop CDP.")), 10_000);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || "CDP command failed"));
    else entry.resolve(message.result || {});
  });
  socket.on("close", () => {
    for (const entry of pending.values()) entry.reject(new Error("Desktop CDP connection closed."));
    pending.clear();
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
  };
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Renderer evaluation failed");
  return result.result?.value;
}

async function waitFor(client, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

let navigationSequence = 0;
async function navigate(client, url) {
  const marker = `capability-e2e-${Date.now()}-${++navigationSequence}`;
  await evaluate(client, `globalThis.__capabilityE2EMarker = ${JSON.stringify(marker)}`);
  await client.send("Page.navigate", { url });
  await waitFor(client, `globalThis.__capabilityE2EMarker !== ${JSON.stringify(marker)}`, 30_000);
  await waitFor(client, "document.readyState === 'complete'", 30_000);
}

async function click(client, selector) {
  await client.send("Page.bringToFront");
  const point = await evaluate(client, `(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => {
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return (rect.width > 0 || rect.height > 0) && style.display !== 'none' && style.visibility !== 'hidden';
    });
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, hit: hit ? { tag: hit.tagName, action: hit.dataset?.action || '', className: String(hit.className || '') } : null, hitTarget: !!hit && element.contains(hit) };
  })()`);
  if (!point) throw new Error(`Missing visible selector: ${selector}`);
  if (!point.hitTarget) throw new Error(`Selector is obstructed: ${selector} ${JSON.stringify(point)}`);
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: point.x, y: point.y });
  await new Promise((resolve) => setTimeout(resolve, 120));
}

async function clickUntil(client, selector, expression, timeoutMs = 12_000) {
  await click(client, selector);
  try {
    await waitFor(client, expression, 1_200);
    return { physical: true, rendererFallback: false };
  } catch {
    // Electron can replace the renderer between the physical hit-test and
    // delegated listener dispatch. Keep the physical attempt first, then use
    // one bounded renderer click so the E2E remains diagnosable rather than
    // silently hanging on a transient repaint race.
    await evaluate(client, `document.querySelector(${JSON.stringify(selector)})?.click()`);
    try {
      await waitFor(client, expression, timeoutMs);
      return { physical: true, rendererFallback: true };
    } catch (firstFallbackError) {
      // A stale workspace context menu can consume the first delegated click
      // while it closes itself. A second bounded click is still a real UI
      // action and prevents that unrelated overlay from masking the target.
      await evaluate(client, `document.querySelector(${JSON.stringify(selector)})?.click()`);
      await waitFor(client, expression, timeoutMs);
      return { physical: true, rendererFallback: true, secondRendererAttempt: true, firstFallbackError: String(firstFallbackError?.message || firstFallbackError) };
    }
  }
}

async function typeInto(client, selector, value) {
  await click(client, selector);
  const actual = await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(value)} }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return element.value;
  })()`);
  if (actual !== value) throw new Error(`Field value was not applied for ${selector}: ${JSON.stringify(actual)}`);
  await new Promise((resolve) => setTimeout(resolve, 100));
}

async function screenshot(client, name) {
  await writeFile(path.join(outputDir, `${name}.txt`), String(await evaluate(client, "document.body.innerText")), "utf8");
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await new Promise((resolve) => setTimeout(resolve, attempt * 700));
      const result = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }, 90_000);
      await writeFile(path.join(outputDir, `${name}.png`), Buffer.from(result.data, "base64"));
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`Desktop screenshot failed: ${name}`);
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const targets = await json(`http://127.0.0.1:${port}/json/list`);
  const target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl && (item.title === "My Mate Studio" || item.url.startsWith(base)));
  if (!target) throw new Error("No My Mate Studio page is available on the Desktop CDP port.");
  const client = connect(target.webSocketDebuggerUrl);
  await client.ready;
  const evidence = { started_at: new Date().toISOString(), procedure_id: procedureId, steps: [], screenshots: [] };
  try {
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Emulation.clearDeviceMetricsOverride").catch(() => null);

    if (!procedureOnly) {
    await navigate(client, `${base}/?nav=orchestrator`);
    await waitFor(client, `!!document.querySelector('[aria-label="Task description"]')`);
    await screenshot(client, "01-new-task-auto");
    evidence.screenshots.push("01-new-task-auto.png");
    const initial = await evaluate(client, "({ visibleRoute: !!document.querySelector('.task-route-trigger'), visibleAutoChoice: !!document.querySelector('[data-action=\"select-task-route\"][data-mode=\"auto\"]'), options: !!document.querySelector('[data-action=\"toggle-task-execution-options\"]') })");
    if (initial.visibleRoute || initial.visibleAutoChoice || !initial.options) throw new Error(`New Task did not keep automatic routing behind Task options: ${JSON.stringify(initial)}`);
    evidence.steps.push({ name: "new_task_defaults_automatic_without_route_choice", ok: true, surface: initial });

    const routeMenuClick = await clickUntil(client, '[data-action="toggle-task-execution-options"]', `!!document.querySelector('.task-execution-options[open] [data-action="select-task-route"][data-mode="direct"]')`);
    const directClick = await clickUntil(client, '[data-action="select-task-route"][data-mode="direct"]', `!!document.querySelector('[data-action="select-task-route"][data-mode="direct"] .badge.success')`);
    await screenshot(client, "02-route-single-agent");
    evidence.screenshots.push("02-route-single-agent.png");
    evidence.steps.push({ name: "physical_single_agent_route_selection", ok: true, options_click: routeMenuClick, single_agent_click: directClick });

    await typeInto(client, '[aria-label="Task description"]', "/workflow");
    await clickUntil(client, '[data-action="orchestrator-send-message"]', `!!document.querySelector('[data-action="select-task-route"][data-mode="auto"]')`);
    const pickerOpen = await evaluate(client, "!!document.querySelector('.task-execution-options[open]')");
    if (!pickerOpen) throw new Error("/workflow did not open the execution path picker.");
    const workflowCount = await evaluate(client, "document.querySelectorAll('[data-action=\"select-task-route\"][data-mode=\"template\"]').length");
    evidence.steps.push({ name: "workflow_command_opens_picker", ok: true, published_workflow_count: workflowCount });
    if (workflowCount > 0) {
      await clickUntil(client, '[data-action="select-task-route"][data-mode="template"]', `!!document.querySelector('[data-action="select-task-route"][data-mode="template"] .badge.success')`);
      await screenshot(client, "03-published-workflow-selected");
      evidence.screenshots.push("03-published-workflow-selected.png");
      evidence.steps.push({ name: "physical_published_workflow_selection", ok: true });
    } else {
      evidence.steps.push({ name: "physical_published_workflow_selection", ok: false, skipped: true, reason: "No published Workflow was available in the current catalog." });
    }

    const sessions = await json(`${base}/api/sessions`);
    const completedSession = (sessions.items || []).find((item) => item.status === "completed") || (sessions.items || []).find((item) => item.session_id);
    if (completedSession) {
      await navigate(client, `${base}/?nav=orchestrator&session=${encodeURIComponent(completedSession.session_id)}`);
      await waitFor(
        client,
        `!!document.querySelector('.task-conversation-rail [data-action="copy-session-id"][data-session-id=${JSON.stringify(completedSession.session_id)}]')`,
        45_000,
      );
      const usageVisible = await evaluate(client, "!!document.querySelector('.sidebar-conversation-usage') && !document.querySelector('.task-conversation-rail .sidebar-conversation-usage')");
      await screenshot(client, "04-conversation-usage");
      evidence.screenshots.push("04-conversation-usage.png");
      evidence.steps.push({ name: "conversation_usage_visible", ok: usageVisible, session_id: completedSession.session_id });
      if (!usageVisible) throw new Error("Conversation Usage was not visible in the left sidebar for the completed session.");
    } else {
      evidence.steps.push({ name: "conversation_usage_visible", ok: false, skipped: true, reason: "No persisted session was available." });
    }
    }

    await navigate(client, `${base}/?nav=registry`);
    const skillTab = '[data-action="select-registry-section"][data-section="skills"]';
    await waitFor(client, `!!document.querySelector(${JSON.stringify(skillTab)})`, 45_000);
    if (await evaluate(client, `!!document.querySelector(${JSON.stringify(skillTab)})`)) {
      const skillTabClick = await clickUntil(client, skillTab, `!!document.querySelector('.skill-host-manager')`);
      await waitFor(client, `!!document.querySelector('.skill-host-manager')`);
      evidence.steps.push({ name: "skills_registry_opened", ok: true, click: skillTabClick });
    }
    await clickUntil(client, '[data-action="open-procedure-skill"]', `!!document.querySelector('[data-field="skillHost.procedure.name"]')`);
    await typeInto(client, '[data-field="skillHost.procedure.name"]', "Desktop E2E Procedure");
    await typeInto(client, '[data-field="skillHost.procedure.id"]', procedureId);
    await typeInto(client, '[data-field="skillHost.procedure.description"]', "A deterministic Procedure Skill created through the Desktop UI smoke test.");
    await typeInto(client, '[data-field="skillHost.procedure.instructions"]', "1. Read the supplied task context.\n2. Apply the verified procedure.\n3. Return the result and validation evidence.");
    await typeInto(client, '[data-field="skillHost.procedure.activationKeywords"]', "desktop e2e, procedure smoke");
    await clickUntil(client, '[data-action="create-procedure-skill"]', `document.body.innerText.includes('Desktop E2E Procedure')`, 45_000);
    const packageList = await json(`${base}/api/skill-host/packages`);
    const createdPackage = (packageList.items || []).find((item) => item.skill_id === procedureId);
    await screenshot(client, "05-procedure-skill-created");
    evidence.screenshots.push("05-procedure-skill-created.png");
    evidence.steps.push({ name: "procedure_skill_created_from_desktop", ok: createdPackage?.status === "ready" && createdPackage?.enabled === true, skill_id: procedureId, version: createdPackage?.version || null, status: createdPackage?.status || null });
    if (!createdPackage || createdPackage.status !== "ready") throw new Error(`Procedure Skill was not ready after Desktop creation: ${JSON.stringify(createdPackage)}`);

    evidence.ok = evidence.steps.every((step) => step.ok || step.skipped === true);
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), JSON.stringify(evidence, null, 2), "utf8");
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.ok) throw new Error("Desktop task capability evidence contains a failed step.");
  } catch (error) {
    evidence.ok = false;
    evidence.error = error instanceof Error ? error.stack || error.message : String(error);
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), JSON.stringify(evidence, null, 2), "utf8");
    throw error;
  } finally {
    client.close();
  }
}

await main();
