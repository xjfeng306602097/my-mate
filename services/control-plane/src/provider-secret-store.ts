import crypto from "node:crypto";
import path from "node:path";
import { PROVIDER_SECRETS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { nowIso } from "./utils.js";
import { deletePrimaryProviderSecretEnvelope, readPrimaryProviderSecretEnvelope, writePrimaryProviderSecretEnvelope } from "./relational/registry/primary-store.js";

export interface EncryptedProviderSecretRecord {
  schema_version: 1;
  connection_id: string;
  workspace_id: string;
  algorithm: "aes-256-gcm";
  iv: string;
  auth_tag: string;
  ciphertext: string;
  updated_at: string;
}

type StoredProviderSecretRecord = Omit<EncryptedProviderSecretRecord, "schema_version"> & {
  // The relational envelope stores the schema in the registry migration, so
  // older relational rows do not carry the JSON-only schema_version field.
  schema_version?: 1;
};

export type ManagedProviderCredentialStatus = "configured" | "missing" | "unavailable";

const MINIMUM_MASTER_KEY_LENGTH = 32;

function secretPath(connectionId: string): string {
  return path.join(PROVIDER_SECRETS_DIR, `${connectionId}.json`);
}

function decodeConfiguredKey(value: string): Buffer {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("MY_MATE_PROVIDER_SECRET_KEY must not be empty.");
  if (/^[a-f0-9]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // Fall through to the explicitly length-checked passphrase format.
  }
  if (trimmed.length < MINIMUM_MASTER_KEY_LENGTH) {
    throw new Error(
      `MY_MATE_PROVIDER_SECRET_KEY must be a 32-byte base64/hex key or at least ${MINIMUM_MASTER_KEY_LENGTH} characters.`,
    );
  }
  return crypto.createHash("sha256").update(trimmed, "utf8").digest();
}

function masterKey(): Buffer {
  const configured = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  if (!configured?.trim()) {
    throw new Error(
      "MY_MATE_PROVIDER_SECRET_KEY is required for managed Provider credentials. " +
      "My Mate Desktop supplies it from Electron safeStorage; server deployments must configure it explicitly.",
    );
  }
  return decodeConfiguredKey(configured);
}

function additionalData(connectionId: string, workspaceId: string): Buffer {
  return Buffer.from(`my-mate:provider:${workspaceId}:${connectionId}`, "utf8");
}

function readStoredProviderSecret(
  connectionId: string,
): StoredProviderSecretRecord | null {
  // Once the registry has cut over, a null relational result is authoritative:
  // do not silently fall back to a legacy JSON envelope that may have been
  // written with a different master key.
  const relational = readPrimaryProviderSecretEnvelope(connectionId);
  if (relational !== undefined) return relational;
  const file = secretPath(connectionId);
  const storage = getJsonStorageBackend();
  if (!storage.exists(file)) return null;
  try {
    return storage.readJson<StoredProviderSecretRecord>(file);
  } catch {
    return null;
  }
}

export function createManagedProviderCredentialEnvelope(input: {
  connectionId: string;
  workspaceId: string;
  apiKey: string;
}): EncryptedProviderSecretRecord {
  const apiKey = input.apiKey.trim();
  if (apiKey.length < 8 || apiKey.length > 32768 || /[\r\n\0]/.test(apiKey)) {
    throw new Error("API key must be 8-32768 characters and cannot contain line breaks.");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  cipher.setAAD(additionalData(input.connectionId, input.workspaceId));
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const record: EncryptedProviderSecretRecord = {
    schema_version: 1,
    connection_id: input.connectionId,
    workspace_id: input.workspaceId,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    auth_tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    updated_at: nowIso(),
  };
  return record;
}

export function writeManagedProviderCredentialCompatibilityEnvelope(record: EncryptedProviderSecretRecord): void {
  getJsonStorageBackend().writeJson(secretPath(record.connection_id), record);
}

export function setManagedProviderCredential(input: {
  connectionId: string;
  workspaceId: string;
  apiKey: string;
}): void {
  const record = createManagedProviderCredentialEnvelope(input);
  // In relational-primary mode the encrypted envelope is authoritative. The
  // compatibility mirror remains encrypted and is deliberately never read as
  // a fallback once the primary adapter is active.
  writePrimaryProviderSecretEnvelope(record);
  writeManagedProviderCredentialCompatibilityEnvelope(record);
}

export function getManagedProviderCredential(connectionId: string): string | null {
  const record = readStoredProviderSecret(connectionId);
  if (!record || (record.schema_version !== undefined && record.schema_version !== 1) || record.connection_id !== connectionId || record.algorithm !== "aes-256-gcm") return null;
  return decrypt(record);
}

/**
 * Distinguishes an absent credential from a persisted envelope that cannot be
 * decrypted with the current Desktop/server master key. The latter is common
 * after a Desktop safeStorage migration and must prompt re-entry rather than
 * being reported as if the user never configured a key.
 */
export function managedProviderCredentialStatus(connectionId: string): ManagedProviderCredentialStatus {
  const record = readStoredProviderSecret(connectionId);
  if (!record) return "missing";
  if ((record.schema_version !== undefined && record.schema_version !== 1) || record.connection_id !== connectionId || record.algorithm !== "aes-256-gcm") {
    return "unavailable";
  }
  return decrypt(record) ? "configured" : "unavailable";
}

function decrypt(record: Omit<EncryptedProviderSecretRecord, "schema_version">): string | null {
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      masterKey(),
      Buffer.from(record.iv, "base64"),
    );
    decipher.setAAD(additionalData(record.connection_id, record.workspace_id));
    decipher.setAuthTag(Buffer.from(record.auth_tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

export function hasManagedProviderCredential(connectionId: string): boolean {
  return !!getManagedProviderCredential(connectionId);
}

export function deleteManagedProviderCredential(connectionId: string): boolean {
  const relational = deletePrimaryProviderSecretEnvelope(connectionId);
  if (relational !== undefined) {
    const file = secretPath(connectionId);
    if (getJsonStorageBackend().exists(file)) getJsonStorageBackend().removeJson(file);
    return relational;
  }
  const file = secretPath(connectionId);
  const storage = getJsonStorageBackend();
  if (!storage.exists(file)) return false;
  storage.removeJson(file);
  return true;
}
