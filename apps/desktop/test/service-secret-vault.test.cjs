const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ServiceSecretVault, VAULT_FILE_NAME } = require("../src/service-secret-vault.cjs");

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`encrypted:${value}`, "utf8"),
    decryptString: (value) => {
      const serialized = value.toString("utf8");
      if (!serialized.startsWith("encrypted:")) throw new Error("not encrypted");
      return serialized.slice("encrypted:".length);
    },
  };
}

test("ServiceSecretVault keeps the control-plane master key outside the runtime data directory", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-service-secret-"));
  try {
    const vault = new ServiceSecretVault({ userDataPath: directory, safeStorage: fakeSafeStorage() });
    const first = await vault.readOrCreate();
    const durable = await fs.promises.readFile(path.join(directory, VAULT_FILE_NAME), "utf8");
    assert.equal(Buffer.from(first, "base64").length, 32);
    assert.doesNotMatch(durable, new RegExp(first.replace(/[+\\/]/gu, "\\$&")));
    assert.equal(await vault.readOrCreate(), first);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test("ServiceSecretVault refuses Electron's plaintext-safeStorage fallback", async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-service-secret-"));
  try {
    const safeStorage = { ...fakeSafeStorage(), getSelectedStorageBackend: () => "basic_text" };
    const vault = new ServiceSecretVault({ userDataPath: directory, safeStorage });
    await assert.rejects(() => vault.readOrCreate(), /Encrypted service credential storage is unavailable/u);
    await assert.rejects(() => fs.promises.access(path.join(directory, VAULT_FILE_NAME)));
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});
