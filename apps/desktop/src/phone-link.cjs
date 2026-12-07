const WebSocket = require("ws");
const { PhoneInvitation, signedAnswer, tokenPattern } = require("./phone-link-auth.cjs");

const sessionPath = "/remote/api/sessions/[A-Za-z0-9_-]{1,160}";
const reading = new RegExp(`^(?:/remote/session|/remote/api/sessions(?:\\?q=[^#]{0,2400})?|${sessionPath}/(?:state|approvals|messages(?:\\?before=[^#]{0,960})?|artifacts/[A-Za-z0-9_-]{1,160}/download))$`);
const writing = new RegExp(`^(?:/remote/logout|${sessionPath}/approvals/[A-Za-z0-9_-]{1,160})$`);
const conversation = new RegExp(`^${sessionPath}/conversation$`);
const callId = /^[1-9][0-9]{0,11}$/;

class DesktopPhoneLink {
  constructor({ remote, identity, origin, enrollmentKey, emit, confirm }) {
    Object.assign(this, { remote, identity, origin, enrollmentKey, emit, confirm });
    this.invitation = new PhoneInvitation();
    this.peers = new Map();
    this.ready = false;
    this.enabled = false;
    this.delay = 1000;
  }

  start() {
    if (this.enabled) return;
    this.enabled = true;
    if (this.origin) this.connect();
    this.expiry = setInterval(() => {
      for (const [id, peer] of this.peers) {
        if (peer.token && !this.remote.store.authenticate(peer.token, this.remote.credential())) this.closePeer(id);
      }
    }, 10_000);
    this.expiry.unref?.();
  }

  connect() {
    if (!this.enabled) return;
    const socket = new WebSocket(`${this.origin}/v1/host`, { handshakeTimeout: 10_000, maxPayload: 96 * 1024,
      headers: { authorization: `Bearer ${this.enrollmentKey}`, "x-my-mate-host-key": this.identity.hostKey } });
    this.socket = socket;
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      if (socket !== this.socket) return;
      this.ready = false;
      if (this.enabled) {
        this.reconnect = setTimeout(() => this.connect(), this.delay);
        this.delay = Math.min(30_000, this.delay * 2);
      }
    });
    socket.on("message", raw => {
      if (socket !== this.socket || !this.enabled) return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return socket.terminate(); }
      if (msg?.type === "ready") { this.ready = true; this.delay = 1000; return; }
      if (!this.acceptOffer(msg, answer => { if (socket === this.socket) this.signal(answer); })) {
        if (msg?.type === "offer") this.signal({ type: "unavailable", attempt: msg.attempt });
      }
    });
  }

  acceptOffer(offer, reply) {
    if (!this.enabled || !this.remote.status().enabled || offer?.type !== "offer" || !/^[a-f0-9-]{36}$/.test(offer.attempt)
        || !/^[a-f0-9-]{36}$/.test(offer.nonce) || typeof offer.sdp !== "string" || offer.sdp.length > 64 * 1024
        || !Array.isArray(offer.iceServers) || this.peers.size >= 16 || this.peers.has(offer.attempt)) return false;
    const peer = { offer, reply, controller: new AbortController(), requests: new Map(), authPending: false, token: "" };
    peer.timer = setTimeout(() => this.closePeer(offer.attempt), 60_000);
    this.peers.set(offer.attempt, peer);
    this.emit(offer);
    return true;
  }

  issue(lan) {
    if ((!lan && !this.ready) || !this.remote.status().enabled) throw new Error("手机连接服务尚未就绪，请稍后重试。");
    const { secret, expiresAt } = this.invitation.issue(this.remote.credential());
    return { text: `mymate-phone:${Buffer.from(JSON.stringify({ v: 1, relay: lan?.relay || this.origin, route: this.identity.route,
      key: this.identity.publicKey, invite: secret, ...(lan ? { pin: lan.pin } : {}) })).toString("base64url")}`, expiresAt };
  }

  signal(message) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message)); }

  answer(id, sdp) {
    const peer = this.peers.get(id);
    if (!peer || peer.answered || typeof sdp !== "string" || sdp.length > 64 * 1024
        || !/^a=fingerprint:sha-256 [\dA-F:]+\r?$/mi.test(sdp)) return this.closePeer(id);
    peer.answered = true;
    peer.reply({ type: "answer", attempt: id, sdp, signature: signedAnswer(this.identity, peer.offer, sdp) });
  }

  send(id, frame) { if (this.peers.has(id)) this.emit({ type: "frame", attempt: id, frame }); }

  closePeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    clearTimeout(peer.timer);
    for (const call of peer.requests.keys()) this.cancelRequest(peer, call);
    peer.controller.abort();
    peer.channel?.terminate();
    if (!peer.answered) peer.reply({ type: "unavailable", attempt: id });
    this.emit({ type: "close", attempt: id });
  }

  revoke(deviceId) {
    for (const [id, peer] of this.peers) if (peer.deviceId === deviceId && !peer.logoutCall) this.closePeer(id);
  }

  stop() {
    this.enabled = false;
    this.ready = false;
    this.invitation.clear();
    clearTimeout(this.reconnect);
    clearInterval(this.expiry);
    for (const id of this.peers.keys()) this.closePeer(id);
    const socket = this.socket;
    this.socket = null;
    socket?.terminate();
  }

  async authenticate(id, peer, frame) {
    if (peer.authPending || !peer.answered || !this.remote.status().enabled) return;
    peer.authPending = true;
    let token = frame.token;
    let device = this.remote.store.authenticate(token, this.remote.credential());
    try {
      if (!device && frame.invite) {
        const credential = this.remote.credential();
        const claim = this.invitation.claim(frame.invite, credential);
        if (!claim) return this.send(id, { type: "rejected", message: "二维码已失效，请在电脑上重新生成。" });
        const name = (typeof frame.name === "string" ? frame.name.slice(0, 80).trim() : "") || "Android 手机";
        this.send(id, { type: "confirming" });
        const accepted = await this.confirm(name);
        if (!this.peers.has(id) || !this.remote.status().enabled || !this.invitation.consume(claim, this.remote.credential()) || !accepted) {
          return this.send(id, { type: "rejected", message: "电脑未确认配对，或邀请已过期。" });
        }
        const response = await this.remote.gateway("/api/auth/me");
        const identity = response.ok ? await response.json() : null;
        if (!this.peers.has(id) || !this.remote.status().enabled || credential !== this.remote.credential()
            || !identity?.principal?.principal_id || !identity.selected_workspace?.workspace_id) {
          return this.send(id, { type: "retry", message: "电脑端身份暂时不可用。" });
        }
        ({ token, device } = this.remote.store.enroll(name, identity, credential));
      }
      if (!device || !tokenPattern.test(token)) return this.send(id, { type: "rejected", message: "手机配对已失效，请重新扫码。" });
      peer.token = token;
      peer.deviceId = device.id;
      clearTimeout(peer.timer);
      this.send(id, { type: "authenticated", token, device: { id: device.id, name: device.name } });
    } catch {
      this.send(id, { type: "retry", message: "电脑暂时无法完成配对，请重试。" });
    } finally { peer.authPending = false; }
  }

  async frame(id, frame) {
    const peer = this.peers.get(id);
    if (!peer || !frame || typeof frame !== "object") return;
    if (!peer.token) { if (frame.type === "auth") await this.authenticate(id, peer, frame); return; }
    if (typeof frame.id !== "string" || !callId.test(frame.id)) return;
    const device = this.remote.store.authenticate(peer.token, this.remote.credential());
    if (!device) {
      if (frame.type === "pull" && frame.id === peer.logoutCall) return this.pull(id, peer, frame.id);
      return this.closePeer(id);
    }
    if (frame.type === "http") return this.http(id, peer, frame);
    if (frame.type === "pull") return this.pull(id, peer, frame.id);
    if (frame.type === "cancel") { this.cancelRequest(peer, frame.id); return; }
    if (frame.type === "open") return this.openChannel(id, peer, frame);
    if (peer.channelId !== frame.id) return;
    if (frame.type === "close") peer.channel?.close();
    if (frame.type === "send" && typeof frame.text === "string" && Buffer.byteLength(frame.text) <= 1024 * 1024
        && peer.channel?.readyState === WebSocket.OPEN && peer.channel.bufferedAmount <= 1024 * 1024) peer.channel.send(frame.text);
  }

  headers(peer) {
    return { cookie: `my_mate_remote=${peer.token}`, origin: this.remote.status().localUrl };
  }

  async http(id, peer, frame) {
    const call = frame.id;
    if (peer.requests.has(call)) return;
    if (peer.requests.size >= 4 || typeof frame.path !== "string" || frame.path.length > 3000
        || !(frame.method === "GET" ? reading.test(frame.path) : frame.method === "POST" && writing.test(frame.path))
        || (frame.method === "POST" && (typeof frame.body !== "string" || Buffer.byteLength(frame.body) > 32 * 1024))) {
      return this.send(id, { type: "failure", id: call, message: "请求不受支持或电脑正在处理其他请求。" });
    }
    const request = { controller: new AbortController(), rest: Buffer.alloc(0) };
    peer.requests.set(call, request);
    request.timer = setTimeout(() => this.cancelRequest(peer, call), 30_000);
    try {
      const logout = frame.path === "/remote/logout";
      if (logout) peer.logoutCall = call;
      const response = await fetch(this.remote.status().localUrl + frame.path, { method: frame.method, redirect: "error",
        headers: { ...this.headers(peer), "content-type": "application/json", "x-csrf-token": typeof frame.csrf === "string" ? frame.csrf.slice(0, 100) : "" },
        body: frame.method === "POST" ? frame.body : undefined, signal: AbortSignal.any([peer.controller.signal, request.controller.signal]) });
      if (peer.requests.get(call) !== request) { await response.body?.cancel(); return; }
      if (logout && !response.ok) peer.logoutCall = null;
      request.reader = response.body?.getReader();
      this.send(id, { type: "headers", id: call, status: response.status,
        headers: ["content-type", "content-disposition"].flatMap(name => response.headers.has(name) ? [[name, response.headers.get(name)]] : []) });
    } catch {
      if (peer.logoutCall === call) peer.logoutCall = null;
      this.cancelRequest(peer, call);
      this.send(id, { type: "failure", id: call, message: "电脑暂时无法处理此请求。" });
    }
  }

  cancelRequest(peer, call) {
    const request = peer.requests.get(call);
    if (!request) return;
    peer.requests.delete(call);
    clearTimeout(request.timer);
    request.controller.abort();
    void request.reader?.cancel().catch(() => {});
  }

  async pull(id, peer, call) {
    const request = peer.requests.get(call);
    if (!request || request.reading) return;
    request.reading = true;
    request.timer.refresh();
    try {
      if (!request.rest.length) {
        const part = await request.reader?.read();
        if (!part || part.done) {
          this.cancelRequest(peer, call);
          this.send(id, { type: "end", id: call });
          if (peer.logoutCall === call) setTimeout(() => this.closePeer(id), 1000).unref?.();
          return;
        }
        request.rest = Buffer.from(part.value);
      }
      this.send(id, { type: "data", id: call, bytes: request.rest.subarray(0, 12_288).toString("base64") });
      request.rest = request.rest.subarray(12_288);
    } catch {
      this.cancelRequest(peer, call);
      this.send(id, { type: "failure", id: call, message: "电脑连接已中断。" });
    } finally { request.reading = false; }
  }

  openChannel(id, peer, frame) {
    const call = frame.id;
    if (typeof frame.path !== "string" || !conversation.test(frame.path) || typeof frame.csrf !== "string" || !tokenPattern.test(frame.csrf)) {
      return this.send(id, { type: "closed", id: call, code: 1008 });
    }
    peer.channel?.terminate();
    const socket = new WebSocket(this.remote.status().localUrl.replace("http:", "ws:") + frame.path,
      ["my-mate-remote", `csrf.${frame.csrf}`], { headers: this.headers(peer), maxPayload: 1024 * 1024, handshakeTimeout: 10_000 });
    peer.channel = socket;
    peer.channelId = call;
    const notify = value => { if (peer.channel === socket) this.send(id, { id: call, ...value }); };
    socket.on("open", () => notify({ type: "opened" }));
    socket.on("message", raw => notify({ type: "event", text: raw.toString() }));
    socket.on("error", () => socket.terminate());
    socket.on("close", code => notify({ type: "closed", code }));
  }
}

module.exports = { DesktopPhoneLink };
