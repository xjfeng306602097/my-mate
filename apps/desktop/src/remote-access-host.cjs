const http = require("node:http");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const WebSocket = require("ws");
const { RemoteDeviceStore, equal } = require("./remote-device-store.cjs");
const { PhoneInvitation } = require("./phone-link-auth.cjs");

const COOKIE = "my_mate_remote";
const MAX_BUFFER = 4 * 1024 * 1024;
const ASSETS = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/mobile.js", ["mobile.js", "text/javascript; charset=utf-8"]],
  ["/mobile.css", ["mobile.css", "text/css; charset=utf-8"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]],
  ["/sw.js", ["sw.js", "text/javascript; charset=utf-8"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
]);

function publicOrigin(value) {
  if (!String(value || "").trim()) return "";
  const url = new URL(String(value).trim());
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("请输入不带路径的 HTTPS 地址，例如 https://phone.example.com。");
  return url.origin;
}
function cookieToken(req) {
  return String(req.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || "";
}
function json(res, status, value) { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(value)); }
async function body(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32 * 1024) throw Object.assign(new Error("请求过大。"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Object required");
    return value;
  }
  catch { throw Object.assign(new Error("请求格式不正确。"), { status: 400 }); }
}

class RemoteAccessHost {
  constructor(options) {
    this.options = options;
    this.store = new RemoteDeviceStore(options.storeFile);
    this.store.state.publicOrigin = publicOrigin(this.store.state.publicOrigin);
    this.httpsInvitation = new PhoneInvitation();
    this.httpsProbe = null;
    this.server = null;
    this.sockets = new Map();
    this.starting = null;
    this.configuration = Promise.resolve();
    this.wss = new WebSocket.WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, handleProtocols: protocols => protocols.has("my-mate-remote") ? "my-mate-remote" : false });
  }

  credential() { return this.options.getBearerToken?.() || ""; }
  status() {
    const address = this.server?.address();
    const port = address && typeof address !== "string" ? address.port : null;
    return { enabled: this.store.state.enabled, listening: Boolean(port), publicOrigin: this.store.state.publicOrigin,
      localUrl: port ? `http://127.0.0.1:${port}` : "", devices: this.store.publicDevices(),
      serveCommand: port ? `tailscale serve --bg http://127.0.0.1:${port}` : "" };
  }

  configure(input) {
    const operation = this.configuration.then(() => this.performConfigure(input));
    this.configuration = operation.catch(() => {});
    return operation;
  }

  async performConfigure(input) {
    const origin = publicOrigin(input.publicOrigin);
    if (typeof input.enabled !== "boolean") throw new Error("Remote access requires an explicit enabled setting.");
    if (!input.enabled) {
      this.store.state.enabled = false;
      this.store.pairing = null;
      this.httpsInvitation.clear();
      await this.stop();
    } else {
      const previous = this.store.state.publicOrigin;
      this.store.state.publicOrigin = origin;
      if (previous !== origin) { this.httpsInvitation.clear(); this.closeClients(); }
      await this.start();
      this.store.state.enabled = true;
    }
    this.store.state.publicOrigin = origin;
    this.store.save();
    return this.status();
  }

  async start() {
    if (this.server?.listening) return;
    if (this.starting) return await this.starting;
    this.starting = (async () => {
      const server = http.createServer((req, res) => { void this.handle(req, res).catch(error => {
        if (res.headersSent) { res.destroy(); return; }
        json(res, error.status || 502, { message: error.status ? error.message : "电脑服务暂时不可用，请稍后重试。" });
      }); });
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;
      server.on("upgrade", (req, socket, head) => { void this.upgrade(req, socket, head).catch(() => socket.destroy()); });
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(this.options.port || 0, "127.0.0.1", resolve); });
      this.server = server;
      this.expiryTimer = setInterval(() => {
        for (const [socket, entry] of this.sockets) if (!this.store.authenticate(entry.token, this.credential())) socket.close(1008, "Device session expired");
      }, 30_000);
      this.expiryTimer.unref?.();
    })();
    try { await this.starting; } finally { this.starting = null; }
  }

  closeClients(deviceId) {
    for (const [socket, entry] of this.sockets) if (!deviceId || entry.device.id === deviceId) socket.close(1008, "Remote access revoked");
  }
  revoke(id) { this.store.revoke(id); this.closeClients(id); this.options.onRevoke?.(id); return this.status(); }
  issuePairing() {
    if (!this.store.state.enabled || !this.server?.listening) throw new Error("请先开启手机访问。");
    return { ...this.store.issuePairing(this.credential()), ...this.status() };
  }
  async issueHttpsPairing() {
    const { enabled, publicOrigin: origin } = this.status();
    if (!enabled || !this.server?.listening || !origin) throw new Error("请先开启手机访问并保存公网 HTTPS 地址。");
    if (this.httpsProbe) throw new Error("正在验证公网入口，请稍后重试。");
    const probe = { path: `/remote/pairing-check/${randomBytes(18).toString("base64url")}`,
      proof: randomBytes(18).toString("base64url") };
    this.httpsProbe = probe;
    let response;
    try {
      const request = this.options.publicFetch || fetch;
      response = await request(`${origin}${probe.path}`, { credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000) });
    } catch {
      throw new Error("电脑无法访问公网 HTTPS 地址。请检查网络、DNS 和 HTTPS 证书。");
    } finally { this.httpsProbe = null; }
    void response.body?.cancel().catch(() => {});
    if (this.store.state.publicOrigin !== origin || !this.store.state.enabled || !this.server?.listening) {
      throw new Error("手机访问设置已更改，请重新生成二维码。");
    }
    if (response.status >= 500) {
      throw new Error(`公网入口已响应（HTTP ${response.status}）。请检查隧道是否在线，以及目标是否为手机访问服务。`);
    }
    if (response.status !== 204 || response.headers.get("x-my-mate-pairing-check") !== probe.proof) {
      throw new Error("公网 HTTPS 地址未连到本机手机访问服务。请核对隧道的目标地址。");
    }
    const { secret, expiresAt } = this.httpsInvitation.issue(this.credential());
    return { text: `${origin}/#mymate-pair-${secret}`, expiresAt };
  }
  async stop() {
    for (const socket of this.sockets.keys()) socket.terminate();
    clearInterval(this.expiryTimer);
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  requestOrigin(req) {
    const allowed = [this.status().localUrl, this.store.state.publicOrigin].filter(Boolean);
    const origin = allowed.find(value => new URL(value).host === req.headers.host);
    if (!origin || !this.store.state.enabled) throw Object.assign(new Error("访问地址未被电脑端允许。"), { status: 403 });
    if (req.headers.origin && req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") throw Object.assign(new Error("请求来源不被允许。"), { status: 403 });
    return origin;
  }
  authenticated(req, write = false) {
    const origin = this.requestOrigin(req);
    const device = this.store.authenticate(cookieToken(req), this.credential());
    if (!device) throw Object.assign(new Error("请先与电脑配对。"), { status: 401 });
    if (write && (req.headers.origin !== origin || !equal(req.headers["x-csrf-token"], this.store.csrf(device)))) throw Object.assign(new Error("请刷新页面后重试。"), { status: 403 });
    return device;
  }

  async gateway(apiPath, device, init = {}) {
    const token = this.credential();
    return await fetch(`${this.options.gatewayBaseUrl}${apiPath}`, { ...init, signal: AbortSignal.timeout(30_000), redirect: "error",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(device ? { "x-my-mate-workspace-id": device.workspaceId } : {}), ...(init.headers || {}) } });
  }
  async internal(apiPath, device, init = {}, permission = "gate.resolve") {
    const identityResponse = await this.gateway("/api/auth/me", device);
    const identity = identityResponse.ok ? await identityResponse.json() : null;
    if (identity?.principal?.principal_id !== device.principalId || !identity.permissions?.includes(permission)) {
      throw Object.assign(new Error("当前用户没有执行此操作的权限。"), { status: 403 });
    }
    return await fetch(`${this.options.controlPlaneBaseUrl}/api/internal/desktop/remote${apiPath}`, { ...init, signal: AbortSignal.timeout(10_000), redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.options.bridgeToken}`,
        "x-my-mate-workspace-id": device.workspaceId, ...(init.headers || {}) } });
  }
  async relay(res, response) {
    const headers = { "content-type": response.headers.get("content-type") || "application/json" };
    const disposition = response.headers.get("content-disposition");
    if (disposition) headers["content-disposition"] = disposition;
    res.writeHead(response.status, headers);
    if (response.body) await pipeline(Readable.fromWeb(response.body), res); else res.end();
  }

  async handle(req, res) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const origin = this.requestOrigin(req);
    const url = new URL(req.url, origin);
    if (req.method === "GET" && origin === this.store.state.publicOrigin && url.pathname === this.httpsProbe?.path) {
      res.writeHead(204, { "x-my-mate-pairing-check": this.httpsProbe.proof });
      return res.end();
    }
    const asset = ASSETS.get(url.pathname);
    if (req.method === "GET" && asset) {
      res.setHeader("content-type", asset[1]);
      res.end(await fs.readFile(path.join(this.options.assetsRoot, asset[0])));
      return;
    }
    if (req.method === "POST" && url.pathname === "/remote/pair") {
      if (req.headers.origin !== origin || !String(req.headers["content-type"] || "").startsWith("application/json")) return json(res, 403, { message: "请求来源不被允许。" });
      const input = await body(req);
      const credential = this.credential();
      let claim;
      const name = typeof input.name === "string" ? input.name.trim().slice(0, 80) || "手机" : "手机";
      if (input.invite !== undefined) {
        if (origin !== this.store.state.publicOrigin) return json(res, 403, { message: "请使用二维码中的公网地址。" });
        claim = this.httpsInvitation.claim(input.invite, credential);
        if (!claim) return json(res, 401, { message: "二维码已失效，请在电脑上重新生成。" });
        const accepted = await this.options.onConfirmPairing?.(name);
        const valid = this.httpsInvitation.consume(claim, this.credential());
        if (res.destroyed) return;
        if (!valid || !accepted || this.store.state.publicOrigin !== origin || !this.store.state.enabled) {
          return json(res, 401, { message: "电脑未确认配对，或邀请已过期。" });
        }
      }
      const response = await this.gateway("/api/auth/me");
      if (!response.ok) return json(res, 503, { message: "电脑端身份暂时不可用。" });
      const identity = await response.json();
      if (res.destroyed) return;
      if (!this.store.state.enabled || credential !== this.credential() || (claim && this.store.state.publicOrigin !== origin)) {
        return json(res, 401, { message: "手机访问设置已更改，请重新配对。" });
      }
      if (claim && (!identity?.principal?.principal_id || !identity.selected_workspace?.workspace_id)) {
        return json(res, 503, { message: "电脑端身份暂时不可用。" });
      }
      const paired = claim ? this.store.enroll(name, identity, credential) : this.store.pair(input.code, input.name, identity, credential);
      res.setHeader("set-cookie", `${COOKIE}=${paired.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${origin.startsWith("https:") ? "; Secure" : ""}`);
      return json(res, 200, { device: { id: paired.device.id, name: paired.device.name }, csrf: this.store.csrf(paired.device) });
    }
    const device = this.authenticated(req, req.method !== "GET");
    if (req.method === "GET" && url.pathname === "/remote/session") return json(res, 200, { device: { id: device.id, name: device.name }, csrf: this.store.csrf(device) });
    if (req.method === "POST" && url.pathname === "/remote/logout") {
      this.revoke(device.id);
      res.setHeader("set-cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${origin.startsWith("https:") ? "; Secure" : ""}`);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/remote/api/sessions") {
      const response = await this.gateway(`/api/sessions?q=${encodeURIComponent((url.searchParams.get("q") || "").slice(0, 200))}`, device);
      if (!response.ok) return await this.relay(res, response);
      const data = await response.json();
      return json(res, 200, { items: (data.items || []).slice(0, 100).map(item => ({ session_id: item.session_id, title: item.title, status: item.status, updated_at: item.updated_at })) });
    }
    const match = /^\/remote\/api\/sessions\/([A-Za-z0-9_-]{1,160})\/(state|messages|approvals|artifacts\/([A-Za-z0-9_-]{1,160})\/download)$/.exec(url.pathname);
    if (req.method === "GET" && match) {
      const sessionPath = `/sessions/${match[1]}`;
      if (match[2] === "state") return await this.relay(res, await this.internal(`${sessionPath}/state`, device, {}, "mission.edit"));
      if (match[2] === "approvals") return await this.relay(res, await this.internal(`${sessionPath}/approvals`, device));
      if (match[2] === "messages") {
        const before = url.searchParams.get("before") || "";
        return await this.relay(res, await this.gateway(`/api${sessionPath}/messages?limit=100${before ? `&before=${encodeURIComponent(before.slice(0, 160))}` : ""}`, device));
      }
      return await this.relay(res, await this.gateway(`/api${sessionPath}/${match[2]}`, device));
    }
    const decision = /^\/remote\/api\/sessions\/([A-Za-z0-9_-]{1,160})\/approvals\/([A-Za-z0-9_-]{1,160})$/.exec(url.pathname);
    if (req.method === "POST" && decision) {
      const input = await body(req);
      return await this.relay(res, await this.internal(`/sessions/${decision[1]}/approvals/${decision[2]}`, device, {
        method: "POST", body: JSON.stringify({ decision: input.decision, proof: input.proof, expires_at: input.expires_at,
          device_id: device.id, device_name: device.name, principal_id: device.principalId, request_id: input.request_id }),
      }));
    }
    return json(res, 404, { message: "此入口不提供该操作。" });
  }

  async upgrade(req, socket, head) {
    let device;
    try {
      device = this.authenticated(req);
      if (req.headers.origin !== this.requestOrigin(req)) throw new Error("Origin required");
      const protocols = String(req.headers["sec-websocket-protocol"] || "").split(",").map(value => value.trim());
      if (!protocols.includes(`csrf.${this.store.csrf(device)}`)) throw new Error("CSRF required");
    } catch { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return; }
    const match = /^\/remote\/api\/sessions\/([A-Za-z0-9_-]{1,160})\/conversation$/.exec(req.url || "");
    if (!match) { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); return; }
    // Gateway still validates the principal, workspace membership, and every
    // command. The phone never receives its bearer or the Desktop bridge token.
    const identity = await this.gateway("/api/auth/me", device);
    if (!identity.ok || (await identity.json()).principal.principal_id !== device.principalId) { socket.destroy(); return; }
    const stateResponse = await this.internal(`/sessions/${match[1]}/state`, device, {}, "mission.edit");
    if (!stateResponse.ok) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    const selection = await stateResponse.json();
    if (!this.server?.listening || !this.store.authenticate(cookieToken(req), this.credential())) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, client => this.connect(client, req, device, match[1], selection));
  }

  connect(client, req, device, sessionId, selection) {
    const token = cookieToken(req);
    this.sockets.set(client, { device, token });
    const target = new URL(`/api/sessions/${sessionId}/conversation`, this.options.gatewayBaseUrl);
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    const upstream = new WebSocket(target, { maxPayload: MAX_BUFFER, handshakeTimeout: 5_000 });
    const pending = [];
    let commands = 0, windowStart = Date.now(), queuedBytes = 0;
    let forwarding = Promise.resolve();
    const timer = setTimeout(() => { if (upstream.readyState !== WebSocket.OPEN) client.close(1013, "Computer unavailable"); }, 6_000);
    upstream.on("open", () => { clearTimeout(timer); for (const item of pending.splice(0)) upstream.send(item); });
    upstream.on("message", data => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount + data.length > MAX_BUFFER) { client.close(1013, "Reconnect to catch up"); return; }
      client.send(data.toString());
      if (this.options.onDesktopAction) {
        try {
          const event = JSON.parse(data.toString());
          if (event.type === "conversation.desktop_action") void Promise.resolve(this.options.onDesktopAction(event)).catch(() => {});
        } catch { /* Non-JSON upstream events cannot invoke a Desktop capability. */ }
      }
    });
    upstream.on("error", () => client.close(1011, "Computer unavailable"));
    upstream.on("close", () => client.close(1012, "Reconnect to computer"));
    client.on("message", (data, binary) => {
      if (!this.store.authenticate(token, this.credential())) { client.close(1008, "Device revoked"); return; }
      if (Date.now() - windowStart >= 60_000) { commands = 0; windowStart = Date.now(); }
      if (++commands > 120) { client.close(1008, "Too many commands"); return; }
      let command;
      try { command = JSON.parse(data.toString()); } catch { client.close(1008, "Invalid command"); return; }
      if (binary || !command || typeof command !== "object" || Array.isArray(command) || !["conversation.attach", "conversation.status", "conversation.send", "conversation.interrupt"].includes(command.type)) { client.close(1008, "Unsupported command"); return; }
      const payload = { type: command.type,
        ...(Number.isSafeInteger(command.after_sequence) && command.after_sequence >= 0 ? { after_sequence: command.after_sequence } : {}),
        ...(typeof command.request_id === "string" && command.request_id.length <= 160 ? { request_id: command.request_id } : {}),
        ...(typeof command.content === "string" ? { content: command.content } : {}),
        ...(command.resume_latest_user === true ? { resume_latest_user: true } : {}),
        auth: { token: this.credential(), workspace_id: device.workspaceId } };
      const bytes = data.length;
      if (queuedBytes + bytes > MAX_BUFFER) { client.close(1013, "Reconnect to computer"); return; }
      queuedBytes += bytes;
      forwarding = forwarding.then(async () => {
        const response = await this.gateway("/api/auth/me", device);
        const identity = response.ok ? await response.json() : null;
        if (identity?.principal?.principal_id !== device.principalId || !identity.permissions?.includes("mission.edit")) {
          client.close(1008, "Permission revoked"); return;
        }
        if (command.type === "conversation.send") {
          const state = await this.internal(`/sessions/${sessionId}/state`, device, {}, "mission.edit");
          if (!state.ok) { client.close(1008, "Session changed"); return; }
          selection = await state.json();
          if (typeof selection.provider_connection_id !== "string" || !selection.provider_connection_id || typeof selection.model !== "string" || !selection.model) {
            client.send(JSON.stringify({ type: "conversation.error", request_id: payload.request_id, code: "conversation_model_unavailable", message: "请先在电脑端为此会话选择模型，再重新发送。" })); return;
          }
          payload.provider_connection_id = selection.provider_connection_id; payload.model = selection.model;
        }
        if (client.readyState !== WebSocket.OPEN || !this.store.authenticate(token, this.credential())) return;
        const encoded = JSON.stringify(payload);
        if (upstream.bufferedAmount + Buffer.byteLength(encoded) > MAX_BUFFER || pending.length >= 16) { client.close(1013, "Reconnect to computer"); return; }
        if (upstream.readyState === WebSocket.OPEN) upstream.send(encoded); else if (upstream.readyState === WebSocket.CONNECTING) pending.push(encoded);
      }).catch(() => client.close(1011, "Computer unavailable")).finally(() => { queuedBytes -= bytes; });
    });
    client.on("error", () => {});
    client.on("close", () => { clearTimeout(timer); this.sockets.delete(client); upstream.terminate(); });
  }
}

module.exports = { RemoteAccessHost, publicOrigin };
