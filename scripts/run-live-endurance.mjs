import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { skippedLiveEnduranceResults } from "./live-endurance-ladder.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2).length
  ? process.argv.slice(2).map((value) => Number(value))
  : [1_000_000, 2_000_000];

if (targets.some((target) => !Number.isSafeInteger(target) || target < 1)) {
  console.error("Usage: node scripts/run-live-endurance.mjs [target-input-tokens ...]");
  process.exit(1);
}

const results = [];
for (let index = 0; index < targets.length; index += 1) {
  const target = targets[index];
  console.log(`\n=== Live endurance target: ${target.toLocaleString()} provider input tokens ===\n`);
  const result = spawnSync(process.execPath, [
    "scripts/run-control-plane-script.mjs",
    "million-token-game-live.ts",
    `MY_MATE_LONG_TASK_TARGET_INPUT_TOKENS=${target}`,
  ], { cwd: root, env: process.env, stdio: "inherit" });
  const status = result.status ?? 1;
  results.push({ target, status });
  if (status !== 0) {
    // A blocked reported-token result is still a failed acceptance gate.  Do
    // not spend another 2M request on a Provider that has not passed 1M.
    results.push(...skippedLiveEnduranceResults(targets, target, status));
    break;
  }
}

console.log(JSON.stringify({ kind: "my-mate.live-endurance.batch", results }, null, 2));
process.exit(results.some((result) => result.status !== 0) ? 3 : 0);
