const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const WebSocket = require("ws");
const { RemoteDeviceStore } = require("../src/remote-device-store.cjs");
const { RemoteAccessHost, publicOrigin } = require("../src/remote-access-host.cjs");
const identity = { principal: { principal_id: "existing-user" }, selected_workspace: { workspace_id: "existing-workspace" }, permissions: ["gate.resolve", "mission.edit"] };
const temp = t => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-remote-")); t.after(() => fs.rmSync(directory, { recursive: true, force: true })); return directory; };

test("pairing is one-use, expires, bounds guesses, and stores only credential hashes", t => {
  let now = Date.now(); const file = path.join(temp(t), "devices.json"); const store = new RemoteDeviceStore(file, () => now);
  store.state.enabled = true;
  let pairing = store.issuePairing("gateway-secret");
  for (let attempt = 0; attempt < 5; attempt++) assert.throws(() => store.pair("wrong", "test", identity, "gateway-secret"));
  assert.throws(() => store.pair(pairing.code, "test", identity, "gateway-secret"));
  pairing = store.issuePairing("gateway-secret"); now += 300_001;
  assert.throws(() => store.pair(pairing.code, "test", identity, "gateway-secret"));
  pairing = store.issuePairing("old-credential"); assert.throws(() => store.pair(pairing.code, "wrong account", identity, "gateway-secret"));
  pairing = store.issuePairing("gateway-secret"); const paired = store.pair(pairing.code, "My phone", identity, "gateway-secret");
  assert.throws(() => store.pair(pairing.code, "second", identity, "gateway-secret"));
  const saved = fs.readFileSync(file, "utf8"); assert.ok(!saved.includes(paired.token)); assert.ok(!saved.includes("gateway-secret")); assert.ok(!saved.includes(pairing.code));
  const restarted = new RemoteDeviceStore(file, () => now);
  assert.equal(restarted.authenticate(paired.token, "gateway-secret").principalId, "existing-user");
  assert.equal(restarted.authenticate(paired.token, "changed-credential"), null);
  restarted.revoke(paired.device.id); assert.equal(restarted.authenticate(paired.token, "gateway-secret"), null);
  now += 31 * 24 * 60 * 60_000; assert.equal(store.authenticate(paired.token, "gateway-secret"), null);
});

test("public address validation rejects credentials, insecure origins, paths and queries", () => {
  assert.equal(publicOrigin("https://pc.example.ts.net/"), "https://pc.example.ts.net");
  for (const value of ["http://example.com", "https://user:password@example.com", "https://example.com/api", "https://example.com/?token=secret", "javascript:alert(1)"]) assert.throws(() => publicOrigin(value));
});

async function fixture(t) {
  let permissions = ["gate.resolve", "mission.edit"];
  const requests = [];
  const gateway = http.createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/auth/me" ? { ...identity, permissions } : { items: [] }));
  });
  const upstream = new WebSocket.WebSocketServer({ server: gateway });
  const commands = [];
  upstream.on("connection", socket => socket.on("message", data => { commands.push(JSON.parse(data.toString())); socket.send(JSON.stringify({ type: "conversation.idle" })); }));
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const root = temp(t);
  const host = new RemoteAccessHost({ storeFile: path.join(root, "devices.json"), port: 0,
    assetsRoot: path.resolve(__dirname, "../../studio/mobile"), gatewayBaseUrl: `http://127.0.0.1:${gateway.address().port}`,
    controlPlaneBaseUrl: `http://127.0.0.1:${gateway.address().port}`, bridgeToken: "private-bridge", getBearerToken: () => "private-gateway" });
  t.after(async () => { await host.stop(); for (const socket of upstream.clients) socket.terminate(); upstream.close(); await new Promise(resolve => gateway.close(resolve)); });
  await host.configure({ enabled: true, publicOrigin: "https://pc.example.ts.net" });
  const base = host.status().localUrl;
  const pairing = host.issuePairing();
  const paired = await fetch(`${base}/remote/pair`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ code: pairing.code, name: "Phone" }) });
  assert.equal(paired.status, 200); const cookie = paired.headers.get("set-cookie").split(";")[0]; const session = await paired.json();
  return { host, base, cookie, session, requests, commands, gateway, setPermissions: value => { permissions = value; } };
}

test("phone HTTP is authenticated, CSRF protected, narrowly routed, and leaves the local gateway private", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.base}/remote/api/sessions`)).status, 401);
  assert.equal((await fetch(`${f.base}/remote/api/sessions`, { headers: { cookie: f.cookie } })).status, 200);
  assert.equal(f.requests.at(-1).headers.authorization, "Bearer private-gateway");
  assert.equal(f.requests.at(-1).headers["x-my-mate-workspace-id"], "existing-workspace");
  for (const blocked of ["/api/registry/provider-connections", "/remote/api/registry/provider-connections", "/api/internal/desktop/health", "/remote/api/memory-tools", "/../remote-access.json"]) {
    assert.equal((await fetch(`${f.base}${blocked}`, { headers: { cookie: f.cookie } })).status, 404);
  }
  assert.equal((await fetch(`${f.base}/remote/session`, { headers: { cookie: f.cookie, origin: "https://attacker.example" } })).status, 403);
  assert.equal((await fetch(`${f.base}/remote/logout`, { method: "POST", headers: { cookie: f.cookie, origin: f.base }, body: "{}" })).status, 403);
  const shell = await (await fetch(f.base)).text(); assert.ok(!shell.includes("private-gateway")); assert.ok(!shell.includes("private-bridge"));
  f.setPermissions([]);
  assert.equal((await fetch(`${f.base}/remote/api/sessions/s1/approvals`, { headers: { cookie: f.cookie } })).status, 403);
  assert.equal((await fetch(`${f.base}/remote/logout`, { method: "POST", headers: { cookie: f.cookie, origin: f.base, "x-csrf-token": f.session.csrf }, body: "{}" })).status, 200);
  assert.equal((await fetch(`${f.base}/remote/session`, { headers: { cookie: f.cookie } })).status, 401);
});

test("phone sockets bind cookie, Origin, CSRF and workspace; revoke closes an already connected phone", async t => {
  const f = await fixture(t);
  const url = `${f.base.replace("http:", "ws:")}/remote/api/sessions/s1/conversation`;
  const denied = new WebSocket(url, ["my-mate-remote", "csrf.wrong"], { headers: { cookie: f.cookie, origin: f.base } });
  await new Promise(resolve => { denied.on("error", resolve); denied.on("unexpected-response", (_req, res) => { assert.equal(res.statusCode, 401); res.resume(); denied.terminate(); resolve(); }); });
  denied.on("error", () => {});
  const phone = new WebSocket(url, ["my-mate-remote", `csrf.${f.session.csrf}`], { headers: { cookie: f.cookie, origin: f.base } });
  await new Promise((resolve, reject) => { phone.once("open", resolve); phone.once("error", reject); });
  const received = new Promise(resolve => phone.once("message", resolve));
  phone.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0, auth: { token: "attacker", workspace_id: "other" } })); await received;
  assert.deepEqual(f.commands[0].auth, { token: "private-gateway", workspace_id: "existing-workspace" });
  const closed = new Promise(resolve => phone.once("close", resolve)); f.host.revoke(f.session.device.id); assert.equal(await closed, 1008);
});

test("concurrent enable/disable finishes disabled and stops every listener", async t => {
  const f = await fixture(t);
  await Promise.all([f.host.configure({ enabled: true, publicOrigin: "" }), f.host.configure({ enabled: false, publicOrigin: "" })]);
  assert.equal(f.host.status().enabled, false); assert.equal(f.host.status().listening, false);
  assert.throws(() => f.host.issuePairing());
});

test("Serve-style proxy requests get Secure cookies; forwarded headers cannot override the configured Host", async t => {
  const f = await fixture(t);
  const raw = (route, options, input) => new Promise((resolve, reject) => {
    const request = http.request(`${f.base}${route}`, options, response => { response.resume(); response.once("end", () => resolve({ status: response.statusCode, headers: response.headers })); });
    request.once("error", reject); request.end(input);
  });
  const response = await raw("/remote/pair", { method: "POST", headers: {
    host: "pc.example.ts.net", origin: "https://pc.example.ts.net", "content-type": "application/json",
  } }, JSON.stringify({ code: f.host.issuePairing().code, name: "TLS phone" }));
  assert.equal(response.status, 200);
  assert.match(response.headers["set-cookie"][0], /; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
  const denied = await raw("/remote/session", { headers: { cookie: f.cookie, host: "attacker.example", "x-forwarded-host": "pc.example.ts.net", "x-forwarded-proto": "https" } });
  assert.equal(denied.status, 403);
});

test("a role revoked after socket connection cannot send another command", async t => {
  const f = await fixture(t);
  const phone = new WebSocket(`${f.base.replace("http:", "ws:")}/remote/api/sessions/s1/conversation`, ["my-mate-remote", `csrf.${f.session.csrf}`], { headers: { cookie: f.cookie, origin: f.base } });
  await new Promise((resolve, reject) => { phone.once("open", resolve); phone.once("error", reject); });
  f.setPermissions([]);
  const closed = new Promise(resolve => phone.once("close", resolve));
  phone.send(JSON.stringify({ type: "conversation.send", request_id: "role-revoked", content: "Do not run" }));
  assert.equal(await closed, 1008); assert.equal(f.commands.length, 0);
});
