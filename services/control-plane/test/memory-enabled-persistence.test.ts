import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { DATA_DIR, MEMORY_SETTINGS_DIR } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { getMemorySettings, updateMemorySettings } from "../src/memory-settings-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isMemoryRelationalPrimaryAdapterActive } from "../src/relational/memory/primary-store.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { scheduleBackgroundMemoryReview } from "../src/memory-background-review.js";
import { listMemories } from "../src/memory-store.js";
import { resetTestRoot } from "./helpers.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";

test("an authoritative disable cancels queued retention even if its JSON mirror fails", async (context) => {
  resetTestRoot();
  const previousBackend = getJsonStorageBackend();
  const previousEnv = { MY_MATE_STORAGE_BACKEND: process.env.MY_MATE_STORAGE_BACKEND, MY_MATE_SQLITE_PATH: process.env.MY_MATE_SQLITE_PATH };
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const databasePath = path.join(DATA_DIR, "_storage", "control-plane.sqlite3");
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    const storage = createJsonStorageBackend("sqlite");
    setJsonStorageBackend(storage);
    updateMemorySettings({ enabled: true });
    runRelationalCutover({ databasePath, dataDir: DATA_DIR, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "memory-switch-test",
      runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "isolated memory switch regression" } },
    });
    const session = createSession({ title: "Queued retention", created_by: "memory-owner" });
    const message = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "I prefer all engineering reports to use Chinese with supporting verification evidence." } });
    scheduleBackgroundMemoryReview(session.session_id, { sourceMessageId: message.message_id });
    const originalWrite = storage.writeJson.bind(storage);
    const mirrorWrite = context.mock.method(storage, "writeJson", <T>(file: string, value: T) => {
      if (file === path.join(MEMORY_SETTINGS_DIR, "default.json")) throw new Error("Mirror unavailable");
      return originalWrite(file, value);
    });
    assert.throws(() => updateMemorySettings({ enabled: false }), /Mirror unavailable/u);
    assert.equal(getMemorySettings().enabled, false);
    mirrorWrite.mock.restore();
    updateMemorySettings({ enabled: true });
    context.mock.timers.tick(15_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(listMemories({ status: "active" }).length, 0);
  } finally {
    setJsonStorageBackend(previousBackend);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("an unavailable configured provider cannot prevent turning Memory off", () => {
  resetTestRoot();
  const provider = upsertProviderConnection({ connection_id: "memory-off-provider", name: "Memory provider", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages", base_url: "https://memory-off.example", models: ["test-model"], default_model: "test-model", api_key: "test-only", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "mock only", duration_ms: 1, model: "test-model" });
  updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: provider.connection_id } });
  upsertProviderConnection({ ...provider, status: "disabled" });
  assert.equal(updateMemorySettings({ enabled: false }).enabled, false);
  assert.throws(() => updateMemorySettings({ enabled: true }), /verified Provider Connection/u);
  assert.equal(getMemorySettings().enabled, false);
});
