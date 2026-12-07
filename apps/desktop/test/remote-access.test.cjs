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

test("public QR distinguishes a network failure from a gateway error and a mismatched endpoint", async t => {
  const host = new RemoteAccessHost({ storeFile: path.join(temp(t), "devices.json") });
  host.store.state.enabled = true;
  host.store.state.publicOrigin = "https://phone.example.com";
  host.server = { listening: true, address: () => ({ port: 39863 }) };
  host.options.publicFetch = async () => { throw new TypeError("TLS attempt timed out"); };
  await assert.rejects(host.issueHttpsPairing(), /无法访问公网 HTTPS/u);
  host.options.publicFetch = async () => new Response("gateway unavailable", { status: 502 });
  await assert.rejects(host.issueHttpsPairing(), /HTTP 502/u);
  host.options.publicFetch = async () => new Response(null, { status: 204, headers: { "x-my-mate-pairing-check": "wrong-instance" } });
  await assert.rejects(host.issueHttpsPairing(), /未连到本机/u);
  assert.equal(host.httpsInvitation.current, null);
  host.options.publicFetch = async url => {
    assert.equal(new URL(url).pathname, host.httpsProbe.path);
    return new Response(null, { status: 204, headers: { "x-my-mate-pairing-check": host.httpsProbe.proof } });
  };
  assert.match((await host.issueHttpsPairing()).text, /^https:\/\/phone\.example\.com\/#mymate-pair-[A-Za-z0-9_-]{43}$/u);
});

async function fixture(t, options = {}) {
  let permissions = ["gate.resolve", "mission.edit"];
  const requests = [];
  const gateway = http.createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    if (req.url.endsWith("/artifacts/file/download")) {
      res.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=remote-check.txt" });
      res.end("remote artifact\n");
      return;
    }
    res.setHeader("content-type", "application/json");
    const payload = req.url === "/api/auth/me" ? { ...identity, permissions } :
      req.url.endsWith("/state") ? { provider_connection_id: "fixture-provider", model: "fixture-model" } : { items: [] };
    res.end(JSON.stringify(payload));
  });
  const upstream = new WebSocket.WebSocketServer({ server: gateway });
  const commands = [];
  upstream.on("connection", socket => socket.on("message", data => { commands.push(JSON.parse(data.toString())); socket.send(JSON.stringify({ type: "conversation.idle" })); }));
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const root = temp(t);
  const host = new RemoteAccessHost({ storeFile: path.join(root, "devices.json"), port: 0,
    assetsRoot: path.resolve(__dirname, "../../studio/mobile"), gatewayBaseUrl: `http://127.0.0.1:${gateway.address().port}`,
    controlPlaneBaseUrl: `http://127.0.0.1:${gateway.address().port}`, bridgeToken: "private-bridge", getBearerToken: () => "private-gateway", ...options });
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

test("public-HTTPS QR verifies the reverse-proxy route and requires one Desktop confirmation before granting phone access", async t => {
  let answer, confirmationCount = 0, showConfirmation;
  const shown = new Promise(resolve => { showConfirmation = resolve; });
  const f = await fixture(t, { onConfirmPairing: () => {
    confirmationCount++;
    return new Promise(resolve => { answer = resolve; showConfirmation(); });
  } });
  const origin = "https://pc.example.ts.net";
  const publicHost = new URL(origin).host;
  const proxy = (route, { method = "GET", cookie, csrf, input, host = publicHost } = {}) => new Promise((resolve, reject) => {
    const headers = { host, ...(input ? { origin, "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}) };
    const request = http.request(`${f.base}${route}`, { method, headers }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.once("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.once("error", reject);
    request.end(input ? JSON.stringify(input) : undefined);
  });
  f.host.options.publicFetch = async () => new Response(null, { status: 204, headers: { "x-my-mate-pairing-check": "wrong-instance" } });
  await assert.rejects(f.host.issueHttpsPairing(), /未连到本机/u);
  f.host.options.publicFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, "error");
    const response = await proxy(url.pathname);
    return new Response(null, { status: response.status, headers: response.headers });
  };
  const invitation = await f.host.issueHttpsPairing();
  const url = new URL(invitation.text);
  assert.equal(url.origin, origin);
  assert.equal(url.search, "");
  const invite = url.hash.match(/^#mymate-pair-([A-Za-z0-9_-]{43})$/u)?.[1];
  assert.ok(invite);
  const attempt = () => proxy("/remote/pair", { method: "POST", input: { invite, name: "Wi-Fi test phone" } });
  assert.equal((await proxy("/remote/pair", { method: "POST", host: new URL(f.base).host, input: { invite } })).status, 403);
  const paired = attempt();
  await Promise.race([shown, paired.then(result => assert.fail(`pairing finished before confirmation with status ${result.status}`))]);
  assert.equal(f.host.store.publicDevices().length, 1, "the already paired fixture phone is the only authorized device");
  assert.equal((await attempt()).status, 401, "a concurrent replay cannot open a second confirmation");
  answer(true);
  const result = await paired;
  assert.equal(confirmationCount, 1);
  assert.equal(result.status, 200);
  assert.match(result.headers["set-cookie"][0], /HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/u);
  assert.equal((await attempt()).status, 401, "a successful invitation remains single-use");

  const cookie = result.headers["set-cookie"][0].split(";")[0];
  const { csrf } = JSON.parse(result.body);
  const socket = new WebSocket(`${f.base.replace("http:", "ws:")}/remote/api/sessions/s1/conversation`,
    ["my-mate-remote", `csrf.${csrf}`], { headers: { host: publicHost, origin, cookie } });
  t.after(() => socket.terminate());
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const reply = new Promise(resolve => socket.once("message", resolve));
  socket.send(JSON.stringify({ type: "conversation.send", request_id: "public-qr-turn", content: "test chat" }));
  assert.equal(JSON.parse((await reply).toString()).type, "conversation.idle");
  assert.equal(f.commands.at(-1).content, "test chat");
  const approvals = "/remote/api/sessions/s1/approvals";
  assert.equal((await proxy(approvals, { cookie })).status, 200);
  assert.equal((await proxy(`${approvals}/action-one`, { method: "POST", cookie, csrf, input: { decision: "approve" } })).status, 200);
  assert.equal(f.requests.at(-1).path, "/api/internal/desktop/remote/sessions/s1/approvals/action-one");
  const artifact = await proxy("/remote/api/sessions/s1/artifacts/file/download", { cookie });
  assert.equal(artifact.status, 200);
  assert.equal(artifact.body, "remote artifact\n");
  assert.match(artifact.headers["content-disposition"], /remote-check\.txt/u);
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
