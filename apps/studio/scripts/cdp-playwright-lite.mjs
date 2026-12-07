// A dependency-free subset of the Playwright API backed by the Chrome DevTools
// Protocol. Studio browser E2E scripts otherwise drive Edge through raw CDP;
// this keeps the few Playwright-style scripts runnable without installing
// Playwright. Only the surface those scripts use is implemented, with
// Playwright-like auto-waiting (visible + actionable) on actions.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function poll(read, label, timeout = DEFAULT_TIMEOUT_MS) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`Timeout ${timeout}ms waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

function connect(url) {
  const socket = new CdpWebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = message.id ? pending.get(message.id) : null;
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
    else entry.resolve(message.result || {});
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timeout`));
        }, DEFAULT_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer, method });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

// In-page element resolution. Each locator is a list of steps evaluated in the
// page against `document`; results are always an array of Elements.
const PAGE_HELPERS = `
const __visible = (element) => {
  if (!element || !element.isConnected) return false;
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};
const __norm = (value) => String(value || "").replace(/\\s+/g, " ").trim();
const __accessibleName = (element) => {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) return __norm(labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" "));
  const aria = element.getAttribute("aria-label");
  if (aria) return __norm(aria);
  if (element.id) {
    const label = document.querySelector('label[for="' + CSS.escape(element.id) + '"]');
    if (label) return __norm(label.textContent);
  }
  const wrapping = element.closest("label");
  if (wrapping) return __norm(wrapping.textContent);
  return __norm(element.getAttribute("placeholder") || element.getAttribute("title") || element.textContent);
};
const __roleMatches = (element, role) => {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit === role;
  const tag = element.tagName.toLowerCase();
  if (role === "textbox") return tag === "textarea" || (tag === "input" && ["", "text", "search", "email", "url", "tel"].includes((element.getAttribute("type") || "").toLowerCase())) || element.isContentEditable;
  if (role === "heading") return /^h[1-6]$/.test(tag);
  if (role === "button") return tag === "button" || (tag === "input" && ["button", "submit"].includes(element.type));
  if (role === "link") return tag === "a" && element.hasAttribute("href");
  return false;
};
const __textMatches = (actual, expected, exact) => exact ? __norm(actual) === __norm(expected) : __norm(actual).toLowerCase().includes(__norm(expected).toLowerCase());
const __resolve = (steps) => {
  let current = [document];
  for (const step of steps) {
    if (step.kind === "css") current = current.flatMap((scope) => [...scope.querySelectorAll(step.selector)]);
    else if (step.kind === "role") current = current.flatMap((scope) => [...scope.querySelectorAll("*")]).filter((element) => __roleMatches(element, step.role) && (step.name === undefined || __textMatches(__accessibleName(element), step.name, step.exact)));
    else if (step.kind === "text") {
      current = current.flatMap((scope) => [...scope.querySelectorAll("*")]).filter((element) =>
        __textMatches(element.textContent, step.text, step.exact) &&
        ![...element.children].some((child) => __textMatches(child.textContent, step.text, step.exact)));
    } else if (step.kind === "visible") current = current.filter(__visible);
    else if (step.kind === "first") current = current.slice(0, 1);
  }
  return [...new Set(current)].filter((item) => item instanceof Element);
};
`;

class Locator {
  constructor(page, steps) {
    this.page = page;
    this.steps = steps;
  }

  locator(selector) { return new Locator(this.page, [...this.steps, { kind: "css", selector }]); }
  filter(options = {}) { return options.visible ? new Locator(this.page, [...this.steps, { kind: "visible" }]) : this; }
  first() { return new Locator(this.page, [...this.steps, { kind: "first" }]); }

  async #evaluate(body) {
    return await this.page.evaluate(`(() => { ${PAGE_HELPERS} const __elements = __resolve(${JSON.stringify(this.steps)}); ${body} })()`);
  }

  async count() { return await this.#evaluate("return __elements.length;"); }
  async isVisible() { return await this.#evaluate("return __elements.some(__visible);"); }
  async innerText() {
    const text = await this.#evaluate("const element = __elements[0]; return element ? element.innerText : null;");
    if (text === null) throw new Error(`No element matches ${JSON.stringify(this.steps)}`);
    return text;
  }

  async waitFor(options = {}) {
    const state = options.state || "visible";
    await poll(async () => state === "visible"
      ? await this.isVisible()
      : state === "attached" ? (await this.count()) > 0
      : state === "hidden" ? !(await this.isVisible())
      : (await this.count()) === 0,
    `${state} ${JSON.stringify(this.steps)}`, options.timeout ?? DEFAULT_TIMEOUT_MS);
  }

  async scrollIntoViewIfNeeded() {
    await this.waitFor({ state: "attached" });
    await this.#evaluate("const element = __elements.find(__visible) || __elements[0]; element?.scrollIntoView({ block: 'center', inline: 'center' }); return true;");
  }

  async #actionPoint() {
    return await poll(() => this.#evaluate(`
      const element = __elements.find(__visible);
      if (!element) return null;
      element.scrollIntoView({ block: "center", inline: "center" });
      if (element.matches(":disabled")) return null;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && (element === hit || element.contains(hit) || hit.contains(element)) ? { x, y } : null;
    `), `actionable ${JSON.stringify(this.steps)}`);
  }

  async click() {
    const point = await this.#actionPoint();
    await this.page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.page.cdp.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
  }

  async fill(value) {
    await this.click();
    await this.#evaluate(`
      const element = __elements.find(__visible);
      element.focus();
      if ("value" in element) { element.select?.(); } else { document.execCommand("selectAll"); }
      return true;
    `);
    await this.page.cdp.send("Input.insertText", { text: String(value) });
    await poll(() => this.#evaluate(`const element = __elements.find(__visible); return element && ("value" in element ? element.value : element.textContent) === ${JSON.stringify(String(value))};`),
      `filled ${JSON.stringify(this.steps)}`);
  }
}

class Page {
  constructor(cdp) { this.cdp = cdp; }

  async evaluate(expression) {
    const result = await this.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }

  async #waitForNewDocument(previousOrigin) {
    await poll(() => this.evaluate(`performance.timeOrigin !== ${previousOrigin} && document.readyState === "complete"`), "document load");
  }

  async goto(url) {
    const previousOrigin = await this.evaluate("performance.timeOrigin");
    await this.cdp.send("Page.navigate", { url });
    await this.#waitForNewDocument(previousOrigin);
  }

  async reload() {
    const previousOrigin = await this.evaluate("performance.timeOrigin");
    await this.cdp.send("Page.reload", { ignoreCache: true });
    await this.#waitForNewDocument(previousOrigin);
  }

  url() { return this.#currentUrl; }
  #currentUrl = "about:blank";
  async refreshUrl() { this.#currentUrl = await this.evaluate("location.href"); return this.#currentUrl; }

  locator(selector) { return new Locator(this, [{ kind: "css", selector }]); }
  getByRole(role, options = {}) { return new Locator(this, [{ kind: "role", role, name: options.name, exact: options.exact === true }]); }
  getByText(text, options = {}) { return new Locator(this, [{ kind: "text", text, exact: options.exact === true }]); }

  async screenshot(options = {}) {
    const shot = await this.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: options.fullPage === true, fromSurface: true });
    const bytes = Buffer.from(shot.data, "base64");
    if (options.path) await writeFile(options.path, bytes);
    return bytes;
  }
}

export const chromium = {
  async launch(options = {}) {
    const executablePath = options.executablePath || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
    const port = await freePort();
    const profile = await mkdtemp(path.join(os.tmpdir(), "my-mate-cdp-lite-"));
    const child = spawn(executablePath, [
      ...(options.headless === false ? [] : ["--headless=new"]),
      "--disable-gpu", "--no-first-run", "--lang=en-US", "--accept-lang=en-US",
      `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank",
    ], { stdio: "ignore", windowsHide: true });
    const pages = [];
    return {
      async newPage(pageOptions = {}) {
        const target = await poll(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((item) => item.type === "page"), "browser page target");
        const cdp = connect(target.webSocketDebuggerUrl);
        await cdp.ready;
        for (const method of ["Page.enable", "Runtime.enable"]) await cdp.send(method);
        await cdp.send("Page.bringToFront");
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        if (pageOptions.viewport) {
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: pageOptions.viewport.width, height: pageOptions.viewport.height, deviceScaleFactor: 1, mobile: false });
        }
        const page = new Page(cdp);
        // Keep page.url() synchronous like Playwright by tracking navigations.
        const tracker = setInterval(() => { void page.refreshUrl().catch(() => {}); }, 150);
        tracker.unref();
        page.dispose = () => { clearInterval(tracker); cdp.close(); };
        pages.push(page);
        return page;
      },
      async close() {
        for (const page of pages) page.dispose();
        if (child.exitCode === null && child.pid) {
          await new Promise((resolve) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => resolve()));
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      },
    };
  },
};
