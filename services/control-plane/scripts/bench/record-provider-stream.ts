import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareLiveDataDir } from "./live-setup.js";
import { createProviderStreamRecorder, createProviderStreamReplay } from "./provider-stream-replay.js";

assert.ok(process.argv.includes("--allow-live"), "Pass --allow-live to spend provider quota on the synthetic fixture.");
assert.ok(process.env.MY_MATE_PROVIDER_SECRET_KEY || process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV,
  "The existing provider credential must be available through the live benchmark configuration.");
const root = path.resolve(import.meta.dirname, "../../../..");
const temporaryRoot = fs.realpathSync(os.tmpdir());
const dataDir = fs.mkdtempSync(path.join(temporaryRoot, "my-mate-provider-recording-"));
const resultDir = path.join(root, "output", "provider-flow-recordings");
const prompt = "Exercise a synthetic tool call. Use system_clock_read exactly once. After receiving its result, return the literal REPLAY_CLOCK_CHECKED and no clock values.";

try {
  const selected = prepareLiveDataDir(dataDir, root);
  process.env.MY_MATE_DATA_DIR = dataDir;
  process.env.MY_MATE_STORAGE_BACKEND = "file-json";
  const { overrideDataDir } = await import("../../src/config.js");
  overrideDataDir(dataDir);
  const { createJsonStorageBackend, setJsonStorageBackend } = await import("../../src/storage-backend.js");
  setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
  const { getProviderConnection, hasVerifiedProviderModel } = await import("../../src/provider-connection-store.js");
  const connection = getProviderConnection(selected.connectionId);
  assert.equal(connection?.protocol, "openai-compatible", "The initial cassette format requires a Chat Completions connection.");
  const model = process.env.MY_MATE_LIVE_PROVIDER_MODEL?.trim() || selected.model;
  assert.ok(connection && hasVerifiedProviderModel(connection, model), "The selected provider model is not verified.");
  const { getManagedProviderCredential } = await import("../../src/provider-secret-store.js");
  const credentialEnv = process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV?.trim();
  const primaryCredential = credentialEnv ? process.env[credentialEnv] : getManagedProviderCredential(selected.connectionId);
  assert.ok(primaryCredential, "The selected provider credential is unavailable.");
  const { providerFetch } = await import("../../src/provider-fetch.js");
  const recording = createProviderStreamRecorder(providerFetch,
    [primaryCredential, os.homedir(), process.env.MY_MATE_PROVIDER_SECRET_KEY || "", dataDir]);
  const { createSession } = await import("../../src/session-store.js");
  const { createSessionMessage, listSessionMessages } = await import("../../src/session-message-store.js");
  const { streamProviderConversationReply } = await import("../../src/conversation-provider.js");
  const session = createSession({ provider_connection_id: selected.connectionId, model, title: "Synthetic stream recording" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: prompt } });
  const reply = await streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    toolsEnabled: true, allowedToolNames: ["system_clock_read"], requiredToolName: "system_clock_read", memoryRecall: false, skillActivation: false,
    maxToolRounds: 3, maxOutputTokens: 256, onDelta: () => {}, fetchImpl: recording.fetchImpl });
  assert.equal(reply.text, "REPLAY_CLOCK_CHECKED");
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  const cassette = await recording.cassette();
  createProviderStreamReplay(cassette);
  fs.mkdirSync(resultDir, { recursive: true });
  const target = path.join(resultDir, `${new Date().toISOString().replace(/[:.]/gu, "-")}-clock.sse.json`);
  fs.writeFileSync(target, `${JSON.stringify(cassette, null, 2)}\n`, { flag: "wx" });
  console.log(`${cassette.rounds.length} recorded rounds in ${target}`);
} finally {
  const resolved = path.resolve(dataDir);
  assert.equal(path.dirname(resolved), temporaryRoot);
  assert.ok(path.basename(resolved).startsWith("my-mate-provider-recording-"));
  fs.rmSync(resolved, { recursive: true, force: true });
}
