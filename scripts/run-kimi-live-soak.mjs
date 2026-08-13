import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const minimumDurationMs = process.env.MY_MATE_LONG_TASK_MIN_DURATION_MS || String(2 * 60 * 60_000);
const timeoutMs = process.env.MY_MATE_LONG_TASK_TIMEOUT_MS || String(3 * 60 * 60_000);
const targetInputTokens = process.env.MY_MATE_LONG_TASK_TARGET_INPUT_TOKENS || "250000";
const result = spawnSync(process.execPath, [
  "scripts/run-control-plane-script.mjs",
  "million-token-game-live.ts",
  "MY_MATE_LIVE_PROVIDER_CONNECTION_ID=kimi",
  "MY_MATE_LIVE_PROVIDER_MODEL=k3-256k",
  `MY_MATE_LONG_TASK_TARGET_INPUT_TOKENS=${targetInputTokens}`,
  `MY_MATE_LONG_TASK_MIN_DURATION_MS=${minimumDurationMs}`,
  `MY_MATE_LONG_TASK_TIMEOUT_MS=${timeoutMs}`,
  `MY_MATE_LONG_TASK_SOAK_INTERVAL_MS=${process.env.MY_MATE_LONG_TASK_SOAK_INTERVAL_MS || "60000"}`,
], {
  cwd: root,
  env: process.env,
  stdio: "inherit",
});

process.exit(result.status ?? 1);
