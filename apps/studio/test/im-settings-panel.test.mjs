import assert from "node:assert/strict";
import test from "node:test";
import {
  installImChannelsSettings,
  renderImChannelsSettingsCard,
} from "../src/im-settings-panel.js";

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
      this.placeholder = "";
      this.autocomplete = "";
      this.spellcheck = true;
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
        return this.tagName === tagAttrMatch[1].toUpperCase()
          && this.attributes.get(tagAttrMatch[2]) === tagAttrMatch[3];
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

test("renderImChannelsSettingsCard renders entry card with trigger button", () => {
  const html = renderImChannelsSettingsCard();
  assert.match(html, /Enterprise IM channels/u);
  assert.match(html, /Feishu \(飞书\)/u);
  assert.match(html, /WeCom \(企业微信\)/u);
  assert.match(html, /data-im-settings-open/u);
});

test("IM settings modal switches tabs, keeps secrets write-only, generates pairing code, tests connection, and revokes bindings", async () => {
  const { doc } = createFakeDom();
  const requests = [];
  const state = {
    feishu: {
      config: {
        platform: "feishu",
        enabled: true,
        workspace_id: "default",
        app_id: "cli_feishu_app",
        has_app_secret: true,
        has_verification_token: true,
        has_encrypt_key: true,
        allowed_user_ids: ["ou_allow_1"],
        default_session_mode: "reuse",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
      bindings: [
        {
          binding_id: "imb_1",
          platform: "feishu",
          workspace_id: "default",
          external_user_id: "ou_alice",
          display_name: "Alice",
          active_session_id: "sess_feishu_1",
          paired_at: "2026-12-01T00:00:00.000Z",
          last_seen_at: "2026-12-01T00:05:00.000Z",
        },
      ],
      active_pairing_codes: 0,
    },
    wecom: {
      config: {
        platform: "wecom",
        enabled: false,
        workspace_id: "default",
        app_id: "",
        corp_id: "ww_corp_01",
        agent_id: "1000002",
        has_app_secret: false,
        has_verification_token: false,
        has_encrypt_key: false,
        allowed_user_ids: [],
        default_session_mode: "per_chat",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
      bindings: [],
      active_pairing_codes: 0,
    },
  };

  const request = async (url, options = {}) => {
    const parsedBody = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ url, method: options.method || "GET", body: parsedBody });

    if (url === "/api/im/channels") {
      return {
        workspace_id: "default",
        channels: [state.feishu, state.wecom],
        webhook_paths: {
          feishu: "/api/im/webhooks/feishu",
          wecom: "/api/im/webhooks/wecom",
        },
      };
    }

    if (url === "/api/im/channels/feishu" && options.method === "PUT") {
      state.feishu.config = {
        ...state.feishu.config,
        enabled: parsedBody.enabled,
        app_id: parsedBody.app_id,
        allowed_user_ids: parsedBody.allowed_user_ids,
        default_session_mode: parsedBody.default_session_mode,
        has_app_secret: state.feishu.config.has_app_secret || Boolean(parsedBody.app_secret),
        has_verification_token:
          state.feishu.config.has_verification_token || Boolean(parsedBody.verification_token),
        has_encrypt_key: state.feishu.config.has_encrypt_key || Boolean(parsedBody.encrypt_key),
      };
      return { ok: true, channel: state.feishu };
    }

    if (url === "/api/im/channels/wecom" && options.method === "PUT") {
      state.wecom.config = {
        ...state.wecom.config,
        enabled: parsedBody.enabled,
        corp_id: parsedBody.corp_id,
        agent_id: parsedBody.agent_id,
        has_app_secret: state.wecom.config.has_app_secret || Boolean(parsedBody.app_secret),
        has_verification_token:
          state.wecom.config.has_verification_token || Boolean(parsedBody.verification_token),
        has_encrypt_key: state.wecom.config.has_encrypt_key || Boolean(parsedBody.encrypt_key),
      };
      return { ok: true, channel: state.wecom };
    }

    if (url === "/api/im/channels/feishu/pairing-code" && options.method === "POST") {
      return {
        ok: true,
        pairing: {
          code: "K7M4Q9",
          platform: "feishu",
          workspace_id: "default",
          created_at: "2026-12-01T08:00:00.000Z",
          expires_at: "2026-12-01T08:05:00.000Z",
        },
      };
    }

    if (url === "/api/im/channels/feishu/bindings/ou_alice" && options.method === "DELETE") {
      state.feishu.bindings = [];
      return { ok: true, revoked: true, channel: state.feishu };
    }

    if (url === "/api/im/channels/wecom/test" && options.method === "POST") {
      return {
        ok: true,
        platform: "wecom",
        checked_at: "2026-12-01T08:06:00.000Z",
        message: "Connected to WeCom API and obtained an access token.",
      };
    }

    throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
  };

  const controller = installImChannelsSettings({
    request,
    documentRef: doc,
    navigatorRef: { clipboard: { writeText: async () => {} } },
  });
  assert.ok(controller);

  // Trigger opening via delegated button click
  const openBtn = doc.createElement("button");
  openBtn.dataset.imSettingsOpen = "";
  doc.body.append(openBtn);
  await doc.dispatchClick(openBtn);

  const panel = controller.getPanel();
  assert.ok(panel);
  assert.equal(panel.open, true);
  assert.equal(controller.getActivePlatform(), "feishu");

  // Secret fields must be empty write-only inputs with configured placeholders
  const appSecretInput = panel.querySelector('[data-im-field="app_secret"]');
  const tokenInput = panel.querySelector('[data-im-field="verification_token"]');
  const encryptInput = panel.querySelector('[data-im-field="encrypt_key"]');
  assert.equal(appSecretInput.type, "password");
  assert.equal(appSecretInput.value, "");
  assert.match(appSecretInput.placeholder, /leave blank to keep/u);
  assert.equal(tokenInput.value, "");
  assert.equal(encryptInput.value, "");

  // Save without entering secrets -> PUT payload must NOT include blank secret fields
  await panel.querySelector('[data-im-action="save"]').click();
  const feishuPut = requests.find((entry) => entry.url === "/api/im/channels/feishu" && entry.method === "PUT");
  assert.ok(feishuPut);
  assert.equal("app_secret" in feishuPut.body, false);
  assert.equal("verification_token" in feishuPut.body, false);
  assert.equal("encrypt_key" in feishuPut.body, false);
  assert.deepEqual(feishuPut.body.allowed_user_ids, ["ou_allow_1"]);

  // Generate one-time pairing code on Feishu tab
  await panel.querySelector('[data-im-action="pair"]').click();
  const codeNode = panel.querySelector('[data-im-pairing-code="K7M4Q9"]');
  assert.ok(codeNode);
  assert.equal(codeNode.textContent, "K7M4Q9");

  // Revoke paired user Alice
  assert.ok(panel.querySelector('[data-im-binding-user="ou_alice"]'));
  await panel.querySelector('[data-im-revoke="ou_alice"]').click();
  assert.equal(panel.querySelector('[data-im-binding-user="ou_alice"]'), null);
  assert.match(panel.textContent, /No paired users yet/u);

  // Switch to WeCom tab -> verify WeCom fields, write-only secret send & non-echo, and connection test
  await panel.querySelector('[data-im-tab="wecom"]').click();
  assert.equal(controller.getActivePlatform(), "wecom");
  assert.equal(panel.querySelector('[data-im-field="app_id"]'), null);
  assert.equal(panel.querySelector('[data-im-field="corp_id"]').value, "ww_corp_01");
  assert.equal(panel.querySelector('[data-im-field="agent_id"]').value, "1000002");

  const wecomSecretValue = "WECOM_TOP_SECRET_DO_NOT_ECHO";
  panel.querySelector('[data-im-field="enabled"]').checked = true;
  panel.querySelector('[data-im-field="app_secret"]').value = wecomSecretValue;
  await panel.querySelector('[data-im-action="save"]').click();

  const wecomPut = requests.find((entry) => entry.url === "/api/im/channels/wecom" && entry.method === "PUT");
  assert.equal(wecomPut.body.app_secret, wecomSecretValue);
  // After save & re-render, secret must NOT be echoed anywhere in input value or dialog text!
  assert.equal(panel.querySelector('[data-im-field="app_secret"]').value, "");
  assert.equal(panel.textContent.includes(wecomSecretValue), false);

  // Run WeCom connection test
  await panel.querySelector('[data-im-action="test"]').click();
  const testResultNode = panel.querySelector('[data-im-test-result="ok"]');
  assert.ok(testResultNode);
  assert.match(testResultNode.textContent, /Connected to WeCom API/u);

  controller.destroy();
});
