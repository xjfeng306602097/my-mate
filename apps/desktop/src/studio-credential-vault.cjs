const fs = require("node:fs");
const path = require("node:path");

const VAULT_FILE_NAME = "studio-bearer-token.json";
const VAULT_VERSION = 1;
const MAX_TOKEN_LENGTH = 16_384;

/**
 * Stores the Studio's Control Plane bearer token outside the renderer. The
 * payload is encrypted by Electron safeStorage before it ever reaches disk.
 */
class StudioCredentialVault {
  constructor({ userDataPath, safeStorage, fsModule = fs }) {
    if (!userDataPath) throw new Error("Studio credential vault requires userDataPath.");
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;
    this.fs = fsModule;
  }

  filePath() {
    return path.join(this.userDataPath, VAULT_FILE_NAME);
  }

  isAvailable() {
    const backend = typeof this.safeStorage?.getSelectedStorageBackend === "function"
      ? this.safeStorage.getSelectedStorageBackend()
      : null;
    return Boolean(
      this.safeStorage
      && typeof this.safeStorage.isEncryptionAvailable === "function"
      && this.safeStorage.isEncryptionAvailable()
      // Electron can fall back to basic_text on Linux. That is not encrypted.
      && backend !== "basic_text"
      && typeof this.safeStorage.encryptString === "function"
      && typeof this.safeStorage.decryptString === "function",
    );
  }

  unavailableResult() {
    return { token: "", storage: "unavailable" };
  }

  async read() {
    if (!this.isAvailable()) return this.unavailableResult();
    let parsed;
    try {
      parsed = JSON.parse(await this.fs.promises.readFile(this.filePath(), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { token: "", storage: "encrypted" };
      throw new Error("Studio credential vault could not be read.");
    }
    if (parsed?.version !== VAULT_VERSION || typeof parsed?.encrypted_token !== "string") {
      throw new Error("Studio credential vault format is invalid.");
    }
    try {
      return {
        token: this.safeStorage.decryptString(Buffer.from(parsed.encrypted_token, "base64")),
        storage: "encrypted",
      };
    } catch {
      throw new Error("Studio credential vault could not be decrypted for this desktop user.");
    }
  }

  async write(token) {
    if (!this.isAvailable()) throw new Error("Encrypted credential storage is unavailable on this Desktop host.");
    const normalized = typeof token === "string" ? token.trim() : "";
    if (!normalized) {
      await this.clear();
      return { token: "", storage: "encrypted" };
    }
    if (normalized.length > MAX_TOKEN_LENGTH) throw new Error("Studio bearer token is too long.");
    const encryptedToken = this.safeStorage.encryptString(normalized).toString("base64");
    const target = this.filePath();
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await this.fs.promises.mkdir(this.userDataPath, { recursive: true, mode: 0o700 });
    await this.fs.promises.writeFile(
      temporary,
      JSON.stringify({ version: VAULT_VERSION, encrypted_token: encryptedToken }),
      { encoding: "utf8", mode: 0o600 },
    );
    await this.fs.promises.rename(temporary, target);
    return { token: normalized, storage: "encrypted" };
  }

  async clear() {
    try {
      await this.fs.promises.unlink(this.filePath());
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error("Studio credential vault could not be cleared.");
    }
    return { token: "", storage: this.isAvailable() ? "encrypted" : "unavailable" };
  }
}

module.exports = { StudioCredentialVault, VAULT_FILE_NAME, VAULT_VERSION, MAX_TOKEN_LENGTH };
