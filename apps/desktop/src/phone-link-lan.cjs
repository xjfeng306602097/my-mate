const fs = require("node:fs");
const https = require("node:https");
const net = require("node:net");
const { networkInterfaces } = require("node:os");
const { createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } = require("node:crypto");

const LAN_PHONE_PORT = 39361;
const MAX_SIGNAL_BYTES = 96 * 1024;
const privateAddress = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/u;

function phoneLanAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, interfaces]) => (interfaces || [])
    .filter(item => !item.internal && net.isIP(item.address) === 4 && privateAddress.test(item.address))
    .map(item => ({ name, address: item.address })));
}

function createCertificate(address) {
  const forge = require("node-forge");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(publicKey);
  certificate.serialNumber = `01${randomBytes(15).toString("hex")}`;
  certificate.validity.notBefore = new Date(Date.now() - 5 * 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60_000);
  const name = [{ name: "commonName", value: "My Mate LAN" }];
  certificate.setSubject(name);
  certificate.setIssuer(name);
  certificate.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: [{ type: 7, ip: address }] },
  ]);
  certificate.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { key: privateKey, cert: forge.pki.certificateToPem(certificate) };
}

function loadCertificate(file, address, encrypt, decrypt) {
  const cache = fs.existsSync(file) ? JSON.parse(decrypt(fs.readFileSync(file))) : {};
  const cached = cache[address];
  if (cached) {
    const cert = new X509Certificate(cached.cert);
    if (cert.checkIP(address) && Date.parse(cert.validTo) > Date.now() + 24 * 60 * 60_000) return cached;
  }
  const keys = createCertificate(address);
  cache[address] = keys;
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, encrypt(JSON.stringify(cache)), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return keys;
}

async function readSignal(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_SIGNAL_BYTES) throw new Error("Signal exceeds the size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function startLanPhoneLink({ address, link, certificateFile, encrypt, decrypt, port = LAN_PHONE_PORT }) {
  if (!phoneLanAddresses().some(item => item.address === address)) throw new Error("Choose an available private IPv4 address on this computer.");
  const keys = loadCertificate(certificateFile, address, encrypt, decrypt);
  let host;
  const path = `/v1/phone/${link.identity.route}`;
  let requests = 0;
  let minute = Date.now();
  const server = https.createServer({ ...keys, minVersion: "TLSv1.2" }, (request, response) => {
    const send = (status, value) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "cache-control": "no-store", "content-type": "application/json", connection: "close" });
      response.end(JSON.stringify(value));
    };
    if (request.method !== "POST" || request.url !== path || request.headers.host !== host) return send(404, { type: "offline" });
    if (request.headers["content-type"] !== "application/json" || Number(request.headers["content-length"]) > MAX_SIGNAL_BYTES) return send(400, { type: "unavailable" });
    if (Date.now() - minute >= 60_000) { requests = 0; minute = Date.now(); }
    if (++requests > 24) return send(429, { type: "busy" });
    void readSignal(request).then(message => {
      if (response.destroyed) return;
      const attempt = randomUUID();
      if (!link.acceptOffer({ ...message, attempt, iceServers: [] }, answer => send(200, answer))) return send(400, { type: "unavailable" });
      response.once("close", () => { if (!response.writableFinished) link.closePeer(attempt); });
    }).catch(() => send(400, { type: "unavailable" }));
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 8_000;
  server.maxConnections = 24;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, resolve);
  });
  host = `${address}:${server.address().port}`;
  return {
    address,
    server,
    relay: `https://${host}`,
    pin: createHash("sha256").update(new X509Certificate(keys.cert).raw).digest("base64url"),
    close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}

module.exports = { phoneLanAddresses, startLanPhoneLink, LAN_PHONE_PORT };
