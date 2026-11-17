const WebSocket = require("ws");
const { boundedText, sanitizedUrl } = require("./browser-text.cjs");

const MAX_DEBUG_ENTRIES = 100;
const DEFAULT_MAX_CHARS = 20_000;
const MIN_MAX_CHARS = 1_000;
const MAX_MAX_CHARS = 50_000;
const DEFAULT_MAX_ELEMENTS = 200;
const MIN_MAX_ELEMENTS = 25;
const MAX_MAX_ELEMENTS = 1_000;
const COMMAND_TIMEOUT_MS = 30_000;
const NAVIGATION_TIMEOUT_MS = 45_000;
const MAX_SCROLL_DELTA = 5_000;

// Accessibility roles that can be operated by the model. The AX tree already
// pierces shadow roots and same-process iframes, which is why the driver reads
// it instead of walking querySelectorAll by hand.
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
  "disclosuretriangle",
  "listboxoption",
  "menulist",
  "menulistoption",
  "togglebutton",
]);

const TEXT_INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

const SENSITIVE_NAME_PATTERN = /(?:pass(?:word|code|phrase)?|pwd|secret|token|one[-_ ]?time|otp|verification code|验证码|密码|口令|密钥)/iu;

const PROTECTED_ACTION_PATTERN = /(?:\bpay\b|\bpurchase\b|\bbuy\b|checkout|place (?:an |the )?order|submit (?:the |my )?order|transfer|delete|remove|deactivate|close (?:my )?account|confirm (?:payment|order|transfer)|支付|付款|购买|下单|提交订单|确认订单|转账|删除|注销|解绑)/iu;

const KEY_DEFINITIONS = Object.freeze({
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
});

const MODIFIER_BITS = Object.freeze({ Alt: 1, Control: 2, Meta: 4, Shift: 8 });

const ELECTRON_KEY_ALIASES = Object.freeze({
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  " ": "Space",
});

function automationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function withTimeout(promise, timeoutMs, code, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(automationError(code, message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.round(number)));
}

function axProperty(node, name) {
  const property = Array.isArray(node?.properties) ? node.properties.find((item) => item?.name === name) : null;
  return property?.value?.value;
}

function axString(node, key) {
  const value = node?.[key]?.value;
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : String(value);
}

function axRole(node) {
  return axString(node, "role").trim().toLowerCase();
}

function axName(node) {
  return axString(node, "name").replace(/\s+/gu, " ").trim();
}

function axValue(node) {
  const value = axString(node, "value");
  return value.replace(/\s+/gu, " ").trim();
}

function flattenFrameTree(root) {
  const frames = [];
  const visit = (node, depth = 0) => {
    if (!node?.frame) return;
    frames.push({
      frameId: node.frame.id,
      parentId: node.frame.parentId || "",
      url: sanitizedUrl(node.frame.url || node.frame.urlFragment || ""),
      name: String(node.frame.name || ""),
      depth,
    });
    for (const child of node.childFrames || []) visit(child, depth + 1);
  };
  visit(root);
  return frames;
}

function normalizeSensitiveFlag(node, role, name, value) {
  if (axProperty(node, "protected") === true) return true;
  if (SENSITIVE_NAME_PATTERN.test(name)) return true;
  const inputType = String(axProperty(node, "inputType") || "").toLowerCase();
  if (inputType === "password") return true;
  const autocomplete = String(axProperty(node, "autocomplete") || "").toLowerCase();
  if (/(?:current|new)-password|one-time-code/u.test(autocomplete)) return true;
  return false;
}

function stateValue(value) {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  if (value === "mixed") return "mixed";
  return String(value);
}

/**
 * Convert Chrome accessibility nodes into the bounded interactive list the
 * model receives. Refs are assigned in document order so `@e1` stays stable
 * for one snapshot.
 */
function collectInteractive(axResults, options = {}) {
  const maxElements = clampNumber(options.maxElements, MIN_MAX_ELEMENTS, MAX_MAX_ELEMENTS, DEFAULT_MAX_ELEMENTS);
  const results = [];
  const refs = [];
  let truncated = false;
  for (const result of axResults) {
    const frame = result.frame || null;
    for (const node of result.nodes || []) {
      if (!node || node.ignored === true) continue;
      const role = axRole(node);
      if (!INTERACTIVE_ROLES.has(role)) continue;
      const backendNodeId = Number(node.backendDOMNodeId);
      if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) continue;
      if (results.length >= maxElements) {
        truncated = true;
        break;
      }
      const name = axName(node);
      const value = axValue(node);
      const sensitive = normalizeSensitiveFlag(node, role, name, value);
      const entry = {
        ref: `@e${results.length + 1}`,
        role,
        name: name || value || role,
        label: name || value || role,
      };
      if (TEXT_INPUT_ROLES.has(role) && value) {
        if (sensitive) {
          entry.value_length = value.length;
          entry.sensitive = true;
        } else {
          entry.value = value.slice(0, 240);
        }
      }
      const href = axProperty(node, "url");
      if (typeof href === "string" && href) entry.href = sanitizedUrl(href).slice(0, 2_048);
      const placeholder = axProperty(node, "placeholder");
      if (typeof placeholder === "string" && placeholder) entry.placeholder = boundedText(placeholder, 160);
      for (const property of ["checked", "expanded", "selected", "pressed", "disabled", "required", "readonly"]) {
        const value = stateValue(axProperty(node, property));
        if (value !== undefined) entry[property] = value;
      }
      if (node.description?.value) entry.description = boundedText(node.description.value, 240);
      if (sensitive) entry.protected = true;
      if (frame && !frame.main) {
        entry.frame = {
          index: frame.index,
          url: frame.url,
        };
      }
      results.push(entry);
      refs.push({
        ref: entry.ref,
        backendNodeId,
        sessionId: result.sessionId || null,
        frameId: frame?.frameId || "",
        role,
        name: entry.name,
        protected: sensitive,
      });
    }
    if (truncated) break;
  }
  return { interactive: results, refs, elements_truncated: truncated };
}

function clickRisk(entry) {
  const text = `${entry?.name || ""} ${entry?.label || ""}`.trim();
  return PROTECTED_ACTION_PATTERN.test(text);
}

function textExtractionScript(maxChars) {
  return `(() => {
    const limit = ${Math.max(1_000, Math.min(50_000, Number(maxChars) || 20_000))};
    const nodes = Array.from(document.querySelectorAll("article,main,[role=main]"));
    const pick = (node) => (node?.innerText || node?.textContent || "").replace(/\\n{3,}/g, "\\n\\n").trim();
    let root = document.body;
    let best = 0;
    for (const candidate of nodes) {
      const text = pick(candidate);
      if (text.length > best) { best = text.length; root = candidate; }
    }
    const text = pick(root);
    return {
      url: location.href,
      title: document.title || "",
      text: text.slice(0, limit),
      truncated: text.length > limit,
    };
  })()`;
}

function elementSelectionScript() {
  return `function () {
    const element = this;
    if (typeof element.focus === "function") element.focus();
    if (typeof element.select === "function") { try { element.select(); return true; } catch {} }
    if (element.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    }
    if (typeof element.setSelectionRange === "function") {
      const length = String(element.value ?? "").length;
      element.setSelectionRange(0, length);
      return true;
    }
    return false;
  }`;
}

function elementReadScript() {
  return `function () {
    const element = this;
    const tag = String(element.tagName || "").toLowerCase();
    const value = element.isContentEditable ? String(element.innerText || "") : String(element.value ?? "");
    return { tag, value, value_length: value.length, editable: Boolean(element.isContentEditable || "value" in element) };
  }`;
}

function elementSelectScript(value) {
  return `function () {
    const element = this;
    const target = ${JSON.stringify(String(value))};
    element.value = target;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: String(element.value ?? ""), matched: String(element.value ?? "") === target };
  }`;
}

function keySequence(input) {
  const raw = String(input || "").trim();
  if (!raw) throw automationError("browser_key_invalid", "A key name is required.");
  const parts = raw.split("+").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw automationError("browser_key_invalid", "A key name is required.");
  const keyName = parts.pop();
  let modifiers = 0;
  for (const modifier of parts) {
    const normalized = modifier.toLowerCase();
    if (normalized === "ctrl" || normalized === "control") modifiers |= MODIFIER_BITS.Control;
    else if (normalized === "shift") modifiers |= MODIFIER_BITS.Shift;
    else if (normalized === "alt") modifiers |= MODIFIER_BITS.Alt;
    else if (normalized === "meta" || normalized === "cmd" || normalized === "command") modifiers |= MODIFIER_BITS.Meta;
    else throw automationError("browser_key_invalid", `Unsupported key modifier ${modifier}.`);
  }
  const definition = KEY_DEFINITIONS[keyName] || KEY_DEFINITIONS[keyName[0]?.toUpperCase() + keyName.slice(1)];
  if (definition) return { ...definition, modifiers, text: definition.text && !(modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta | MODIFIER_BITS.Alt)) ? definition.text : undefined };
  if (keyName.length !== 1) throw automationError("browser_key_invalid", `Unsupported key ${keyName}.`);
  const upper = keyName.toUpperCase();
  const code = /[a-z]/iu.test(keyName) ? `Key${upper}` : /[0-9]/u.test(keyName) ? `Digit${keyName}` : "";
  const shift = modifiers & MODIFIER_BITS.Shift;
  return {
    key: shift && /[a-z]/iu.test(keyName) ? upper : keyName,
    code,
    keyCode: upper.charCodeAt(0),
    text: modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta | MODIFIER_BITS.Alt) ? undefined : shift ? upper : keyName,
    modifiers,
  };
}

class CdpConnection {
  constructor(options = {}) {
    this.handlers = new Map();
    this.closed = false;
    this.sendImpl = options.send || (async () => {
      throw automationError("browser_cdp_unavailable", "Browser automation connection is unavailable.");
    });
    this.timeoutMs = options.timeoutMs || COMMAND_TIMEOUT_MS;
  }

  on(method, handler) {
    const list = this.handlers.get(method) || [];
    list.push(handler);
    this.handlers.set(method, list);
    return () => {
      const current = this.handlers.get(method) || [];
      this.handlers.set(method, current.filter((item) => item !== handler));
    };
  }

  emit(method, params, sessionId) {
    for (const handler of this.handlers.get(method) || []) {
      try {
        handler(params, sessionId);
      } catch {
        // Event consumers must never break the automation connection.
      }
    }
  }

  async send(method, params = {}, options = {}) {
    if (this.closed) throw automationError("browser_session_closed", "Browser session closed.");
    return await withTimeout(
      this.sendImpl(method, params, options),
      options.timeoutMs || this.timeoutMs,
      "browser_command_timeout",
      `Browser command ${method} timed out.`,
    );
  }

  async close() {
    this.closed = true;
    this.handlers.clear();
  }
}

class WebSocketCdpConnection extends CdpConnection {
  constructor(options = {}) {
    super();
    this.url = options.url;
    this.WebSocketImpl = options.WebSocketImpl || WebSocket;
    this.socket = null;
    this.sequence = 0;
    this.pending = new Map();
    this.connectTimeoutMs = options.connectTimeoutMs || 10_000;
  }

  async connect() {
    if (this.socket) return this;
    const socket = new this.WebSocketImpl(this.url);
    this.socket = socket;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(automationError("browser_cdp_timeout", "Browser automation connection timed out.")), this.connectTimeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(automationError("browser_cdp_error", message.error.message || "Browser command failed."));
        else pending.resolve(message.result || {});
        return;
      }
      if (message.method) this.emit(message.method, message.params || {}, message.sessionId || "");
    });
    socket.on("close", () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(automationError("browser_session_closed", "Browser session closed."));
      }
      this.pending.clear();
      this.emit("__closed", {});
    });
    this.sendImpl = (method, params, options) => this.#dispatch(method, params, options.sessionId);
    return this;
  }

  #dispatch(method, params, sessionId) {
    if (!this.socket || this.socket.readyState !== this.WebSocketImpl.OPEN) {
      return Promise.reject(automationError("browser_session_closed", "Browser session is not connected."));
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(automationError("browser_command_timeout", `Browser command ${method} timed out.`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async close() {
    try {
      this.socket?.close();
    } catch {}
    this.socket = null;
    await super.close();
  }
}

class ElectronCdpConnection extends CdpConnection {
  constructor(options = {}) {
    super();
    this.webContents = options.webContents;
    this.debugger = options.debugger || options.webContents?.debugger || null;
    this.attached = false;
  }

  async connect() {
    if (!this.debugger || typeof this.debugger.attach !== "function") {
      throw automationError("browser_cdp_unavailable", "Electron debugger is unavailable.");
    }
    try {
      this.debugger.attach("1.3");
    } catch (error) {
      if (!/already attached/iu.test(String(error?.message || ""))) throw error;
    }
    this.attached = true;
    this.onMessage = (event, method, params, sessionId) => this.emit(method, params || {}, sessionId || "");
    this.onDetach = (event, reason) => {
      this.attached = false;
      this.closed = true;
      this.emit("__detached", { reason: String(reason || "") });
    };
    this.debugger.on("message", this.onMessage);
    this.debugger.on("detach", this.onDetach);
    this.sendImpl = async (method, params, options) => {
      if (!this.attached) throw automationError("browser_session_closed", "Browser session closed.");
      if (options.sessionId) return await this.debugger.sendCommand(method, params, options.sessionId);
      return await this.debugger.sendCommand(method, params);
    };
    return this;
  }

  async close() {
    if (this.debugger && this.attached) {
      try {
        this.debugger.removeListener?.("message", this.onMessage);
        this.debugger.removeListener?.("detach", this.onDetach);
      } catch {}
      try {
        this.debugger.detach();
      } catch {}
    }
    this.attached = false;
    await super.close();
  }
}

class BrowserAutomation {
  constructor(options = {}) {
    this.connection = options.connection;
    this.mode = options.mode || "isolated";
    this.onConsole = options.onConsole || (() => undefined);
    this.onNetworkFailure = options.onNetworkFailure || (() => undefined);
    this.onDialog = options.onDialog || (() => undefined);
    this.onTarget = options.onTarget || (() => undefined);
    this.onNavigation = options.onNavigation || (() => undefined);
    this.onClosed = options.onClosed || (() => undefined);
    this.sessionId = options.sessionId || "";
    this.defaultMaxChars = clampNumber(options.maxChars, MIN_MAX_CHARS, MAX_MAX_CHARS, DEFAULT_MAX_CHARS);
    this.defaultMaxElements = clampNumber(options.maxElements, MIN_MAX_ELEMENTS, MAX_MAX_ELEMENTS, DEFAULT_MAX_ELEMENTS);
    this.refs = new Map();
    this.frames = [];
    this.initialized = false;
    this.lastDialog = null;
    this.inflight = new Map();
    this.networkFailures = [];
    this.documentReady = false;
    this.childSessions = new Map();
    this.disposers = [];
  }

  async init() {
    if (this.initialized) return this;
    await this.connection.connect();
    for (const method of ["Page.enable", "Runtime.enable", "DOM.enable", "Accessibility.enable"]) {
      await this.send(method, {}).catch((error) => {
        throw error;
      });
    }
    await this.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).catch(() => null);
    await this.send("Log.enable").catch(() => null);
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => null);
    this.#listen();
    const tree = await this.send("Page.getFrameTree").catch(() => null);
    this.mainFrameId = tree?.frameTree?.frame?.id || this.mainFrameId;
    this.initialized = true;
    return this;
  }

  #listen() {
    this.disposers.push(this.connection.on("Runtime.consoleAPICalled", (params) => {
      const message = (params.args || []).map((argument) => {
        if (typeof argument.value === "string") return argument.value;
        if (argument.value !== undefined) return String(argument.value);
        return String(argument.description || argument.type || "");
      }).join(" ").trim();
      if (!message) return;
      this.onConsole({
        level: consoleLevel(params.type),
        message: boundedText(message),
        source: boundedText(params.stackTrace?.callFrames?.[0]?.url || "", 240),
        line: Math.max(0, Number(params.stackTrace?.callFrames?.[0]?.lineNumber || 0)),
        at: new Date().toISOString(),
      });
    }));
    this.disposers.push(this.connection.on("Log.entryAdded", (params) => {
      const entry = params.entry || {};
      if (!entry.text) return;
      this.onConsole({
        level: consoleLevel(String(entry.level || "info")),
        message: boundedText(entry.text),
        source: boundedText(entry.url || "", 240),
        line: Math.max(0, Number(entry.lineNumber || 0)),
        at: new Date().toISOString(),
      });
    }));
    this.disposers.push(this.connection.on("Network.requestWillBeSent", (params) => {
      if (!params.requestId) return;
      this.inflight.set(params.requestId, {
        url: params.request?.url || "",
        type: params.type || "other",
        at: Date.now(),
      });
    }));
    this.disposers.push(this.connection.on("Network.responseReceived", (params) => {
      this.inflight.delete(params.requestId);
      const status = Number(params.response?.status || 0);
      if (status >= 400) {
        this.onNetworkFailure({
          code: `http_${status}`,
          status,
          description: boundedText(params.response?.statusText || `HTTP ${status}`, 240),
          url: sanitizedUrl(params.response?.url || ""),
          resource_type: boundedText(params.type || "other", 40),
          at: new Date().toISOString(),
        });
      }
    }));
    this.disposers.push(this.connection.on("Network.loadingFinished", (params) => {
      this.inflight.delete(params.requestId);
    }));
    this.disposers.push(this.connection.on("Network.loadingFailed", (params) => {
      const request = this.inflight.get(params.requestId);
      this.inflight.delete(params.requestId);
      if (params.canceled === true) return;
      this.onNetworkFailure({
        code: boundedText(params.errorText || "request_failed", 80),
        status: null,
        description: boundedText(params.errorText || "Request failed.", 240),
        url: sanitizedUrl(request?.url || ""),
        resource_type: boundedText(params.type || request?.type || "other", 40),
        at: new Date().toISOString(),
      });
    }));
    this.disposers.push(this.connection.on("Page.javascriptDialogOpening", (params) => {
      const dialog = {
        type: String(params.type || "alert"),
        message: boundedText(params.message || "", 500),
        url: sanitizedUrl(params.url || ""),
        at: new Date().toISOString(),
      };
      this.lastDialog = dialog;
      this.onDialog(dialog);
      // A hidden automation window must never hang on a modal. Accepting
      // beforeunload lets navigation proceed; other dialogs are dismissed so
      // the model can decide explicitly instead of the page blocking forever.
      const accept = dialog.type === "beforeunload";
      this.send("Page.handleJavaScriptDialog", { accept }).catch(() => null);
    }));
    this.disposers.push(this.connection.on("Page.loadEventFired", () => {
      this.documentReady = true;
    }));
    this.disposers.push(this.connection.on("Page.frameNavigated", (params, sessionId) => {
      if ((sessionId || "") !== this.sessionId || params.frame?.parentId) return;
      this.mainFrameId = params.frame?.id;
      if (params.frame?.url) this.onNavigation(params.frame.url);
    }));
    this.disposers.push(this.connection.on("Page.navigatedWithinDocument", (params, sessionId) => {
      if ((sessionId || "") === this.sessionId && params.frameId === this.mainFrameId && params.url) this.onNavigation(params.url);
    }));
    this.disposers.push(this.connection.on("Target.attachedToTarget", (params) => {
      const sessionId = params.sessionId;
      const targetInfo = params.targetInfo || {};
      if (!sessionId) return;
      this.childSessions.set(sessionId, targetInfo);
      this.send("Runtime.enable", {}, { sessionId }).catch(() => null);
      this.send("Accessibility.enable", {}, { sessionId }).catch(() => null);
      // A page target attached from this tab is a popup the task owns.
      if (targetInfo.type === "page") this.onTarget(targetInfo, params);
    }));
    this.disposers.push(this.connection.on("Target.detachedFromTarget", (params) => {
      if (params.sessionId) this.childSessions.delete(params.sessionId);
    }));
    this.disposers.push(this.connection.on("__closed", () => this.onClosed()));
    this.disposers.push(this.connection.on("__detached", () => this.onClosed()));
  }

  setActiveSession(sessionId) {
    this.sessionId = sessionId || "";
    this.refs.clear();
  }

  send(method, params = {}, options = {}) {
    return this.connection.send(method, params, {
      ...options,
      sessionId: options.sessionId === undefined ? this.sessionId : options.sessionId,
    });
  }

  async evaluate(expression, options = {}) {
    const response = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, options);
    if (response.exceptionDetails) throw automationError("browser_script_failed", "Browser page operation failed.");
    return response.result?.value;
  }

  async titleAndUrl() {
    return (await this.evaluate(`({ url: location.href, title: document.title || "" })`).catch(() => null)) || { url: "", title: "" };
  }

  async snapshot(options = {}) {
    const maxChars = clampNumber(options.maxChars, MIN_MAX_CHARS, MAX_MAX_CHARS, this.defaultMaxChars);
    const maxElements = clampNumber(options.maxElements, MIN_MAX_ELEMENTS, MAX_MAX_ELEMENTS, this.defaultMaxElements);
    const frames = await this.#collectFrames();
    const axResults = [];
    for (const frame of frames) {
      try {
        const result = await this.send(
          "Accessibility.getFullAXTree",
          frame.frameId ? { frameId: frame.frameId } : {},
          { sessionId: frame.sessionId || this.sessionId },
        );
        axResults.push({ nodes: result.nodes || [], frame, sessionId: frame.sessionId || this.sessionId });
      } catch {
        // A frame that cannot expose an AX tree must not fail the whole page.
      }
    }
    const collected = collectInteractive(axResults, { maxElements });
    this.refs = new Map(collected.refs.map((entry) => [entry.ref, entry]));
    const text = await this.evaluate(textExtractionScript(maxChars)).catch(() => null);
    const state = text || { url: "", title: "" };
    return {
      url: sanitizedUrl(state.url || ""),
      title: boundedText(state.title || "", 300),
      text: String(state.text || "").slice(0, maxChars),
      truncated: state.truncated === true,
      interactive: collected.interactive,
      elements_truncated: collected.elements_truncated,
      frame_count: Math.max(1, frames.length),
      ...(this.lastDialog ? { pending_dialog: this.lastDialog } : {}),
    };
  }

  async #collectFrames() {
    const frames = [];
    const mainSession = this.sessionId || "";
    try {
      const tree = await this.send("Page.getFrameTree", {}, { sessionId: mainSession });
      for (const [index, frame] of flattenFrameTree(tree.frameTree).entries()) {
        frames.push({
          ...frame,
          index,
          main: index === 0,
          sessionId: mainSession,
        });
      }
    } catch {
      frames.push({ frameId: "", index: 0, main: true, url: "", name: "", sessionId: mainSession });
    }
    for (const [sessionId, targetInfo] of this.childSessions) {
      if (targetInfo.type !== "iframe") continue;
      frames.push({
        frameId: "",
        index: frames.length,
        main: false,
        url: sanitizedUrl(targetInfo.url || ""),
        name: String(targetInfo.title || ""),
        sessionId,
      });
    }
    this.frames = frames;
    return frames;
  }

  requireRef(value) {
    const ref = String(value || "").trim();
    const entry = this.refs.get(ref);
    if (!entry) {
      throw automationError("browser_ref_stale", "Element reference is stale; take a new browser_snapshot.");
    }
    return entry;
  }

  async resolveObject(entry) {
    const { object } = await this.send("DOM.resolveNode", { backendNodeId: entry.backendNodeId }, { sessionId: entry.sessionId || this.sessionId });
    if (!object?.objectId) throw automationError("browser_ref_stale", "Element reference is stale; take a new browser_snapshot.");
    return object.objectId;
  }

  async callOn(entry, functionDeclaration, args = []) {
    const objectId = await this.resolveObject(entry);
    const response = await this.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    }, { sessionId: entry.sessionId || this.sessionId });
    if (response.exceptionDetails) throw automationError("browser_script_failed", "Browser page operation failed.");
    return response.result?.value;
  }

  async boxCenter(entry) {
    const sessionId = entry.sessionId || this.sessionId;
    await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId }, { sessionId }).catch(() => null);
    let model;
    try {
      const result = await this.send("DOM.getBoxModel", { backendNodeId: entry.backendNodeId }, { sessionId });
      model = result.model;
    } catch {
      return null;
    }
    const quad = model?.border || model?.content || model?.padding;
    if (!Array.isArray(quad) || quad.length !== 8) return null;
    const centerX = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const centerY = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    let pageX = 0;
    let pageY = 0;
    let width = 0;
    let height = 0;
    try {
      const metrics = await this.send("Page.getLayoutMetrics", {}, { sessionId });
      const viewport = metrics.cssVisualViewport || metrics.visualViewport || {};
      pageX = Number(viewport.pageX || 0);
      pageY = Number(viewport.pageY || 0);
      width = Number(viewport.clientWidth || 0);
      height = Number(viewport.clientHeight || 0);
    } catch {}
    const x = centerX - pageX;
    const y = centerY - pageY;
    if (width && height && (x < 0 || y < 0 || x > width || y > height)) return null;
    return { x, y };
  }

  async dispatchMouse(entry, button, clickCount) {
    const point = await this.boxCenter(entry);
    if (!point) return null;
    const sessionId = entry.sessionId || this.sessionId;
    const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 }, { sessionId });
    for (let index = 0; index < clickCount; index += 1) {
      await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button, buttons, clickCount: index + 1 }, { sessionId });
      await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button, buttons: 0, clickCount: index + 1 }, { sessionId });
    }
    return point;
  }

  async click(ref, options = {}) {
    const entry = this.requireRef(ref);
    const button = options.button === "right" || options.button === "middle" ? options.button : "left";
    const clickCount = clampNumber(options.clickCount, 1, 3, 1);
    const point = await this.dispatchMouse(entry, button, clickCount);
    if (!point) {
      // Elements without a layout box (options, offscreen widgets) still work
      // through the DOM activation fallback.
      await this.callOn(entry, `function () { this.click(); return true; }`);
      return { method: "dom", ref };
    }
    return { method: "input", ref, ...point };
  }

  async hover(ref) {
    const entry = this.requireRef(ref);
    const point = await this.boxCenter(entry);
    if (!point) throw automationError("browser_element_not_visible", "The referenced element has no visible box.");
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 }, { sessionId: entry.sessionId || this.sessionId });
    return { ref, ...point };
  }

  /**
   * Real pointer drag: press on the source, move with the button held, release
   * on the target. HTML5 drag-and-drop (sortable lists, Kanban columns, the
   * `draggable` attribute) starts from exactly this gesture in Chromium, so no
   * synthetic DragEvent or DataTransfer is fabricated.
   */
  async drag(fromRef, toRef) {
    const from = this.requireRef(fromRef);
    const to = this.requireRef(toRef);
    const sessionId = from.sessionId || this.sessionId;
    if (to.sessionId && to.sessionId !== sessionId) {
      throw automationError("browser_drag_cross_frame", "Dragging between separate frames is not supported.");
    }
    // Bring both ends into view before measuring, so the two points come from
    // the same scroll position.
    for (const entry of [from, to]) {
      await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendNodeId }, { sessionId }).catch(() => null);
    }
    const start = await this.boxCenter(from);
    if (!start) throw automationError("browser_element_not_visible", "The drag source has no visible box.");
    const end = await this.boxCenter(to);
    if (!end) throw automationError("browser_element_not_visible", "The drop target has no visible box.");
    const dispatch = (event) => this.send("Input.dispatchMouseEvent", event, { sessionId });
    await dispatch({ type: "mouseMoved", x: start.x, y: start.y, button: "none", buttons: 0 });
    await dispatch({ type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
    // A drag threshold has to be crossed before the browser starts a drag; move
    // in small increments so dragover handlers fire along the path.
    const steps = 8;
    for (let index = 1; index <= steps; index += 1) {
      const ratio = index / steps;
      await dispatch({
        type: "mouseMoved",
        x: Math.round(start.x + (end.x - start.x) * ratio),
        y: Math.round(start.y + (end.y - start.y) * ratio),
        button: "left",
        buttons: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    await dispatch({ type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1 });
    return { method: "input", from: fromRef, to: toRef, from_point: start, to_point: end };
  }

  async scroll(options = {}) {
    const deltaY = clampNumber(options.deltaY ?? options.dy, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
    const deltaX = clampNumber(options.deltaX ?? options.dx, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
    if (!deltaX && !deltaY) throw automationError("browser_scroll_invalid", "A scroll delta is required.");
    if (options.ref) {
      const entry = this.requireRef(options.ref);
      const point = await this.boxCenter(entry);
      if (point) {
        await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX, deltaY }, { sessionId: entry.sessionId || this.sessionId });
        return { ref: options.ref, deltaX, deltaY };
      }
    }
    const viewport = await this.evaluate(`({ x: Math.floor(innerWidth / 2), y: Math.floor(innerHeight / 2) })`).catch(() => ({ x: 400, y: 300 }));
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: viewport.x, y: viewport.y, deltaX, deltaY });
    return { deltaX, deltaY };
  }

  async type(ref, text) {
    const entry = this.requireRef(ref);
    const content = String(text ?? "");
    const sessionId = entry.sessionId || this.sessionId;
    const info = await this.callOn(entry, elementReadScript()).catch(() => null);
    if (info && info.editable !== true) throw automationError("browser_ref_not_editable", "Referenced element is not editable.");
    await this.send("DOM.focus", { backendNodeId: entry.backendNodeId }, { sessionId }).catch(() => null);
    await this.callOn(entry, elementSelectionScript()).catch(() => null);
    if (!content) {
      await this.#pressKey("Backspace", 0, sessionId);
    } else {
      try {
        await this.send("Input.insertText", { text: content }, { sessionId });
      } catch {
        // Fall back to the native setter for runtimes without Input.insertText.
        await this.callOn(entry, `function () {
          const value = ${JSON.stringify(content)};
          if (this.isContentEditable) this.textContent = value;
          else {
            const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
            if (setter) setter.call(this, value); else this.value = value;
          }
          this.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }`);
      }
    }
    const after = await this.callOn(entry, elementReadScript()).catch(() => null);
    return {
      ref,
      length: content.length,
      value_length: Number(after?.value_length ?? content.length),
      submitted: false,
    };
  }

  async #pressKey(key, modifiers, sessionId) {
    const definition = typeof key === "string" ? keySequence(key) : key;
    const params = {
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
      modifiers: modifiers || definition.modifiers || 0,
    };
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params, ...(definition.text ? { unmodifiedText: definition.text } : {}) }, { sessionId });
    if (definition.text) await this.send("Input.dispatchKeyEvent", { type: "char", ...params, text: definition.text, unmodifiedText: definition.text }, { sessionId });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...params }, { sessionId });
  }

  async press(key, options = {}) {
    let sessionId = this.sessionId;
    if (options.ref) {
      const entry = this.requireRef(options.ref);
      sessionId = entry.sessionId || this.sessionId;
      await this.send("DOM.focus", { backendNodeId: entry.backendNodeId }, { sessionId }).catch(() => null);
    }
    const definition = keySequence(key);
    await this.#pressKey(definition, definition.modifiers, sessionId);
    return { key: String(key), ref: options.ref || null };
  }

  async selectOption(ref, value) {
    const entry = this.requireRef(ref);
    const result = await this.callOn(entry, elementSelectScript(value));
    if (!result?.matched) throw automationError("browser_select_failed", "The requested option is unavailable in this control.");
    return { ref, value: result.selected };
  }

  async waitFor(condition = {}) {
    const timeoutMs = clampNumber(condition.timeoutMs ?? condition.timeout_ms, 100, 60_000, 10_000);
    const deadline = Date.now() + timeoutMs;
    const idleMs = clampNumber(condition.idleMs ?? condition.idle_ms, 100, 10_000, 500);
    let lastState = null;
    while (Date.now() < deadline) {
      lastState = await this.#checkCondition(condition, idleMs).catch(() => null);
      if (lastState?.matched) {
        return { matched: true, waited_ms: timeoutMs - Math.max(0, deadline - Date.now()), ...lastState };
      }
      if (condition.url && lastState?.url && String(lastState.url).includes(String(condition.url))) {
        return { matched: true, waited_ms: timeoutMs - Math.max(0, deadline - Date.now()), ...lastState };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { matched: false, waited_ms: timeoutMs, ...(lastState || {}) };
  }

  async #checkCondition(condition, idleMs) {
    const text = typeof condition.text === "string" ? condition.text : "";
    const selector = typeof condition.selector === "string" ? condition.selector : "";
    const expectedUrl = typeof condition.url === "string" ? condition.url : "";
    const wantsLoaded = condition.loaded === true;
    const wantsNetworkIdle = condition.networkIdle === true || condition.network_idle === true;
    const state = await this.evaluate(`(() => ({
      url: location.href,
      ready: document.readyState,
      text: document.body ? document.body.innerText : "",
      selector: ${JSON.stringify(selector)} ? Boolean(document.querySelector(${JSON.stringify(selector)})) : true
    }))()`);
    const matched = (!text || String(state?.text || "").includes(text))
      && (!selector || state?.selector === true)
      && (!expectedUrl || String(state?.url || "").includes(expectedUrl))
      && (!wantsLoaded || state?.ready === "complete")
      && (!wantsNetworkIdle || this.inflight.size === 0);
    if (wantsNetworkIdle && matched) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, 1_000)));
      return { ...state, matched: this.inflight.size === 0 };
    }
    return { ...state, matched };
  }

  async screenshot() {
    const result = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, { sessionId: this.sessionId });
    const data = String(result.data || "");
    if (!data) throw automationError("browser_screenshot_failed", "Browser screenshot was empty.");
    return { data, bytes: Buffer.from(data, "base64") };
  }

  async inspectTabs() {
    try {
      const result = await this.send("Target.getTargets", {}, { sessionId: this.sessionId || "" });
      return (result.targetInfos || [])
        .filter((target) => target.type === "page" && !String(target.url || "").startsWith("devtools://"))
        .map((target) => ({ target_id: target.targetId, url: sanitizedUrl(target.url || ""), title: boundedText(target.title || "", 200), attached: target.attached === true }));
    } catch {
      throw automationError("browser_tabs_unsupported", "This browser session does not expose multiple tabs.");
    }
  }

  async dispose() {
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {}
    }
    this.disposers = [];
    await this.connection.close().catch(() => null);
  }
}

function consoleLevel(value) {
  const level = String(value || "info").toLowerCase();
  if (level === "warning" || level === "warn") return "warning";
  if (["debug", "info", "error"].includes(level)) return level;
  return "info";
}

/**
 * Legacy DOM-script driver. It keeps the capability host usable on Electron
 * versions or test doubles where the debugger bridge is unavailable. It is
 * intentionally a subset: AX snapshots and real pointer input require CDP.
 */
class LegacyDomAutomation {
  constructor(options = {}) {
    this.webContents = options.webContents;
    this.mode = options.mode || "legacy";
    this.defaultMaxChars = DEFAULT_MAX_CHARS;
    this.lastDialog = null;
    this.frames = [{ index: 0, main: true, url: "", frameId: "", sessionId: "" }];
  }

  async init() {
    return this;
  }

  setActiveSession() {
    return undefined;
  }

  async evaluate(expression) {
    return await this.webContents.executeJavaScript(expression, true);
  }

  async titleAndUrl() {
    return (await this.webContents.executeJavaScript(`({ url: location.href, title: document.title || "" })`, true).catch(() => null)) || { url: "", title: "" };
  }

  async snapshot(options = {}) {
    const maxChars = clampNumber(options.maxChars, MIN_MAX_CHARS, MAX_MAX_CHARS, DEFAULT_MAX_CHARS);
    const maxElements = clampNumber(options.maxElements, MIN_MAX_ELEMENTS, MAX_MAX_ELEMENTS, DEFAULT_MAX_ELEMENTS);
    const result = await this.webContents.executeJavaScript(legacySnapshotScript(maxChars, maxElements), true);
    if (!result || typeof result !== "object") throw automationError("browser_snapshot_failed", "Browser page could not be read.");
    this.refs = new Map((result.interactive || []).map((entry) => [entry.ref, { ref: entry.ref }]));
    return {
      url: sanitizedUrl(result.url || ""),
      title: boundedText(result.title || "", 300),
      text: String(result.text || "").slice(0, maxChars),
      truncated: result.truncated === true,
      interactive: Array.isArray(result.interactive) ? result.interactive : [],
      elements_truncated: result.elements_truncated === true,
      frame_count: 1,
    };
  }

  requireRef(value) {
    const ref = String(value || "").trim();
    if (!this.refs?.has(ref)) throw automationError("browser_ref_stale", "Element reference is stale; take a new browser_snapshot.");
    return ref;
  }

  async click(ref, options = {}) {
    const normalized = this.requireRef(ref);
    const result = await this.webContents.executeJavaScript(legacyClickScript(normalized.slice(1)), true);
    if (!result?.ok) throw automationError(result?.code || "browser_click_failed", result?.message || "Browser element could not be clicked.");
    void options;
    return { method: "dom", ref };
  }

  async type(ref, text) {
    const normalized = this.requireRef(ref);
    const content = String(text ?? "");
    const result = await this.webContents.executeJavaScript(legacyTypeScript(normalized.slice(1), content), true);
    if (!result?.ok) throw automationError(result?.code || "browser_type_failed", result?.message || "Browser field could not be updated.");
    return { ref, length: content.length, value_length: Number(result?.length ?? content.length), submitted: false };
  }

  async press(key, options = {}) {
    const definition = keySequence(key);
    const target = options.ref ? this.requireRef(options.ref) : null;
    if (target) await this.webContents.executeJavaScript(`(() => { const element = document.querySelector('[data-my-mate-ref="${String(target).slice(1)}"]'); element?.focus(); return true; })()`, true).catch(() => null);
    const window = this.webContents;
    if (typeof window.sendInputEvent === "function") {
      const keyCode = ELECTRON_KEY_ALIASES[definition.key] || definition.key;
      window.sendInputEvent({ type: "keyDown", keyCode });
      if (definition.text) window.sendInputEvent({ type: "char", keyCode: definition.text });
      window.sendInputEvent({ type: "keyUp", keyCode });
      return { key: String(key), ref: options.ref || null, method: "input" };
    }
    throw automationError("browser_key_unsupported", "Keyboard input is unavailable in this browser runtime.");
  }

  async hover(ref) {
    const normalized = this.requireRef(ref);
    await this.webContents.executeJavaScript(`(() => { const element = document.querySelector('[data-my-mate-ref="${String(normalized).slice(1)}"]'); element?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); return true; })()`, true);
    return { ref };
  }

  /**
   * Fallback drag for runtimes without CDP input. It synthesizes the HTML5
   * drag event sequence because scripted input cannot start a native drag.
   */
  async drag(fromRef, toRef) {
    const from = this.requireRef(fromRef);
    const to = this.requireRef(toRef);
    const result = await this.webContents.executeJavaScript(`(() => {
      const source = document.querySelector('[data-my-mate-ref="${String(from).slice(1)}"]');
      const target = document.querySelector('[data-my-mate-ref="${String(to).slice(1)}"]');
      if (!source || !target) return { ok: false, code: "browser_ref_stale" };
      const data = new DataTransfer();
      const fire = (element, type) => element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
      fire(source, "dragstart");
      fire(target, "dragenter");
      fire(target, "dragover");
      fire(target, "drop");
      fire(source, "dragend");
      return { ok: true };
    })()`, true);
    if (!result?.ok) throw automationError(result?.code || "browser_drag_failed", "The drag could not be performed in this browser runtime.");
    return { method: "dom", from: fromRef, to: toRef };
  }

  async scroll(options = {}) {
    const deltaY = clampNumber(options.deltaY ?? options.dy, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
    const deltaX = clampNumber(options.deltaX ?? options.dx, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
    if (!deltaX && !deltaY) throw automationError("browser_scroll_invalid", "A scroll delta is required.");
    await this.webContents.executeJavaScript(`window.scrollBy(${deltaX}, ${deltaY}); true`, true);
    return { deltaX, deltaY };
  }

  async selectOption(ref, value) {
    const normalized = this.requireRef(ref);
    const result = await this.webContents.executeJavaScript(`(() => {
      const element = document.querySelector('[data-my-mate-ref="${String(normalized).slice(1)}"]');
      if (!element) return { ok: false, code: "browser_ref_stale" };
      if (!(element instanceof HTMLSelectElement)) return { ok: false, code: "browser_select_failed" };
      element.value = ${JSON.stringify(String(value))};
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: element.value };
    })()`, true);
    if (!result?.ok) throw automationError(result?.code || "browser_select_failed", "The requested option is unavailable in this control.");
    return { ref, value: result.value };
  }

  async waitFor(condition = {}) {
    const timeoutMs = clampNumber(condition.timeoutMs ?? condition.timeout_ms, 100, 60_000, 10_000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.webContents.executeJavaScript(`(() => ({
        url: location.href,
        ready: document.readyState,
        text: document.body ? document.body.innerText : "",
        selector: ${JSON.stringify(String(condition.selector || ""))} ? Boolean(document.querySelector(${JSON.stringify(String(condition.selector || ""))})) : true
      }))()`, true).catch(() => null);
      const matched = (!condition.text || String(state?.text || "").includes(String(condition.text)))
        && (!condition.selector || state?.selector === true)
        && (!condition.url || String(state?.url || "").includes(String(condition.url)))
        && (!condition.loaded || state?.ready === "complete");
      if (matched) return { matched: true, waited_ms: timeoutMs - Math.max(0, deadline - Date.now()), ...state };
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { matched: false, waited_ms: timeoutMs };
  }

  async screenshot() {
    const bytes = (await this.webContents.capturePage()).toPNG();
    return { data: bytes.toString("base64"), bytes };
  }

  async inspectTabs() {
    return [{ target_id: "electron-main", url: sanitizedUrl(this.webContents.getURL?.() || ""), title: "", attached: true }];
  }

  async dispose() {
    return undefined;
  }
}

function legacySnapshotScript(maxChars, maxElements) {
  return `(() => {
    const maxChars = ${Math.max(1_000, Math.min(50_000, Number(maxChars) || 20_000))};
    const maxElements = ${Math.max(25, Math.min(1_000, Number(maxElements) || 200))};
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    document.querySelectorAll("[data-my-mate-ref]").forEach((element) => element.removeAttribute("data-my-mate-ref"));
    const selector = "a[href],button,input,textarea,select,[contenteditable=''], [contenteditable=true], [contenteditable=plaintext-only],[role=button],[role=link],[role=checkbox],[role=tab],[role=switch],[role=combobox],[role=menuitem],[role=option],[role=radio],[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem]";
    const elements = [];
    let truncated = false;
    for (const element of document.querySelectorAll(selector)) {
      if (!visible(element)) continue;
      if (elements.length >= maxElements) { truncated = true; break; }
      elements.push(element);
    }
    const interactive = elements.map((element, index) => {
      const ref = "e" + (index + 1);
      element.setAttribute("data-my-mate-ref", ref);
      const role = (element.getAttribute("role") || element.tagName.toLowerCase()).toLowerCase();
      const name = (element.getAttribute("aria-label") || element.innerText || element.getAttribute("placeholder") || element.getAttribute("name") || element.getAttribute("title") || "").replace(/\\s+/g, " ").trim().slice(0, 240);
      const value = "value" in element ? String(element.value || "") : "";
      const type = String(element.getAttribute("type") || "").toLowerCase();
      const entry = { ref: "@" + ref, role, name, label: name || value || role };
      if (value && ["textbox", "searchbox", "combobox", "input"].includes(role) && type !== "password") entry.value = value.slice(0, 240);
      if (type === "password") entry.protected = true;
      if (type) entry.type = type;
      if (element.href) entry.href = String(element.href);
      if (element.disabled) entry.disabled = true;
      if (element.checked !== undefined && ["checkbox", "radio"].includes(type)) entry.checked = Boolean(element.checked);
      return entry;
    });
    const roots = Array.from(document.querySelectorAll("article,main,[role=main]"));
    let root = document.body;
    let best = 0;
    for (const candidate of roots) {
      const text = candidate.innerText || "";
      if (text.length > best) { best = text.length; root = candidate; }
    }
    const text = (root?.innerText || root?.textContent || "").replace(/\\n{3,}/g, "\\n\\n").trim();
    return { url: location.href, title: document.title || "", text: text.slice(0, maxChars), truncated: text.length > maxChars, interactive, elements_truncated: truncated };
  })()`;
}

function legacyClickScript(ref) {
  return `(() => {
    const element = document.querySelector('[data-my-mate-ref="${ref}"]');
    if (!element) return { ok: false, code: "browser_ref_stale", message: "Element reference is stale; take a new snapshot." };
    element.scrollIntoView({ block: "center", inline: "center" });
    element.click();
    return { ok: true, tag: element.tagName.toLowerCase() };
  })()`;
}

function legacyTypeScript(ref, text) {
  return `(() => {
    const element = document.querySelector('[data-my-mate-ref="${ref}"]');
    if (!element) return { ok: false, code: "browser_ref_stale", message: "Element reference is stale; take a new snapshot." };
    const editable = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable;
    if (!editable) return { ok: false, code: "browser_ref_not_editable", message: "Referenced element is not editable." };
    element.focus();
    const value = ${JSON.stringify(String(text))};
    if (element.isContentEditable) element.textContent = value;
    else {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) setter.call(element, value); else element.value = value;
    }
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, length: value.length };
  })()`;
}

async function createElectronAutomation(webContents, options = {}) {
  const connection = new ElectronCdpConnection({ webContents });
  const automation = new BrowserAutomation({ ...options, connection, mode: options.mode || "isolated" });
  await automation.init();
  return automation;
}

async function createWebSocketAutomation(url, options = {}) {
  const connection = new WebSocketCdpConnection({ url, WebSocketImpl: options.WebSocketImpl });
  const automation = new BrowserAutomation({ ...options, connection });
  await automation.init();
  return automation;
}

module.exports = {
  BrowserAutomation,
  CdpConnection,
  ElectronCdpConnection,
  LegacyDomAutomation,
  WebSocketCdpConnection,
  clickRisk,
  collectInteractive,
  consoleLevel,
  createElectronAutomation,
  createWebSocketAutomation,
  flattenFrameTree,
  keySequence,
  automationError,
  withTimeout,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_ELEMENTS,
  MAX_MAX_CHARS,
  MAX_MAX_ELEMENTS,
  MIN_MAX_CHARS,
  MIN_MAX_ELEMENTS,
  MAX_DEBUG_ENTRIES,
  NAVIGATION_TIMEOUT_MS,
};
