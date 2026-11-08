const assert = require("node:assert/strict");
const test = require("node:test");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { WebSocket } = require("ws");
const { createSignalServer, routeFor } = require("./signal.cjs");

const secret = () => randomBytes(32).toString("base64url");

function connect(url, headers) {
  const ws = new WebSocket(url, { headers });
  const queue = [];
  let waiting;
  ws.on("message", raw => {
    const message = JSON.parse(raw);
    if (waiting) { const resolve = waiting; waiting = null; resolve(message); }
    else queue.push(message);
  });
  ws.on("error", () => {});
  return { ws, next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => { waiting = resolve; }) };
}

test("signal only joins an enrolled host and issues expiring TURN credentials for active routes", { timeout: 3000 }, async t => {
  const enrollmentKey = secret(), turnSecret = secret(), hostKey = secret();
  const signal = createSignalServer({ enrollmentKey, turnSecret, turnUrls: ["turns:turn.example.test:443?transport=tcp"] });
  await new Promise(resolve => signal.server.listen(0, "127.0.0.1", resolve));
  t.after(() => signal.close());
  const base = `ws://127.0.0.1:${signal.server.address().port}`;
  const denied = connect(`${base}/v1/host`, { "x-my-mate-host-key": hostKey });
  assert.equal(await new Promise(resolve => denied.ws.once("unexpected-response", (_req, res) => { res.resume(); denied.ws.terminate(); resolve(res.statusCode); })), 401);
  const offline = connect(`${base}/v1/phone/${routeFor(hostKey)}`);
  assert.deepEqual(await offline.next(), { type: "offline" });
  const desktop = connect(`${base}/v1/host`, { authorization: `Bearer ${enrollmentKey}`, "x-my-mate-host-key": hostKey });
  assert.deepEqual(await desktop.next(), { type: "ready" });
  const phone = connect(`${base}/v1/phone/${routeFor(hostKey)}`);
  const ice = await phone.next();
  assert.equal(ice.type, "ice");
  const [{ username, credential }] = ice.iceServers;
  assert.ok(Number(username.split(":")[0]) > Math.floor(Date.now() / 1000));
  assert.equal(credential, createHmac("sha1", turnSecret).update(username).digest("base64"));
  const nonce = randomUUID();
  phone.ws.send(JSON.stringify({ type: "offer", nonce, sdp: "fixture-offer", token: "must-not-be-forwarded" }));
  const offer = await desktop.next();
  assert.equal(offer.nonce, nonce);
  assert.equal(offer.sdp, "fixture-offer");
  assert.equal(offer.token, undefined);
  const signature = Buffer.alloc(64).toString("base64url");
  desktop.ws.send(JSON.stringify({ type: "answer", attempt: offer.attempt, sdp: "fixture-answer", signature, cookie: "must-not-be-forwarded" }));
  assert.deepEqual(await phone.next(), { type: "answer", sdp: "fixture-answer", signature });
});
