import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Keep the real-Luna entry point cross-platform. package.json cannot portably
// prefix environment assignments on Windows, and the child still applies the
// Connection verification gate before it creates an isolated run directory.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["100000", "250000", "1000000", "2000000"];
const result = spawnSync(process.execPath, ["scripts/run-live-endurance.mjs", ...targets], {
  cwd: root,
  env: {
    ...process.env,
    MY_MATE_LIVE_PROVIDER_CONNECTION_ID: "big-model-smart-agi",
    MY_MATE_LIVE_PROVIDER_MODEL: "gpt-5.6-luna",
  },
  stdio: "inherit",
});
process.exit(result.status ?? 1);
