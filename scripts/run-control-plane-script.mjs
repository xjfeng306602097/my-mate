import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [scriptName, ...rawArgs] = process.argv.slice(2);

if (!scriptName || !/^[A-Za-z0-9._-]+\.ts$/u.test(scriptName)) {
  console.error("Usage: node scripts/run-control-plane-script.mjs <script.ts> [NAME=value ...] [args ...]");
  process.exit(1);
}

const env = { ...process.env };
const args = [];
for (const value of rawArgs) {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(value);
  if (assignment) env[assignment[1]] = assignment[2];
  else args.push(value);
}

const scriptPath = path.join(root, "services", "control-plane", "scripts", scriptName);
const tsxCli = path.join(root, "services", "control-plane", "node_modules", "tsx", "dist", "cli.mjs");
const childEnv = {
  ...env,
  NODE_OPTIONS: [env.NODE_OPTIONS, "--experimental-sqlite"].filter(Boolean).join(" "),
};
const result = spawnSync(process.execPath, ["--experimental-sqlite", tsxCli, scriptPath, ...args], {
  cwd: root,
  env: childEnv,
  stdio: "inherit",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
