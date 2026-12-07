import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Copy one verified Provider connection into an isolated data dir (same approach as scripts/live-prompt-cache-probe.ts). */
export function prepareLiveDataDir(dataRoot: string, repoRoot: string, selectedConnectionId?: string): {
  connectionId: string;
  model: string;
  provider: string;
  origin: string;
} {
  const sourceDb = path.resolve(process.env.MY_MATE_LIVE_PROVIDER_SOURCE_DB || path.join(repoRoot, "services", "control-plane", "data", "_storage", "control-plane.sqlite3"));
  assert.ok(fs.existsSync(sourceDb), "Live Provider source database does not exist (set MY_MATE_LIVE_PROVIDER_SOURCE_DB).");
  const connectionId = (selectedConnectionId || process.env.MY_MATE_LIVE_PROVIDER_CONNECTION_ID || "deepseek").trim();
  assert.match(connectionId, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u, "Invalid live Provider connection ID.");
  const apiKeyEnv = process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV?.trim() || "";
  if (apiKeyEnv) assert.ok(process.env[apiKeyEnv]?.trim(), `Environment variable ${apiKeyEnv} is empty.`);
  fs.mkdirSync(path.join(dataRoot, "provider-connections"), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, "provider-secrets"), { recursive: true });
  const db = new DatabaseSync(sourceDb, { readOnly: true });
  let model = "";
  let provider = "";
  let origin = "";
  try {
    for (const parentPath of apiKeyEnv ? ["provider-connections"] : ["provider-connections", "provider-secrets"]) {
      const row = db.prepare("SELECT json_text FROM json_records WHERE parent_path = ? AND name = ?").get(parentPath, `${connectionId}.json`) as { json_text?: string } | undefined;
      assert.ok(row?.json_text, `Missing persisted ${parentPath} record for ${connectionId}.`);
      const record = JSON.parse(row.json_text) as Record<string, unknown>;
      if (parentPath === "provider-connections") {
        assert.equal(record.status, "active");
        assert.equal((record.verification as Record<string, unknown> | undefined)?.status, "verified");
        model = String(record.default_model);
        provider = String(record.provider);
        try { origin = new URL(String(record.base_url)).origin; } catch { /* Only the failover probe needs an origin. */ }
        record.max_tool_rounds = Math.max(Number(record.max_tool_rounds) || 0, 40);
        if (apiKeyEnv) { record.credential_source = "environment"; record.credential_env = apiKeyEnv; }
      }
      fs.writeFileSync(path.join(dataRoot, parentPath, `${connectionId}.json`), `${JSON.stringify(record)}\n`, "utf8");
    }
  } finally { db.close(); }
  return { connectionId, model, provider, origin };
}
