import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PROVIDER_SECRETS_DIR } from "../src/config.js";
import {
  getManagedProviderCredential,
  hasManagedProviderCredential,
  setManagedProviderCredential,
} from "../src/provider-secret-store.js";
import { resetTestRoot } from "./helpers.js";

test("managed Provider credentials are encrypted at rest and never serialized as plaintext", () => {
  resetTestRoot();
  const previousKey = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  process.env.MY_MATE_PROVIDER_SECRET_KEY = "provider-secret-test-master-key-with-32-characters";
  const secret = "managed-provider-secret-value";
  try {
    setManagedProviderCredential({
      connectionId: "managed-test",
      workspaceId: "default",
      apiKey: secret,
    });

    const stored = fs.readFileSync(path.join(PROVIDER_SECRETS_DIR, "managed-test.json"), "utf8");
    assert.equal(stored.includes(secret), false);
    assert.match(stored, /"algorithm": "aes-256-gcm"/);
    assert.equal(hasManagedProviderCredential("managed-test"), true);
    assert.equal(getManagedProviderCredential("managed-test"), secret);
  } finally {
    if (previousKey === undefined) delete process.env.MY_MATE_PROVIDER_SECRET_KEY;
    else process.env.MY_MATE_PROVIDER_SECRET_KEY = previousKey;
  }
});

test("managed Provider credentials require a configured, sufficiently strong master key", () => {
  resetTestRoot();
  const previousKey = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  try {
    delete process.env.MY_MATE_PROVIDER_SECRET_KEY;
    assert.throws(
      () => setManagedProviderCredential({ connectionId: "missing-key", workspaceId: "default", apiKey: "provider-api-key" }),
      /MY_MATE_PROVIDER_SECRET_KEY is required/u,
    );
    process.env.MY_MATE_PROVIDER_SECRET_KEY = "too-short";
    assert.throws(
      () => setManagedProviderCredential({ connectionId: "short-key", workspaceId: "default", apiKey: "provider-api-key" }),
      /32-byte base64\/hex key or at least 32 characters/u,
    );
  } finally {
    if (previousKey === undefined) delete process.env.MY_MATE_PROVIDER_SECRET_KEY;
    else process.env.MY_MATE_PROVIDER_SECRET_KEY = previousKey;
  }
});
