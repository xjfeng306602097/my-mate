import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";


const studioUrl = process.env.STUDIO_VISUAL_URL || "http://127.0.0.1:5174";
const cdpPort = Number(process.env.CHROME_CDP_PORT || 9223);
const cdpBaseUrl = `http://127.0.0.1:${cdpPort}`;
const screenshotPath =
  process.env.STUDIO_VISUAL_SCREENSHOT ||
  path.resolve(process.cwd(), "tmp/studio-visual-check.png");

// Narrow viewports always checked for horizontal overflow after the main run.
const NARROW_VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
];
const OVERFLOW_TOLERANCE_PX = 2;

// Viewport for the main check: --width/--height/--mobile CLI flags or
// VISUAL_CHECK_WIDTH/VISUAL_CHECK_HEIGHT/VISUAL_CHECK_MOBILE env vars.
// Defaults stay 1440x1100 desktop so existing usage is unchanged.
function parseViewportArgs(argv) {
  const viewport = {
    width: Number(process.env.VISUAL_CHECK_WIDTH) || 1440,
    height: Number(process.env.VISUAL_CHECK_HEIGHT) || 1100,
    mobile: ["1", "true", "yes"].includes(String(process.env.VISUAL_CHECK_MOBILE || "").toLowerCase()),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index] || "");
    const readValue = (name) => {
      if (arg === name) {
        index += 1;
        return argv[index];
      }
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      return undefined;
    };
    const width = readValue("--width");
    if (width !== undefined) {
      const parsed = Number(width);
      if (Number.isFinite(parsed) && parsed > 0) viewport.width = Math.round(parsed);
      continue;
    }
    const height = readValue("--height");
    if (height !== undefined) {
      const parsed = Number(height);
      if (Number.isFinite(parsed) && parsed > 0) viewport.height = Math.round(parsed);
      continue;
    }
    if (arg === "--mobile") viewport.mobile = true;
  }
  return viewport;
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return await response.json();
}

async function openChromeTab(url) {
  try {
    return { ...(await fetchJson(`${cdpBaseUrl}/json/new?${encodeURIComponent(url)}`, {
      method: "PUT",
    })), reused: false };
  } catch {
    const targets = await fetchJson(`${cdpBaseUrl}/json/list`);
    const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    if (!page) throw new Error("No reusable CDP Page target is available.");
    return { ...page, reused: true };
  }
}

function createCdpClient(webSocketUrl) {
  const ws = new WebSocket(webSocketUrl);
  let nextId = 1;
  const pending = new Map();
  const handlers = new Map();

  ws.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(message.error.message || "CDP command failed"));
      } else {
        resolve(message.result || {});
      }
      return;
    }
    const eventHandlers = handlers.get(message.method);
    if (eventHandlers) {
      for (const handler of eventHandlers) {
        handler(message.params || {});
      }
    }
  });

  return {
    ready: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    close: () => ws.close(),
    on(method, handler) {
      const eventHandlers = handlers.get(method) || [];
      eventHandlers.push(handler);
      handlers.set(method, eventHandlers);
    },
    send(method, params = {}) {
      const id = nextId++;
      const payload = JSON.stringify({ id, method, params });
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(payload);
      });
    },
  };
}

function waitForEvent(client, method, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
    client.on(method, (params) => {
      clearTimeout(timer);
      resolve(params);
    });
  });
}

async function waitForExpression(client, expression, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = await client.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (result.result?.value) {
      return result.result.value;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for expression: ${expression}`);
}

async function ensureTaskWorkspaceReady(client, timeoutMs = 45000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const stateResult = await client.send("Runtime.evaluate", {
      expression: `(() => {
        const grid = document.querySelector('.task-workspace-grid');
        const firstTask = document.querySelector('[data-action="select-session"]');
        return {
          ready: !!grid && !!grid.querySelector(':scope > .desktop-center'),
          hasTaskList: !!firstTask,
        };
      })()`,
      returnByValue: true,
    });
    const snapshot = stateResult.result?.value || {};
    if (snapshot.ready) {
      return snapshot;
    }
    if (snapshot.hasTaskList) {
      await client.send("Runtime.evaluate", {
        expression: `(() => {
          const firstTask = document.querySelector('[data-action="select-session"]');
          if (!firstTask) return false;
          firstTask.click();
          return true;
        })()`,
        returnByValue: true,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Timed out waiting for the Task workspace to render.");
}

async function main() {
  const viewport = parseViewportArgs(process.argv.slice(2));
  await fetchJson(`${cdpBaseUrl}/json/version`);
  const tab = await openChromeTab(studioUrl);
  const client = createCdpClient(tab.webSocketDebuggerUrl);
  const frontendErrors = [];

  await client.ready;
  client.on("Runtime.exceptionThrown", (params) => {
    frontendErrors.push(params.exceptionDetails?.text || "Runtime exception");
  });
  client.on("Runtime.consoleAPICalled", (params) => {
    if (params.type === "error") {
      frontendErrors.push(
        params.args?.map((arg) => arg.value || arg.description || "").filter(Boolean).join(" ") ||
          "Console error",
      );
    }
  });

  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Log.enable");
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.mobile,
  });

  const loaded = waitForEvent(client, "Page.loadEventFired");
  await client.send("Page.navigate", { url: studioUrl });
  await loaded;
  await waitForExpression(client, "!!document.querySelector('.desktop-grid')");
  await waitForExpression(
    client,
    "!!document.querySelector('.task-workspace-grid') || !!document.querySelector('[data-action=\"select-session\"]')",
  );
  await ensureTaskWorkspaceReady(client);

  const domResult = await client.send("Runtime.evaluate", {
    expression: `(() => {
      const grid = document.querySelector('.task-workspace-grid');
      const center = grid?.querySelector(':scope > .desktop-center');
      const rail = grid?.querySelector(':scope > .task-workspace-rail');
      const conversation = center?.querySelector('.task-conversation-rail');
      const gridRect = grid?.getBoundingClientRect();
      const centerRect = center?.getBoundingClientRect();
      const taskProgress = center?.querySelector('details[data-task-progress-disclosure]');
      const root = document.documentElement;
      return {
        title: document.title,
        hasTaskGrid: !!grid,
        hasDefaultTaskRail: !!rail,
        hasConversation: !!conversation,
        hasInlineTaskProgress: !!taskProgress,
        inlineTaskProgressOpen: taskProgress?.open || false,
        centerUsesWorkspace: !!gridRect && !!centerRect &&
          Math.abs(centerRect.width - gridRect.width) <= 2,
        conversationOverflowY: conversation?.querySelector('.task-conversation-scroll')
          ? getComputedStyle(conversation.querySelector('.task-conversation-scroll')).overflowY
          : '',
        horizontalOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
        documentOverflow: Math.max(0, root.scrollHeight - root.clientHeight),
        bodyTextLength: document.body.innerText.trim().length,
      };
    })()`,
    returnByValue: true,
  });
  const dom = domResult.result?.value || {};

  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  await mkdir(path.dirname(screenshotPath), { recursive: true });
  await writeFile(screenshotPath, Buffer.from(screenshot.data, "base64"));

  // Narrow-viewport passes: the document must never scroll horizontally on
  // phone-sized screens. Each pass captures its own screenshot.
  const parsedScreenshot = path.parse(screenshotPath);
  const narrowResults = [];
  for (const narrow of NARROW_VIEWPORTS) {
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: narrow.width,
      height: narrow.height,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const narrowResult = await client.send("Runtime.evaluate", {
      expression: `(() => {
        const root = document.documentElement;
        return { horizontalOverflow: Math.max(0, root.scrollWidth - root.clientWidth) };
      })()`,
      returnByValue: true,
    });
    const narrowScreenshot = await client.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    const narrowScreenshotPath = path.join(
      parsedScreenshot.dir,
      `${parsedScreenshot.name}-${narrow.width}x${narrow.height}${parsedScreenshot.ext || ".png"}`,
    );
    await writeFile(narrowScreenshotPath, Buffer.from(narrowScreenshot.data, "base64"));
    narrowResults.push({
      width: narrow.width,
      height: narrow.height,
      horizontalOverflow: Number(narrowResult.result?.value?.horizontalOverflow || 0),
      screenshotPath: narrowScreenshotPath,
    });
  }
  client.close();

  if (frontendErrors.length) {
    throw new Error(`Frontend errors: ${frontendErrors.join(" | ")}`);
  }
  if (dom.bodyTextLength < 200) {
    throw new Error("Studio page appears blank or under-rendered.");
  }
  if (!dom.hasTaskGrid || !dom.hasConversation) {
    throw new Error(`Task workspace is missing a primary surface: ${JSON.stringify(dom)}`);
  }
  if (dom.hasDefaultTaskRail || !dom.centerUsesWorkspace) {
    throw new Error(`Task details should be hidden until requested: ${JSON.stringify(dom)}`);
  }
  if (dom.hasInlineTaskProgress && dom.inlineTaskProgressOpen) {
    throw new Error(`Inline task progress should be collapsed by default: ${JSON.stringify(dom)}`);
  }
  if (!["auto", "scroll"].includes(dom.conversationOverflowY)) {
    throw new Error(`Conversation does not scroll independently: ${JSON.stringify(dom)}`);
  }
  if (dom.horizontalOverflow > 2 || dom.documentOverflow > 2) {
    throw new Error(`Desktop Task workspace exceeds the viewport: ${JSON.stringify(dom)}`);
  }
  for (const narrow of narrowResults) {
    if (narrow.horizontalOverflow > OVERFLOW_TOLERANCE_PX) {
      throw new Error(
        `Horizontal overflow at ${narrow.width}x${narrow.height}: ${JSON.stringify(narrow)}`,
      );
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        studioUrl,
        viewport,
        screenshotPath,
        narrowViewports: narrowResults,
        ...dom,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
