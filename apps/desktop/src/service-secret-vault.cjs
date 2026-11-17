const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

const VAULT_FILE_NAME = "control-plane-provider-key.json";
const VAULT_VERSION = 1;

function safeStorageAvailable(safeStorage) {
  const backend = typeof safeStorage?.getSelectedStorageBackend === "function"
    ? safeStorage.getSelectedStorageBackend()
    : null;
  return Boolean(
    safeStorage
    && typeof safeStorage.isEncryptionAvailable === "function"
    && safeStorage.isEncryptionAvailable()
    && backend !== "basic_text"
    && typeof safeStorage.encryptString === "function"
    && typeof safeStorage.decryptString === "function",
  );
}

// The control-plane's credential ciphertext lives in its data directory.  Its
// master key must not.  Desktop persists the key under the OS credential
// backend and passes it only to the local control-plane child process.
class ServiceSecretVault {
  constructor({ userDataPath, safeStorage, fsModule = fs }) {
    if (!userDataPath) throw new Error("Service secret vault requires userDataPath.");
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;
    this.fs = fsModule;
  }

  filePath() {
    return path.join(this.userDataPath, VAULT_FILE_NAME);
  }

  isAvailable() {
    return safeStorageAvailable(this.safeStorage);
  }

  async readExisting() {
    if (!this.isAvailable()) throw new Error("Encrypted service credential storage is unavailable on this Desktop host.");
    const parsed = JSON.parse(await this.fs.promises.readFile(this.filePath(), "utf8"));
    if (parsed?.version !== VAULT_VERSION || typeof parsed?.encrypted_secret !== "string") {
      throw new Error("Service secret vault format is invalid.");
    }
    const secret = this.safeStorage.decryptString(Buffer.from(parsed.encrypted_secret, "base64"));
    if (!secret || Buffer.from(secret, "base64").length !== 32) throw new Error("Service secret vault contains an invalid key.");
    return secret;
  }

  async readOrCreate() {
    if (!this.isAvailable()) {
      throw new Error("Encrypted service credential storage is unavailable on this Desktop host.");
    }
    try {
      return await this.readExisting();
    } catch (error) {
      if (error?.code && error.code !== "ENOENT") throw error;
      if (!error?.code && !String(error?.message || "").includes("ENOENT")) throw error;
    }

    const secret = randomBytes(32).toString("base64");
    const encrypted = this.safeStorage.encryptString(secret).toString("base64");
    const target = this.filePath();
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await this.fs.promises.mkdir(this.userDataPath, { recursive: true, mode: 0o700 });
    await this.fs.promises.writeFile(
      temporary,
      `${JSON.stringify({ version: VAULT_VERSION, encrypted_secret: encrypted })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await this.fs.promises.rename(temporary, target);
    return secret;
  }
}

module.exports = { ServiceSecretVault, VAULT_FILE_NAME };
