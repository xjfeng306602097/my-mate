import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(root, "output", "verification");
const resultsPath = path.join(outputDir, "command-results.json");
const commands = [
  { name: "check", command: "npm run check", args: ["run", "check"] },
  { name: "test", command: "npm test", args: ["test"] },
];

mkdirSync(outputDir, { recursive: true });
const results = [];
for (const item of commands) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  // npm.cmd is a batch file on Windows. Run the fixed command through cmd so
  // its invocation behaves the same in local PowerShell and CI shells.
  const child = process.platform === "win32"
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", item.command], { cwd: root, stdio: "inherit" })
    : spawnSync("npm", item.args, { cwd: root, stdio: "inherit" });
  results.push({
    name: item.name,
    command: item.command,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    duration_ms: Date.now() - startedMs,
    exit_code: child.status ?? 1,
    status: child.status === 0 ? "passed" : "failed",
  });
  if (child.status !== 0) break;
}

const status = results.length === commands.length && results.every((item) => item.status === "passed")
  ? "passed"
  : "failed";
writeFileSync(resultsPath, `${JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), status, commands: results }, null, 2)}\n`, "utf8");

const report = spawnSync(process.execPath, ["scripts/generate-verification-report.mjs"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, MY_MATE_VERIFICATION_RESULTS_FILE: resultsPath, MY_MATE_VERIFICATION_STATUS: status },
});
process.exit(report.status === 0 && status === "passed" ? 0 : 1);
