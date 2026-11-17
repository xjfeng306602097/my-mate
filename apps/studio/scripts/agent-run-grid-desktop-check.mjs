import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

const cdpBase = `http://127.0.0.1:${process.env.MY_MATE_DESKTOP_CDP_PORT || "9223"}`;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const outputDir = path.join(repoRoot, "tmp", "agent-run-grid-e2e");

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} from ${url}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;
  const ready = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.on("message", (payload) => {
    const message = JSON.parse(String(payload));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    for (const listener of listeners.get(message.method) || []) listener(message.params || {});
  });
  return {
    ready,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, listener) {
      listeners.set(method, [...(listeners.get(method) || []), listener]);
    },
    close() {
      socket.close();
    },
  };
}

async function evaluate(client, expression) {
  const response = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text || "Renderer evaluation failed");
  return response.result?.value;
}

async function waitFor(client, expression, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, `Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

async function saveScreenshot(client, name) {
  const capture = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(path.join(outputDir, name), Buffer.from(capture.data, "base64"));
}

async function main() {
  const targets = await fetchJson(`${cdpBase}/json/list`);
  const target = targets.find((item) => item.title === "My Mate Studio" && item.type === "page");
  if (!target?.webSocketDebuggerUrl) throw new Error("Running My Mate Studio page was not found.");
  await mkdir(outputDir, { recursive: true });

  const client = connect(target.webSocketDebuggerUrl);
  const rendererErrors = [];
  await client.ready;
  client.on("Runtime.exceptionThrown", (event) => {
    rendererErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || "Runtime exception");
  });
  client.on("Runtime.consoleAPICalled", (event) => {
    if (event.type === "error") {
      rendererErrors.push(event.args?.map((item) => item.value || item.description || "").join(" ") || "Console error");
    }
  });

  try {
    await client.send("Runtime.enable");
    await client.send("Page.enable");
    await client.send("Page.reload", { ignoreCache: true });
    await waitFor(client, `document.querySelector('[data-action="switch-agent-tab"][data-tab="compare"]')`);
    await waitFor(client, `Number(document.querySelector('#agent-tab-compare small')?.innerText || 0) > 0`, 12000);
    await evaluate(client, `document.querySelector('[data-action="switch-agent-tab"][data-tab="compare"]').click()`);
    await waitFor(client, `document.querySelector('.agent-run-grid-cell > summary')`);
    await evaluate(client, `document.querySelector('.agent-run-grid-cell > summary').click()`);
    await waitFor(client, `document.querySelector('.agent-run-grid-result p')`);

    const compare = JSON.parse(await evaluate(client, `JSON.stringify({
      selected: document.querySelector('#agent-tab-compare')?.getAttribute('aria-selected'),
      corner: document.querySelector('.agent-run-grid-corner')?.innerText,
      result: document.querySelector('.agent-run-grid-result p')?.innerText,
      technical: document.querySelector('.agent-run-grid-full-result > summary')?.innerText,
      detail_height: Math.round(document.querySelector('.agent-run-grid-cell-detail')?.getBoundingClientRect().height || 0)
    })`));
    if (compare.selected !== "true") throw new Error("Compare tab did not become active.");
    if (!compare.result || compare.result.trim().startsWith("{")) throw new Error("Grid result is not human-readable.");
    if (compare.detail_height > 365) throw new Error(`Expanded Grid detail exceeded its height limit: ${compare.detail_height}px`);
    await saveScreenshot(client, "compare-expanded.png");

    await evaluate(client, `document.querySelector('.agent-run-grid-run').click()`);
    await waitFor(client, `document.querySelector('#agent-tab-runs')?.getAttribute('aria-selected') === 'true'`);
    await waitFor(client, `Boolean(document.querySelector('.agent-dag-detail-header h3')?.innerText)`);
    const activity = JSON.parse(await evaluate(client, `JSON.stringify({
      selected: document.querySelector('#agent-tab-runs')?.getAttribute('aria-selected'),
      title: document.querySelector('.agent-dag-detail-header h3')?.innerText
    })`));
    if (activity.selected !== "true" || !activity.title) throw new Error("Run header did not open the Activity detail.");
    await saveScreenshot(client, "activity-detail.png");

    const relevantErrors = rendererErrors.filter((message) => !/Content Security Policy/iu.test(message));
    if (relevantErrors.length) throw new Error(`Renderer errors: ${relevantErrors.join(" | ")}`);
    console.log(JSON.stringify({ ok: true, compare, activity, screenshots: outputDir, renderer_errors: relevantErrors }, null, 2));
  } finally {
    client.close();
  }
}

await main();
