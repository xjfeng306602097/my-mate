const fs = require("node:fs");
const path = require("node:path");
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");

const hash = (value) => createHash("sha256").update(value).digest("hex");
function equal(left, right) {
  const a = Buffer.from(String(left || "")), b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

class RemoteDeviceStore {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.pairing = null;
    this.csrfSecret = randomBytes(32);
    this.state = { version: 1, enabled: false, publicOrigin: "", devices: [] };
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.devices)) throw new Error("Unsupported remote access configuration.");
      this.state = saved;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }

  issuePairing(credential = "") {
    const code = randomBytes(6).toString("hex").toUpperCase();
    this.pairing = { digest: hash(code), credentialHash: hash(credential), expiresAt: this.now() + 5 * 60_000, attempts: 0 };
    return { code, expiresAt: new Date(this.pairing.expiresAt).toISOString() };
  }

  pair(code, name, identity, credential) {
    const pairing = this.pairing;
    if (!pairing || pairing.expiresAt <= this.now() || pairing.attempts >= 5 || !equal(pairing.credentialHash, hash(credential))) throw Object.assign(new Error("配对码已失效，请在电脑端重新生成。"), { status: 401 });
    pairing.attempts += 1;
    if (!equal(pairing.digest, hash(String(code || "").replace(/[\s-]/g, "").toUpperCase()))) throw Object.assign(new Error("配对码不正确。"), { status: 401 });
    const paired = this.enroll(name, identity, credential);
    this.pairing = null;
    return paired;
  }

  enroll(name, identity, credential) {
    const active = this.state.devices.filter(device => !device.revokedAt && Date.parse(device.expiresAt) > this.now());
    if (active.length >= 12) throw Object.assign(new Error("请先在电脑端移除不用的设备。"), { status: 409 });
    const token = randomBytes(32).toString("base64url");
    const device = {
      id: randomUUID(), name: String(name || "手机").trim().slice(0, 80) || "手机",
      tokenHash: hash(token), credentialHash: hash(credential),
      principalId: identity.principal.principal_id, workspaceId: identity.selected_workspace.workspace_id,
      createdAt: new Date(this.now()).toISOString(), expiresAt: new Date(this.now() + 30 * 24 * 60 * 60_000).toISOString(), revokedAt: null,
    };
    this.state.devices = [...active, device];
    this.save();
    return { token, device };
  }

  authenticate(token, credential) {
    if (!this.state.enabled || typeof token !== "string" || token.length > 200) return null;
    const digest = hash(token);
    return this.state.devices.find(device => !device.revokedAt && Date.parse(device.expiresAt) > this.now() &&
      equal(device.tokenHash, digest) && equal(device.credentialHash, hash(credential))) || null;
  }

  csrf(device) { return createHmac("sha256", this.csrfSecret).update(device.tokenHash).digest("base64url"); }

  revoke(id) {
    const device = this.state.devices.find(item => item.id === id);
    if (device) { device.revokedAt = new Date(this.now()).toISOString(); this.save(); }
  }

  publicDevices() {
    return this.state.devices.map(({ id, name, createdAt, expiresAt, revokedAt }) => ({ id, name, createdAt, expiresAt, revokedAt }));
  }
}

module.exports = { RemoteDeviceStore, equal };
