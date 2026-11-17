import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceBinding, sha256 } from "./desktop-release-binding.mjs";

// Generic runs are diagnostic evidence. Release runs execute only maintained
// entry points; a caller-supplied command cannot certify a release capability.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2), split = args.indexOf("--");
const option = flag => args[args.indexOf(flag) + 1];
const kind = option("--kind"), output = option("--output");
const release = args[0] === "--release";
if (!args.includes("--kind") || !args.includes("--output") || !output ||
  !["live_provider", "process_restart", "electron_ui", "test", "check"].includes(kind) ||
  (release ? args.length !== 5 || args[1] !== "--kind" || args[3] !== "--output" :
    args.includes("--release") || split < 0 || args.includes("--fixture") === args.includes("--live") || !args.slice(split + 1).length)) {
  throw new Error("Usage: node scripts/run-bound-acceptance.mjs --release --kind <kind> --output <new-directory> (maintained commands only), or --kind <kind> --output <new-directory> (--fixture|--live) -- <node arguments>");
}
const directory = path.resolve(root, output);
if (!directory.startsWith(path.join(root, "output") + path.sep)) throw new Error("Acceptance output must be a fresh directory under output/.");
const binding = sourceBinding(root);
if (release && binding.dirty) throw new Error("Release acceptance requires a clean source candidate.");
fs.mkdirSync(path.dirname(directory), { recursive: true });
fs.mkdirSync(directory, { recursive: false });
const evidenceFile = release ? `${kind}/acceptance.log` : "acceptance.log";
const logPath = path.join(directory, evidenceFile);
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const liveResult = path.join(directory, kind, "live-result.json");
let executable = process.execPath, command = args.slice(split + 1);
const env = { ...process.env };
if (release) {
  if (kind === "check" || kind === "test") {
    const npmArgs = kind === "check" ? ["run", "check"] : ["test"];
    executable = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "npm";
    command = process.platform === "win32" ? ["/d", "/s", "/c", `npm ${npmArgs.join(" ")}`] : npmArgs;
  } else if (kind === "live_provider") {
    command = ["scripts/live-acceptance.mjs", "--require-configured", `--output=${liveResult}`];
  } else if (kind === "process_restart") {
    command = ["scripts/standalone-multi-agent-e2e.mjs"];
  } else {
    command = ["apps/studio/scripts/desktop-human-gate-state-e2e.mjs"];
    env.MY_MATE_E2E_PACKAGED = "1";
    env.MY_MATE_E2E_DESKTOP_EXECUTABLE = path.join(root, "apps/desktop/release/win-unpacked/My Mate.exe");
  }
}
const fd = fs.openSync(logPath, "wx");
let child;
try { child = spawnSync(executable, command, { cwd: root, env, stdio: ["ignore", fd, fd], windowsHide: true }); }
finally { fs.closeSync(fd); }
let errorCode = child.status === 0 ? null : "acceptance_command_failed";
if (release && kind === "live_provider" && child.status === 0) {
  try {
    const result = JSON.parse(fs.readFileSync(liveResult, "utf8"));
    if (result.status !== "passed" || !result.lanes?.some(lane => lane.kind === "provider" && lane.status === "passed")) errorCode = "live_provider_evidence_missing";
    fs.appendFileSync(logPath, `\nLive subreport:\n${JSON.stringify(result, null, 2)}\n`);
  } catch { errorCode = "live_provider_evidence_missing"; }
}
const after = sourceBinding(root), stable = after.source_tree_digest === binding.source_tree_digest && after.commit === binding.commit;
const report = {
  schema_version: 1, commit: binding.commit, source_binding_digest: binding.source_tree_digest, source_binding: binding,
  ...(release ? { producer: "my-mate-desktop-release/v1" } : {}),
  source_stable: stable, candidate_only: binding.dirty, argv: command,
  checks: [{ name: kind, kind, fixture: release ? false : args.includes("--fixture"), ok: !errorCode && stable,
    exit_code: child.status, error_code: stable ? errorCode : "source_changed_during_acceptance",
    evidence: { file: evidenceFile, sha256: sha256(fs.readFileSync(logPath)) } }],
};
const reportPath = path.join(directory, release ? `${kind}-verification.json` : "verification.json");
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ok: report.checks[0].ok, candidate_only: report.candidate_only, report: reportPath }));
if (!report.checks[0].ok) process.exitCode = 1;
