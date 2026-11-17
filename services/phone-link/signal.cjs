const http = require("node:http");
const { createHash, createHmac, randomUUID, timingSafeEqual } = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");

const routeId = /^[A-Za-z0-9_-]{43}$/;
const nonceId = /^[a-f0-9-]{36}$/;
const routeFor = secret => createHash("sha256").update(secret).digest("base64url");
const same = (a, b) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

function createSignalServer({ enrollmentKey, turnUrls = [], turnSecret = "" }) {
  if (typeof enrollmentKey !== "string" || enrollmentKey.length < 32) throw new Error("A 32+ character host enrollment key is required.");
  if (Boolean(turnUrls.length) !== Boolean(turnSecret) || turnUrls.some(url => !/^turns?:[^\s]+$/.test(url))) throw new Error("Configure TURN URLs and their shared secret together.");
  const hosts = new Map(), attempts = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024, perMessageDeflate: false });
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "cache-control": "no-store" });
    res.end();
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  const send = (socket, data) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 384 * 1024) { socket.terminate(); return false; }
    socket.send(JSON.stringify(data));
    return true;
  };
  const ice = () => {
    if (!turnUrls.length) return [];
    const username = `${Math.floor(Date.now() / 1000) + 600}:${randomUUID()}`;
    return [{ urls: turnUrls, username, credential: createHmac("sha1", turnSecret).update(username).digest("base64") }];
  };
  const finish = (id, message) => {
    const entry = attempts.get(id);
    if (!entry) return;
    attempts.delete(id);
    entry.host.attempts.delete(id);
    clearTimeout(entry.timer);
    if (message) send(entry.phone, message);
    entry.phone.close();
  };
  const retireHost = host => {
    if (hosts.get(host.id) === host) hosts.delete(host.id);
    for (const id of host.attempts) finish(id, { type: "offline" });
  };
  const onHost = (socket, id) => {
    const previous = hosts.get(id);
    if (previous) { retireHost(previous); previous.socket.close(1000); }
    const host = { id, socket, attempts: new Set(), budget: 24, refreshed: Date.now() };
    hosts.set(id, host);
    send(socket, { type: "ready" });
    socket.on("close", () => retireHost(host));
    socket.on("message", raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return socket.close(1008); }
      const entry = attempts.get(msg?.attempt);
      if (!entry || entry.host !== host) return;
      if (msg.type === "unavailable") return finish(msg.attempt, { type: "unavailable" });
      if (msg.type !== "answer" || typeof msg.sdp !== "string" || msg.sdp.length > 64 * 1024
          || typeof msg.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(msg.signature)) return socket.close(1008);
      finish(msg.attempt, { type: "answer", sdp: msg.sdp, signature: msg.signature });
    });
  };
  const onPhone = (phone, host) => {
    if (!host) { send(phone, { type: "offline" }); return phone.close(); }
    if (Date.now() - host.refreshed >= 60_000) { host.budget = 24; host.refreshed = Date.now(); }
    if (host.budget <= 0 || host.attempts.size >= 8 || attempts.size >= 256) {
      send(phone, { type: "busy" }); return phone.close();
    }
    host.budget--;
    const id = randomUUID();
    const timer = setTimeout(() => finish(id, { type: "unavailable" }), 45_000);
    attempts.set(id, { host, phone, timer });
    host.attempts.add(id);
    phone.on("close", () => finish(id));
    send(phone, { type: "ice", iceServers: ice() });
    phone.once("message", raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return finish(id); }
      if (msg?.type !== "offer" || typeof msg.nonce !== "string" || !nonceId.test(msg.nonce)
          || typeof msg.sdp !== "string" || msg.sdp.length > 64 * 1024) return finish(id);
      if (!send(host.socket, { type: "offer", attempt: id, nonce: msg.nonce, sdp: msg.sdp, iceServers: ice() })) finish(id, { type: "offline" });
    });
  };

  server.on("upgrade", (req, socket, head) => {
    const reject = status => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (wss.clients.size >= 512) return reject("503 Service Unavailable");
    if (req.url === "/v1/host") {
      const secret = req.headers["x-my-mate-host-key"];
      if (typeof secret !== "string" || !routeId.test(secret) || !same(req.headers.authorization || "", `Bearer ${enrollmentKey}`)) return reject("401 Unauthorized");
      const id = routeFor(secret);
      if (hosts.size >= 256 && !hosts.has(id)) return reject("503 Service Unavailable");
      return wss.handleUpgrade(req, socket, head, ws => { ws.on("error", () => ws.terminate()); onHost(ws, id); });
    }
    const match = /^\/v1\/phone\/([A-Za-z0-9_-]{43})$/.exec(req.url || "");
    if (!match) return reject("404 Not Found");
    wss.handleUpgrade(req, socket, head, ws => { ws.on("error", () => ws.terminate()); onPhone(ws, hosts.get(match[1])); });
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.live === false) { ws.terminate(); continue; }
      ws.live = false;
      ws.once("pong", () => { ws.live = true; });
      ws.ping();
    }
  }, 20_000);
  heartbeat.unref();
  server.on("close", () => clearInterval(heartbeat));
  return { server, close() { for (const ws of wss.clients) ws.terminate(); wss.close(); return new Promise(resolve => server.close(resolve)); } };
}

if (require.main === module) {
  const instance = createSignalServer({ enrollmentKey: process.env.MY_MATE_PHONE_ENROLLMENT_KEY,
    turnUrls: (process.env.MY_MATE_PHONE_TURN_URLS || "").split(",").map(value => value.trim()).filter(Boolean),
    turnSecret: process.env.MY_MATE_PHONE_TURN_SECRET || "" });
  instance.server.listen(Number(process.env.MY_MATE_PHONE_SIGNAL_PORT || 6380), process.env.MY_MATE_PHONE_SIGNAL_BIND || "127.0.0.1", () => {
    console.log(`My Mate phone signaling listening on port ${instance.server.address().port}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void instance.close(); });
}

module.exports = { createSignalServer, routeFor };
