import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2).length
  ? process.argv.slice(2).map((value) => Number(value))
  : [1_000_000, 2_000_000];

if (targets.some((target) => !Number.isSafeInteger(target) || target < 1)) {
  console.error("Usage: node scripts/run-live-endurance.mjs [target-input-tokens ...]");
  process.exit(1);
}

const results = [];
for (const target of targets) {
  console.log(`\n=== Live endurance target: ${target.toLocaleString()} provider input tokens ===\n`);
  const result = spawnSync(process.execPath, [
    "scripts/run-control-plane-script.mjs",
    "million-token-game-live.ts",
    `MY_MATE_LONG_TASK_TARGET_INPUT_TOKENS=${target}`,
  ], { cwd: root, env: process.env, stdio: "inherit" });
  const status = result.status ?? 1;
  results.push({ target, status });
  // A 3 is a deliberate "reported acceptance blocked" result. Continue to the
  // next requested target so the final report still contains the 1M -> 2M
  // evidence ladder. Other failures are also recorded but do not hide it.
}

console.log(JSON.stringify({ kind: "my-mate.live-endurance.batch", results }, null, 2));
process.exit(results.some((result) => result.status !== 0) ? 3 : 0);
