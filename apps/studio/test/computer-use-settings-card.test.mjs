import assert from "node:assert/strict";
import test from "node:test";
import {
  installComputerUseSettings,
  renderComputerUseSettingsCard,
} from "../src/computer-use-settings-card.js";

function camelToDataAttr(key) {
  return `data-${key.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`)}`;
}

function createFakeDom() {
  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = "";
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this._textContent = "";
      this.type = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.dataset = new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (typeof prop !== "string") return undefined;
            return this.attributes.get(camelToDataAttr(prop));
          },
          set: (_target, prop, value) => {
            if (typeof prop === "string") {
              this.attributes.set(camelToDataAttr(prop), String(value));
            }
            return true;
          },
        },
      );
    }

    get isConnected() {
      let current = this;
      while (current) {
        if (current === doc.body) return true;
        current = current.parentNode;
      }
      return false;
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return `${this._textContent}${this.children.map((child) => child.textContent).join(" ")}`.trim();
    }

    set textContent(value) {
      this._textContent = String(value ?? "");
      this.children = [];
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        node.parentNode = this;
        this.children.push(node);
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this._textContent = "";
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
    }

    showModal() {
      this.open = true;
    }

    close() {
      this.open = false;
    }

    addEventListener(type, listener) {
      const list = this.listeners.get(type) || [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    removeEventListener(type, listener) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter((fn) => fn !== listener));
    }

    async click() {
      if (this.disabled) return;
      const list = this.listeners.get("click") || [];
      for (const fn of list) {
        await fn({ target: this });
      }
    }

    async triggerChange() {
      if (this.disabled) return;
      const list = this.listeners.get("change") || [];
      for (const fn of list) {
        await fn({ target: this });
      }
    }

    matches(selector) {
      const attrValMatch = /^\[([a-z0-9-]+)="([^"]*)"\]$/iu.exec(selector);
      if (attrValMatch) {
        return this.attributes.get(attrValMatch[1]) === attrValMatch[2];
      }
      const attrExistsMatch = /^\[([a-z0-9-]+)\]$/iu.exec(selector);
      if (attrExistsMatch) {
        return this.attributes.has(attrExistsMatch[1]);
      }
      const tagAttrMatch = /^([a-z]+)\[([a-z0-9-]+)="([^"]*)"\]$/iu.exec(selector);
      if (tagAttrMatch) {
        return (
          this.tagName === tagAttrMatch[1].toUpperCase() &&
          this.attributes.get(tagAttrMatch[2]) === tagAttrMatch[3]
        );
      }
      if (/^[a-z]+$/iu.test(selector)) {
        return this.tagName === selector.toUpperCase();
      }
      return false;
    }

    closest(selector) {
      let current = this;
      while (current) {
        if (current.matches(selector)) return current;
        current = current.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const docListeners = new Map();
  const doc = {
    body: new FakeElement("body"),
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, listener) {
      const list = docListeners.get(type) || [];
      list.push(listener);
      docListeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = docListeners.get(type) || [];
      docListeners.set(type, list.filter((fn) => fn !== listener));
    },
    async dispatchClick(target) {
      const list = docListeners.get("click") || [];
      for (const fn of list) {
        await fn({ target });
      }
    },
  };

  return { doc, FakeElement };
}

test("renderComputerUseSettingsCard renders entry card with trigger button", () => {
  const html = renderComputerUseSettingsCard();
  assert.match(html, /Computer Use/u);
  assert.match(html, /Zero-Python/u);
  assert.match(html, /agent-desktop/u);
  assert.match(html, /data-computer-use-open/u);
});

test("Computer Use modal loads status, toggles global consent via PUT, and releases lock via POST", async () => {
  const { doc } = createFakeDom();
  const requests = [];
  let state = {
    ready: true,
    engine: "agent-desktop",
    platform: "win32",
    binary_path: "C:\\Tools\\agent-desktop.exe",
    requires_python: false,
    global_consent: false,
    active_lock_session_id: "sess_desktop_99",
    detail: "agent-desktop binary found at C:\\Tools\\agent-desktop.exe (zero Python required); awaiting explicit global consent.",
  };

  const request = async (url, options = {}) => {
    const parsedBody = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ url, method: options.method || "GET", body: parsedBody });

    if (url === "/api/computer-use/status" && (!options.method || options.method === "GET")) {
      return { ...state };
    }

    if (url === "/api/computer-use/consent" && options.method === "PUT") {
      state = {
        ...state,
        global_consent: Boolean(parsedBody.granted),
      };
      return { ...state };
    }

    if (url === "/api/computer-use/release-lock" && options.method === "POST") {
      assert.equal(parsedBody.session_id, "sess_desktop_99");
      state = {
        ...state,
        active_lock_session_id: null,
      };
      return { ok: true, released: true, status: { ...state } };
    }

    throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
  };

  const controller = installComputerUseSettings({
    request,
    documentRef: doc,
  });
  assert.ok(controller);

  const openBtn = doc.createElement("button");
  openBtn.dataset.computerUseOpen = "";
  doc.body.append(openBtn);
  await doc.dispatchClick(openBtn);

  const panel = controller.getPanel();
  assert.ok(panel);
  assert.equal(panel.open, true);

  // Verify initial status load & displayed details
  assert.equal(requests[0].url, "/api/computer-use/status");
  assert.equal(requests[0].method, "GET");
  assert.equal(panel.querySelector('[data-computer-use-readiness="ready"]').textContent, "Binary ready");
  assert.equal(panel.querySelector('[data-computer-use-zero-python="true"]').textContent, "Zero Python");
  assert.match(panel.querySelector('[data-computer-use-platform="win32"]').textContent, /Windows/u);
  assert.equal(
    panel.querySelector('[data-computer-use-binary-path="C:\\Tools\\agent-desktop.exe"]').textContent,
    "C:\\Tools\\agent-desktop.exe",
  );
  assert.equal(panel.querySelector('[data-computer-use-install-hint="true"]'), null);

  // Verify security note explains headless semantic actions vs headed: true physical input
  const securityNote = panel.querySelector('[data-computer-use-security-note="true"]');
  assert.ok(securityNote);
  assert.match(securityNote.textContent, /headless semantic/iu);
  assert.match(securityNote.textContent, /headed: true/u);
  assert.match(securityNote.textContent, /physical/iu);

  // Verify Global Consent checkbox toggle PUT true -> false
  const consentInput = panel.querySelector('[data-computer-use-field="global_consent"]');
  assert.ok(consentInput);
  assert.equal(consentInput.type, "checkbox");
  assert.equal(consentInput.checked, false);

  consentInput.checked = true;
  await consentInput.triggerChange();

  const grantPut = requests.find(
    (entry) => entry.url === "/api/computer-use/consent" && entry.method === "PUT",
  );
  assert.ok(grantPut);
  assert.deepEqual(grantPut.body, { granted: true });
  assert.equal(controller.getStatus().global_consent, true);
  assert.equal(panel.querySelector('[data-computer-use-field="global_consent"]').checked, true);
  assert.match(panel.querySelector('[role="status"]').textContent, /consent granted/iu);

  // Toggle back to false
  const refreshedConsentInput = panel.querySelector('[data-computer-use-field="global_consent"]');
  refreshedConsentInput.checked = false;
  await refreshedConsentInput.triggerChange();
  const revokePuts = requests.filter(
    (entry) => entry.url === "/api/computer-use/consent" && entry.method === "PUT",
  );
  assert.equal(revokePuts.length, 2);
  assert.deepEqual(revokePuts[1].body, { granted: false });
  assert.equal(controller.getStatus().global_consent, false);

  // Verify active lock display & Release Lock POST
  assert.equal(panel.querySelector('[data-computer-use-lock-state="locked"]').textContent, "Locked");
  assert.equal(
    panel.querySelector('[data-computer-use-lock-session="sess_desktop_99"]').textContent,
    "sess_desktop_99",
  );
  const releaseBtn = panel.querySelector('[data-computer-use-action="release-lock"]');
  assert.ok(releaseBtn);
  await releaseBtn.click();

  const releasePost = requests.find(
    (entry) => entry.url === "/api/computer-use/release-lock" && entry.method === "POST",
  );
  assert.ok(releasePost);
  assert.deepEqual(releasePost.body, { session_id: "sess_desktop_99" });
  assert.equal(controller.getStatus().active_lock_session_id, null);
  assert.equal(panel.querySelector('[data-computer-use-lock-state="unlocked"]').textContent, "Unlocked");
  assert.equal(panel.querySelector('[data-computer-use-action="release-lock"]'), null);
  assert.match(panel.querySelector('[role="status"]').textContent, /Released desktop control lock/u);

  controller.destroy();
});

test("Computer Use modal renders missing-binary install hint when agent-desktop is not installed", async () => {
  const { doc } = createFakeDom();
  const request = async (url) => {
    if (url === "/api/computer-use/status") {
      return {
        ready: false,
        engine: "agent-desktop",
        platform: "darwin",
        binary_path: null,
        requires_python: false,
        global_consent: false,
        active_lock_session_id: null,
        detail: "agent-desktop binary not found; install vercel-labs/agent-desktop or set MY_MATE_AGENT_DESKTOP_BIN (zero Python required).",
      };
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  const controller = installComputerUseSettings({ request, documentRef: doc });
  await controller.open();

  const panel = controller.getPanel();
  assert.ok(panel);
  assert.equal(
    panel.querySelector('[data-computer-use-readiness="missing"]').textContent,
    "Binary not found",
  );
  const hint = panel.querySelector('[data-computer-use-install-hint="true"]');
  assert.ok(hint);
  assert.match(hint.textContent, /MY_MATE_AGENT_DESKTOP_BIN/u);
  assert.match(hint.textContent, /vercel-labs\/agent-desktop/u);
  assert.equal(panel.querySelector('[data-computer-use-lock-state="unlocked"]').textContent, "Unlocked");

  controller.destroy();
});
