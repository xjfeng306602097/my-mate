import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const sourceDb = path.resolve(process.env.MY_MATE_LIVE_PROVIDER_SOURCE_DB || path.join(repoRoot, "services", "control-plane", "data", "_storage", "control-plane.sqlite3"));
assert.ok(fs.existsSync(sourceDb), "Configured live Provider source database does not exist.");
const connectionId = String(process.env.MY_MATE_LIVE_PROVIDER_CONNECTION_ID || "deepseek").trim();
assert.ok(["deepseek", "quya-api"].includes(connectionId), "Only approved short live providers may be selected.");
const outputRoot = path.join(repoRoot, "output", "harness-closure-20260922", "live-provider", `${connectionId}-${Date.now()}`);
const dataRoot = path.join(outputRoot, "data");
fs.mkdirSync(path.join(dataRoot, "provider-connections"), { recursive: true });
fs.mkdirSync(path.join(dataRoot, "provider-secrets"), { recursive: true });
const db = new DatabaseSync(sourceDb, { readOnly: true });
try {
  for (const parentPath of ["provider-connections", "provider-secrets"]) {
    const row = db.prepare("SELECT json_text FROM json_records WHERE parent_path = ? AND name = ?").get(parentPath, `${connectionId}.json`) as { json_text?: string } | undefined;
    assert.ok(row?.json_text, `Missing persisted ${parentPath} record for approved Provider.`);
    const record = JSON.parse(row.json_text) as Record<string, unknown>;
    if (parentPath === "provider-connections") {
      assert.equal(record.status, "active");
      assert.equal((record.verification as Record<string, unknown> | undefined)?.status, "verified");
      record.max_input_tokens = 4096;
      record.max_output_tokens = 1024;
      record.max_tool_rounds = 2;
      record.max_continuation_rounds = 0;
    }
    fs.writeFileSync(path.join(dataRoot, parentPath, `${connectionId}.json`), `${JSON.stringify(record)}\n`, "utf8");
  }
} finally { db.close(); }
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
const [{ createSession }, { saveSession }, { createSessionMessage }, { generateProviderConversationReply }] = await Promise.all([
  import("../src/session-store.js"), import("../src/session-store.js"), import("../src/session-message-store.js"), import("../src/conversation-provider.js"),
]);
const connection = JSON.parse(fs.readFileSync(path.join(dataRoot, "provider-connections", `${connectionId}.json`), "utf8"));
const session = createSession({ provider_connection_id: connectionId, model: String(connection.default_model), title: "single live output governance probe" });
saveSession(session);
createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Call system_clock_read once, then state the returned timezone in one short sentence." } });
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(new Error("live_provider_timeout")), 45_000);
let result;
try {
  result = await generateProviderConversationReply({
    session, messages: (await import("../src/session-message-store.js")).listSessionMessages(session.session_id),
    allowedToolNames: ["system_clock_read", "tool_result_read"], signal: controller.signal,
  });
} finally {
  clearTimeout(timeout);
}
assert.ok(result.evidence.tool_rounds >= 1, "Live Provider did not execute the requested tool.");
const report = { ok: true, provider: connectionId, model: session.model, tool_rounds: result.evidence.tool_rounds, compacted: result.evidence.pruned_tool_result_count, response_characters: result.text.length };
fs.writeFileSync(path.join(outputRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report));
