const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { StudioCredentialVault, VAULT_FILE_NAME } = require("../src/studio-credential-vault.cjs");

function createSafeStorage(available = true) {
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

async function withVault(run) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-credential-vault-"));
  try {
    await run(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

test("StudioCredentialVault encrypts bearer data before durable persistence", async () => {
  await withVault(async (directory) => {
    const vault = new StudioCredentialVault({ userDataPath: directory, safeStorage: createSafeStorage() });
    const written = await vault.write(" bearer-token ");
    assert.deepEqual(written, { token: "bearer-token", storage: "encrypted" });

    const durable = await fs.promises.readFile(path.join(directory, VAULT_FILE_NAME), "utf8");
    assert.doesNotMatch(durable, /bearer-token/u);
    assert.match(durable, /encrypted_token/u);
    assert.deepEqual(await vault.read(), { token: "bearer-token", storage: "encrypted" });
  });
});

test("StudioCredentialVault does not write plaintext when OS encryption is unavailable", async () => {
  await withVault(async (directory) => {
    const vault = new StudioCredentialVault({ userDataPath: directory, safeStorage: createSafeStorage(false) });
    assert.deepEqual(await vault.read(), { token: "", storage: "unavailable" });
    await assert.rejects(() => vault.write("do-not-persist"), /Encrypted credential storage is unavailable/u);
    await assert.rejects(() => fs.promises.access(path.join(directory, VAULT_FILE_NAME)));
  });
});

test("StudioCredentialVault rejects Electron's basic_text backend", async () => {
  await withVault(async (directory) => {
    const safeStorage = { ...createSafeStorage(), getSelectedStorageBackend: () => "basic_text" };
    const vault = new StudioCredentialVault({ userDataPath: directory, safeStorage });
    assert.deepEqual(await vault.read(), { token: "", storage: "unavailable" });
    await assert.rejects(() => vault.write("do-not-persist"), /Encrypted credential storage is unavailable/u);
  });
});

test("StudioCredentialVault clears the encrypted file when the token is removed", async () => {
  await withVault(async (directory) => {
    const vault = new StudioCredentialVault({ userDataPath: directory, safeStorage: createSafeStorage() });
    await vault.write("bearer-token");
    assert.deepEqual(await vault.write(""), { token: "", storage: "encrypted" });
    assert.deepEqual(await vault.read(), { token: "", storage: "encrypted" });
  });
});
