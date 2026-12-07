const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { duplexPair } = require("node:stream");
const { createHash, createPublicKey, randomUUID, verify, X509Certificate } = require("node:crypto");
const { DesktopPhoneLink } = require("../src/phone-link.cjs");
const { loadIdentity } = require("../src/phone-link-auth.cjs");
const { phoneLanAddresses, startLanPhoneLink } = require("../src/phone-link-lan.cjs");

test("same-network pairing exposes only the signed offer route and advertises the matching TLS fingerprint", async t => {
  const interfaces = phoneLanAddresses();
  const address = (interfaces.find(item => /wi-fi|wlan/i.test(item.name)) || interfaces[0])?.address;
  if (!address) return t.skip("No private IPv4 interface is available");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-lan-"));
  const identityFile = path.join(data, "identity.bin");
  const certificateFile = path.join(data, "certificate.bin");
  const encrypt = value => Buffer.from(value);
  const decrypt = bytes => bytes.toString();
  const identity = loadIdentity(identityFile, encrypt, decrypt);
  const remote = { status: () => ({ enabled: true }), credential: () => "fixture" };
  const link = new DesktopPhoneLink({ remote, identity, confirm: () => false,
    emit: message => {
      if (message.type === "offer") link.answer(message.attempt, "a=fingerprint:sha-256 AA:BB\r\n");
    } });
  let lan;
  t.after(async () => {
    link.stop();
    await lan?.close();
    fs.unlinkSync(identityFile);
    if (fs.existsSync(certificateFile)) fs.unlinkSync(certificateFile);
    fs.rmdirSync(data);
  });
  link.start();
  lan = await startLanPhoneLink({ address, link, certificateFile, encrypt, decrypt, port: 0 });
  const advertised = link.issue(lan);
  const qr = JSON.parse(Buffer.from(advertised.text.slice("mymate-phone:".length), "base64url"));
  assert.equal(qr.relay, lan.relay);
  assert.equal(qr.pin, lan.pin);
  const { cert } = JSON.parse(fs.readFileSync(certificateFile))[address];
  const certificate = new X509Certificate(cert);
  assert.equal(certificate.checkIP(address), address);
  assert.equal(createHash("sha256").update(certificate.raw).digest("base64url"), qr.pin);

  const post = (route, body, ca) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    // A socket pair exercises real TLS and HTTP independent of host network filtering.
    const request = https.request(`${qr.relay}${route}`, { method: "POST", ca, timeout: 4_000,
      createConnection() {
        const [client, server] = duplexPair();
        lan.server.emit("connection", server);
        return tls.connect({ host: address, ca, socket: client });
      },
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    request.on("timeout", () => request.destroy(new Error("Signaling timed out")));
    request.on("error", reject);
    request.end(payload);
  });
  const offer = { type: "offer", nonce: randomUUID(), sdp: "v=0\r\n" };
  await assert.rejects(post(`/v1/phone/${qr.route}`, offer), error =>
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(error.code));
  assert.equal((await post("/v1/phone/other", offer, cert)).status, 404);
  assert.equal((await post(`/v1/phone/${qr.route}`, { ...offer, nonce: "invalid" }, cert)).status, 400);
  const answer = await post(`/v1/phone/${qr.route}`, offer, cert);
  assert.equal(answer.body.type, "answer");
  const publicKey = createPublicKey({ key: Buffer.from(qr.key, "base64url"), type: "spki", format: "der" });
  const offerHash = createHash("sha256").update(offer.sdp).digest("base64url");
  const signed = Buffer.from(JSON.stringify(["my-mate-phone-link-v1", qr.route, offer.nonce, offerHash, answer.body.sdp]));
  assert.ok(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(answer.body.signature, "base64url")));
  assert.equal(answer.status, 200);
});
