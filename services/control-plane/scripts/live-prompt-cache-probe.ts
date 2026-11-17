/**
 * Live prompt-cache probe. Copies one approved Provider connection (and its
 * encrypted secret envelope) from a read-only source database into an
 * isolated data directory, then runs the same short multi-turn conversation
 * under the legacy and split prompt layouts and reports per-turn cache hits.
 *
 *   MY_MATE_LIVE_PROVIDER_CONNECTION_ID=deepseek MY_MATE_LIVE_PROVIDER_API_KEY_ENV=DEEPSEEK_API_KEY \
 *     node --experimental-sqlite --import tsx scripts/live-prompt-cache-probe.ts
 *
 * MY_MATE_LIVE_PROVIDER_API_KEY_ENV names the variable that holds the key;
 * without it the encrypted envelope is used and needs MY_MATE_PROVIDER_SECRET_KEY.
 *
 * Real Provider calls are billed. Each layout sends three short turns.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const sourceDb = path.resolve(process.env.MY_MATE_LIVE_PROVIDER_SOURCE_DB || path.join(repoRoot, "services", "control-plane", "data", "_storage", "control-plane.sqlite3"));
assert.ok(fs.existsSync(sourceDb), "Configured live Provider source database does not exist.");
const connectionId = String(process.env.MY_MATE_LIVE_PROVIDER_CONNECTION_ID || "deepseek").trim();
const outputRoot = path.join(repoRoot, "output", "prompt-cache-probe", `${connectionId}-${Date.now()}`);
const dataRoot = path.join(outputRoot, "data");
fs.mkdirSync(path.join(dataRoot, "provider-connections"), { recursive: true });
fs.mkdirSync(path.join(dataRoot, "provider-secrets"), { recursive: true });
// Optional: read the API key from an environment variable instead of the
// encrypted managed envelope (whose master key only Desktop holds). Only the
// isolated copy is changed; the source database is opened read-only.
const apiKeyEnv = process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV?.trim() || "";
if (apiKeyEnv) assert.ok(process.env[apiKeyEnv]?.trim(), `Environment variable ${apiKeyEnv} is empty.`);
const db = new DatabaseSync(sourceDb, { readOnly: true });
try {
  for (const parentPath of apiKeyEnv ? ["provider-connections"] : ["provider-connections", "provider-secrets"]) {
    const row = db.prepare("SELECT json_text FROM json_records WHERE parent_path = ? AND name = ?").get(parentPath, `${connectionId}.json`) as { json_text?: string } | undefined;
    assert.ok(row?.json_text, `Missing persisted ${parentPath} record for ${connectionId}.`);
    const record = JSON.parse(row.json_text) as Record<string, unknown>;
    if (parentPath === "provider-connections") {
      assert.equal(record.status, "active");
      assert.equal((record.verification as Record<string, unknown> | undefined)?.status, "verified");
      record.max_output_tokens = 1024;
      record.max_tool_rounds = 2;
      record.max_continuation_rounds = 0;
      if (apiKeyEnv) {
        record.credential_source = "environment";
        record.credential_env = apiKeyEnv;
      }
    }
    fs.writeFileSync(path.join(dataRoot, parentPath, `${connectionId}.json`), `${JSON.stringify(record)}\n`, "utf8");
  }
} finally {
  db.close();
}
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
const { createSession, saveSession } = await import("../src/session-store.js");
const { createSessionMessage, listSessionMessages } = await import("../src/session-message-store.js");
const { generateProviderConversationReply } = await import("../src/conversation-provider.js");
const connection = JSON.parse(fs.readFileSync(path.join(dataRoot, "provider-connections", `${connectionId}.json`), "utf8"));

const TURNS = [
  "用两句话解释什么是提示词缓存。",
  "再用一句话说明它为什么能降低延迟。",
  "最后给一个很短的使用建议。",
];

type RoundTiming = { input_tokens: number | null; cache_read_tokens?: number | null };

function roundTimings(evidence: unknown): RoundTiming[] {
  const found: RoundTiming[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    for (const [key, child] of Object.entries(value)) {
      if (key === "round_timings" && Array.isArray(child)) found.push(...(child as RoundTiming[]));
      else visit(child);
    }
  };
  visit(evidence);
  return found;
}

async function runLayout(layout: "legacy" | "split") {
  process.env.MY_MATE_PROMPT_CACHE_LAYOUT = layout;
  const session = createSession({ provider_connection_id: connectionId, model: String(connection.default_model), title: `prompt cache probe (${layout})` });
  saveSession(session);
  const turns: Array<Record<string, unknown>> = [];
  for (const [index, text] of TURNS.entries()) {
    // MY_MATE_PROBE_VARY_STATE=1 changes the server-owned World State every turn
    // (as recall, DAG progress or checkpoints do in real sessions).
    if (process.env.MY_MATE_PROBE_VARY_STATE === "1") {
      session.current_goal = `Prompt cache probe step ${index + 1}: ${text}`;
      saveSession(session);
    }
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("live_provider_timeout")), 600_000);
    try {
      const reply = await generateProviderConversationReply({
        session,
        messages: listSessionMessages(session.session_id),
        allowedToolNames: ["system_clock_read"],
        signal: controller.signal,
      });
      createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: reply.text } });
      const rounds = roundTimings(reply.evidence);
      const input = rounds.reduce((sum, round) => sum + (round.input_tokens || 0), 0);
      const cached = rounds.reduce((sum, round) => sum + (round.cache_read_tokens || 0), 0);
      const reported = rounds.some((round) => typeof round.cache_read_tokens === "number");
      turns.push({ turn: index + 1, rounds: rounds.length, input_tokens: input, cache_read_tokens: reported ? cached : null,
        hit_ratio: reported && input ? Number((cached / input).toFixed(3)) : null });
    } finally {
      clearTimeout(timeout);
    }
  }
  return { layout, turns };
}

const results = [await runLayout("legacy"), await runLayout("split")];
const report = { provider: connectionId, model: connection.default_model, generated_at: new Date().toISOString(), results };
fs.writeFileSync(path.join(outputRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));
