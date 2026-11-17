import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, openSync, closeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceBinding } from "./desktop-release-binding.mjs";
import { commandEvidence } from "./verification-evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(root, process.env.MY_MATE_VERIFICATION_REPORT_DIR || path.join("output", "verification"));
const resultsPath = path.join(outputDir, "command-results.json");
const core = process.argv.includes("--core");
const commands = core ? [
  { name: "quality", command: "npm run check:quality:all", args: ["run", "check:quality:all"] },
  { name: "contracts", command: "npm run check:docs", args: ["run", "check:docs"] },
  { name: "control-plane", command: "npm --prefix services/control-plane run check", args: ["--prefix", "services/control-plane", "run", "check"] },
  { name: "boundaries", command: "node --experimental-sqlite --import tsx --test --test-concurrency=1 test/execution-network.test.ts test/execution-network-command.test.ts test/execution-permission-contract.test.ts test/agent-turn-dispatcher.test.ts test/workspace-service-runner.test.ts test/harness-quality-evaluator.test.ts test/conversation-tool-result-reader.test.ts", cwd: "services/control-plane", node: true },
  { name: "evidence", command: "node --test scripts/verification-evidence.test.mjs scripts/desktop-release-binding.test.mjs", node: true },
] : [
  { name: "check", command: "npm run check", args: ["run", "check"] },
  { name: "test", command: "npm test", args: ["test"] },
];

mkdirSync(outputDir, { recursive: true });
const binding = sourceBinding(root);
const results = [];
for (const item of commands) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  // npm.cmd is a batch file on Windows. Run the fixed command through cmd so
  // its invocation behaves the same in local PowerShell and CI shells.
  const logPath = path.join(outputDir, `${item.name}.log`);
  console.log(`Verifying ${item.name}; log: ${logPath}`);
  const log = openSync(logPath, "w");
  let child;
  try {
    const options = { cwd: path.join(root, item.cwd || ""), stdio: ["ignore", log, log], windowsHide: true };
    child = item.node ? spawnSync(process.execPath, item.command.split(" ").slice(1), options)
      : process.platform === "win32" ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", item.command], options)
      : spawnSync("npm", item.args, options);
  } finally { closeSync(log); }
  results.push({
    name: item.name,
    command: item.command,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    duration_ms: Date.now() - startedMs,
    exit_code: child.status ?? 1,
    status: child.status === 0 ? "passed" : "failed",
    evidence: commandEvidence(logPath, root),
  });
  if (child.status !== 0) break;
}

const finalBinding = sourceBinding(root);
const sourceStable = finalBinding.source_tree_digest === binding.source_tree_digest && finalBinding.commit === binding.commit;
const status = sourceStable && results.length === commands.length && results.every((item) => item.status === "passed")
  ? "passed"
  : "failed";
writeFileSync(resultsPath, `${JSON.stringify({ schema_version: 2, generated_at: new Date().toISOString(), status, source_binding: binding, final_source_digest: finalBinding.source_tree_digest, source_stable: sourceStable, scope: core ? "core" : "repository", commands: results }, null, 2)}\n`, "utf8");

const report = spawnSync(process.execPath, ["scripts/generate-verification-report.mjs"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, MY_MATE_VERIFICATION_REPORT_DIR: outputDir, MY_MATE_VERIFICATION_RESULTS_FILE: resultsPath },
});
process.exit(report.status === 0 && status === "passed" ? 0 : 1);
