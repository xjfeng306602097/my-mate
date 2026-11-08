const assert = require("node:assert/strict");
const test = require("node:test");
const { BrowserAutomation } = require("../src/browser-automation.cjs");

class FakeConnection {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
  }
  async connect() { this.connected = true; }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }
  emit(method, params = {}, sessionId = "") {
    for (const handler of [...(this.listeners.get(method) || [])]) handler(params, sessionId);
  }
  async send(method, params = {}, options = {}) {
    this.sent.push({ method, params, sessionId: options?.sessionId || "" });
    const handler = this.handlers[method];
    if (typeof handler === "function") return await handler(params, options);
    return {};
  }
  async close() { this.closed = true; }
  methods() { return this.sent.map((entry) => entry.method); }
  find(method) { return this.sent.filter((entry) => entry.method === method); }
}

function axNode(role, name, backendDOMNodeId, extra = {}) {
  return {
    role: { value: role },
    name: { value: name },
    backendDOMNodeId,
    ...extra,
  };
}

test("navigation observers track the main page and same-document history, excluding child frames", async () => {
  const connection = new FakeConnection({ "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main" } } }) });
  const urls = [];
  const automation = new BrowserAutomation({ connection, onNavigation: url => urls.push(url) });
  await automation.init();
  connection.emit("Page.navigatedWithinDocument", { frameId: "main", url: "https://example.com/history" });
  connection.emit("Page.frameNavigated", { frame: { id: "child", parentId: "main", url: "https://child.example" } });
  connection.emit("Page.frameNavigated", { frame: { id: "other", url: "https://other.example" } }, "child-session");
  connection.emit("Page.frameNavigated", { frame: { id: "main-new", url: "https://example.com/redirect" } });
  connection.emit("Page.navigatedWithinDocument", { frameId: "main-new", url: "https://example.com/final#anchor" });
  assert.deepEqual(urls, ["https://example.com/history", "https://example.com/redirect", "https://example.com/final#anchor"]);
  await automation.dispose();
});

function driverFixture() {
  const consoleEntries = [];
  const networkFailures = [];
  const dialogs = [];
  const targets = [];
  const connection = new FakeConnection({
    "Page.getFrameTree": () => ({
      frameTree: {
        frame: { id: "root", url: "https://example.com/app?token=1" },
        childFrames: [{ frame: { id: "frame-child", parentId: "root", url: "https://widgets.example/frame" } }],
      },
    }),
    "Accessibility.getFullAXTree": (params) => {
      if (params?.frameId === "frame-child") return { nodes: [axNode("button", "Inside frame", 202)] };
      return {
        nodes: [
          axNode("button", "Continue", 101),
          axNode("textbox", "Password", 102, { value: { value: "hunter2" }, properties: [{ name: "protected", value: { value: true } }] }),
        ],
      };
    },
    "Runtime.evaluate": (params) => {
      if (String(params.expression).includes("article,main")) {
        return { result: { value: { url: "https://example.com/app?token=1", title: "Example", text: "Page body", truncated: false } } };
      }
      return { result: { value: { url: "https://example.com/app", title: "Example", ready: "complete", text: "Page body", selector: true } } };
    },
    "DOM.resolveNode": () => ({ object: { objectId: "object-1" } }),
    "Runtime.callFunctionOn": () => ({ result: { value: { editable: true, value: "hello", value_length: 5, matched: true, selected: "two" } } }),
    "DOM.getBoxModel": () => ({ model: { border: [10, 20, 110, 20, 110, 70, 10, 70] } }),
    "Page.getLayoutMetrics": () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } }),
  });
  const automation = new BrowserAutomation({
    connection,
    mode: "isolated",
    onConsole: (entry) => consoleEntries.push(entry),
    onNetworkFailure: (entry) => networkFailures.push(entry),
    onDialog: (dialog) => dialogs.push(dialog),
    onTarget: (targetInfo) => targets.push(targetInfo),
  });
  return { connection, automation, consoleEntries, networkFailures, dialogs, targets };
}

test("BrowserAutomation enables the CDP domains the host depends on", async () => {
  const { automation, connection } = driverFixture();
  await automation.init();
  const methods = connection.methods();
  for (const method of ["Page.enable", "Runtime.enable", "DOM.enable", "Accessibility.enable", "Network.enable", "Log.enable", "Target.setAutoAttach"]) {
    assert.ok(methods.includes(method), `${method} must be enabled`);
  }
  assert.ok(methods.indexOf("Network.enable") < methods.indexOf("Target.setAutoAttach"));
  assert.deepEqual(connection.find("Target.setAutoAttach")[0].params, { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await automation.dispose();
  assert.equal(connection.closed, true);
});

test("BrowserAutomation snapshots every frame and keeps accessible references stable", async () => {
  const { automation, connection } = driverFixture();
  await automation.init();
  const snapshot = await automation.snapshot({ maxChars: 4_000, maxElements: 50 });
  assert.equal(snapshot.url, "https://example.com/app");
  assert.equal(snapshot.title, "Example");
  assert.equal(snapshot.text, "Page body");
  assert.equal(snapshot.frame_count, 2);
  assert.deepEqual(snapshot.interactive.map((entry) => entry.ref), ["@e1", "@e2", "@e3"]);
  assert.equal(snapshot.interactive[1].protected, true);
  assert.equal(snapshot.interactive[1].value, undefined);
  assert.deepEqual(snapshot.interactive[2].frame, { index: 1, url: "https://widgets.example/frame" });
  assert.equal(automation.requireRef("@e3").backendNodeId, 202);
  assert.throws(() => automation.requireRef("@e9"), (error) => error?.code === "browser_ref_stale");
  const axCalls = connection.find("Accessibility.getFullAXTree");
  assert.equal(axCalls.length, 2);
  assert.equal(axCalls[0].params.frameId, "root");
  await automation.dispose();
});

test("BrowserAutomation dismisses unexpected modals, accepts beforeunload, and records the dialog", async () => {
  const { automation, connection, dialogs } = driverFixture();
  await automation.init();
  connection.emit("Page.javascriptDialogOpening", {
    type: "alert",
    message: "authorization: bearer abc",
    url: "https://example.com/app?token=secret",
  });
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].message, "authorization: [redacted]");
  assert.equal(dialogs[0].url, "https://example.com/app");
  assert.deepEqual(connection.find("Page.handleJavaScriptDialog").at(-1).params, { accept: false });
  assert.equal(automation.lastDialog.type, "alert");

  connection.emit("Page.javascriptDialogOpening", { type: "beforeunload", message: "Leave?", url: "https://example.com/" });
  assert.deepEqual(connection.find("Page.handleJavaScriptDialog").at(-1).params, { accept: true });

  const snapshot = await automation.snapshot({ maxChars: 4_000, maxElements: 50 });
  assert.equal(snapshot.pending_dialog?.type, "beforeunload");
  await automation.dispose();
});

test("BrowserAutomation redacts console output and records failed requests", async () => {
  const { automation, connection, consoleEntries, networkFailures } = driverFixture();
  await automation.init();
  connection.emit("Runtime.consoleAPICalled", {
    type: "error",
    args: [{ value: "password: hunter2" }],
    stackTrace: { callFrames: [{ url: "https://example.com/app.js", lineNumber: 12 }] },
  });
  assert.equal(consoleEntries.length, 1);
  assert.equal(consoleEntries[0].level, "error");
  assert.equal(consoleEntries[0].message, "password: [redacted]");
  assert.equal(consoleEntries[0].source, "https://example.com/app.js");
  assert.equal(consoleEntries[0].line, 12);

  connection.emit("Log.entryAdded", { entry: { level: "warning", text: "cookie=session-secret", url: "https://example.com/", lineNumber: 2 } });
  assert.equal(consoleEntries.at(-1).level, "warning");
  assert.equal(consoleEntries.at(-1).message, "cookie=[redacted]");

  connection.emit("Network.requestWillBeSent", { requestId: "r1", request: { url: "https://example.com/api?token=1" }, type: "XHR" });
  connection.emit("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_FAILED" });
  connection.emit("Network.requestWillBeSent", { requestId: "r2", request: { url: "https://example.com/cancel" }, type: "XHR" });
  connection.emit("Network.loadingFailed", { requestId: "r2", errorText: "net::ERR_ABORTED", canceled: true });
  connection.emit("Network.responseReceived", { requestId: "r3", type: "Document", response: { status: 503, statusText: "Service Unavailable", url: "https://example.com/down" } });
  assert.equal(networkFailures.length, 2);
  assert.equal(networkFailures[0].code, "net::ERR_FAILED");
  assert.equal(networkFailures[0].url, "https://example.com/api");
  assert.equal(networkFailures[1].code, "http_503");
  await automation.dispose();
});

test("BrowserAutomation drives pointer and keyboard input through CDP", async () => {
  const { automation, connection } = driverFixture();
  await automation.init();
  await automation.snapshot({ maxChars: 4_000, maxElements: 50 });

  const clicked = await automation.click("@e1");
  assert.equal(clicked.method, "input");
  assert.equal(clicked.x, 60);
  assert.equal(clicked.y, 45);
  const mouseTypes = connection.find("Input.dispatchMouseEvent").map((entry) => entry.params.type);
  assert.deepEqual(mouseTypes, ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(connection.find("Input.dispatchMouseEvent").at(-1).params.clickCount, 1);

  const hovered = await automation.hover("@e1");
  assert.deepEqual(hovered, { ref: "@e1", x: 60, y: 45 });

  const typed = await automation.type("@e2", "hello");
  assert.equal(typed.value_length, 5);
  assert.equal(typed.submitted, false);
  assert.deepEqual(connection.find("Input.insertText")[0].params, { text: "hello" });
  assert.equal(connection.find("DOM.focus")[0].params.backendNodeId, 102);

  await automation.press("Control+A");
  const keyEvents = connection.find("Input.dispatchKeyEvent");
  assert.equal(keyEvents.length, 2);
  assert.equal(keyEvents[0].params.type, "rawKeyDown");
  assert.equal(keyEvents[0].params.key, "A");
  assert.equal(keyEvents[0].params.modifiers, 2);
  assert.equal(keyEvents[0].params.windowsVirtualKeyCode, 65);
  await automation.dispose();
});

test("BrowserAutomation drags with a held pointer and never crosses frames", async () => {
  const { automation, connection } = driverFixture();
  await automation.init();
  await automation.snapshot({ maxChars: 4_000, maxElements: 50 });
  connection.handlers["DOM.getBoxModel"] = (params) => ({
    model: {
      border: params.backendNodeId === 101 ? [10, 20, 60, 20, 60, 60, 10, 60] : [110, 20, 160, 20, 160, 60, 110, 60],
    },
  });
  const dragged = await automation.drag("@e1", "@e2");
  assert.equal(dragged.method, "input");
  assert.deepEqual(dragged.from_point, { x: 35, y: 40 });
  assert.deepEqual(dragged.to_point, { x: 135, y: 40 });
  const events = connection.find("Input.dispatchMouseEvent").map((entry) => entry.params);
  assert.deepEqual(
    events.map((event) => event.type),
    ["mouseMoved", "mousePressed", ...Array(8).fill("mouseMoved"), "mouseReleased"],
  );
  // Every move after the press keeps the button down, which is what starts an
  // HTML5 drag in Chromium.
  assert.deepEqual(events.slice(2, -1).map((event) => event.buttons), Array(8).fill(1));
  assert.deepEqual(events.slice(2, -1).map((event) => event.button), Array(8).fill("left"));
  assert.equal(events.at(-1).x, 135);
  assert.equal(events.at(-1).buttons, 0);
  assert.equal(connection.find("DOM.scrollIntoViewIfNeeded").length >= 2, true);
  automation.refs.set("@e9", { ref: "@e9", backendNodeId: 101, sessionId: "S2" });
  await assert.rejects(
    () => automation.drag("@e1", "@e9"),
    (error) => error?.code === "browser_drag_cross_frame",
    "a reference in another frame is not a legal drop target",
  );
  await automation.dispose();
});

test("BrowserAutomation adopts page targets and enables their accessibility sessions", async () => {
  const { automation, connection, targets } = driverFixture();
  await automation.init();
  connection.emit("Target.attachedToTarget", { sessionId: "S2", targetInfo: { type: "page", targetId: "t2", url: "https://example.com/popup" } });
  assert.deepEqual(targets.map((target) => target.targetId), ["t2"]);
  assert.equal(connection.find("Runtime.enable").some((entry) => entry.sessionId === "S2"), true);
  assert.equal(connection.find("Accessibility.enable").some((entry) => entry.sessionId === "S2"), true);
  connection.emit("Target.detachedFromTarget", { sessionId: "S2" });
  assert.equal(automation.childSessions.has("S2"), false);
  await automation.dispose();
});

test("BrowserAutomation treats a closed debugger as a closed session", async () => {
  let closed = 0;
  const connection = new FakeConnection();
  const automation = new BrowserAutomation({ connection, mode: "isolated", onClosed: () => { closed += 1; } });
  await automation.init();
  connection.emit("__closed");
  assert.equal(closed, 1);
  await automation.dispose();
});
