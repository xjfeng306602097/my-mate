const fs = require("node:fs");
const path = require("node:path");
const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } = require("node:crypto");
const { equal } = require("./remote-device-store.cjs");

const digest = data => createHash("sha256").update(data).digest("base64url");
const randomSecret = () => randomBytes(32).toString("base64url");
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

function signalingOrigin(value, localTest = false) {
  const url = new URL(value);
  if ((url.protocol !== "wss:" && !(localTest && url.protocol === "ws:" && url.hostname === "127.0.0.1"))
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("The signaling address must be a WSS origin.");
  return url.origin;
}

function loadIdentity(file, encrypt, decrypt) {
  let saved;
  if (fs.existsSync(file)) saved = JSON.parse(decrypt(fs.readFileSync(file)));
  else {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    saved = { hostKey: randomSecret(), key: privateKey.export({ type: "pkcs8", format: "pem" }) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, encrypt(JSON.stringify(saved)), { flag: "wx", mode: 0o600 });
  }
  if (!tokenPattern.test(saved.hostKey)) throw new Error("Invalid phone-link identity.");
  const privateKey = createPrivateKey(saved.key);
  if (privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Invalid phone-link signing key.");
  return { hostKey: saved.hostKey, route: digest(saved.hostKey), privateKey,
    publicKey: createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64url") };
}

function signedAnswer(identity, { nonce, sdp: offer }, answer) {
  const bytes = JSON.stringify(["my-mate-phone-link-v1", identity.route, nonce, digest(offer), answer]);
  return sign("sha256", bytes, { key: identity.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

class PhoneInvitation {
  constructor(now = Date.now) { this.now = now; this.current = null; }

  issue(credential) {
    const secret = randomSecret();
    const expiresAt = this.now() + 5 * 60_000;
    this.current = { hash: digest(secret), credential: digest(credential), expiresAt };
    return { secret, expiresAt };
  }

  claim(secret, credential) {
    const current = this.current;
    if (!current || current.claimed || current.expiresAt <= this.now() || typeof secret !== "string"
        || !tokenPattern.test(secret) || !equal(current.hash, digest(secret)) || !equal(current.credential, digest(credential))) return null;
    current.claimed = true;
    return current;
  }

  consume(claim, credential) {
    if (this.current !== claim || !claim?.claimed || claim.expiresAt <= this.now() || !equal(claim.credential, digest(credential))) return false;
    this.clear();
    return true;
  }

  clear() { this.current = null; }
}

module.exports = { loadIdentity, signedAnswer, signalingOrigin, PhoneInvitation, tokenPattern };
