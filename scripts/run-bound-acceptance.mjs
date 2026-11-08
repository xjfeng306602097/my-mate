import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceBinding, sha256 } from "./desktop-release-binding.mjs";

// Wrap the real maintained acceptance script; never upgrade old evidence by attaching a new digest.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2), split = args.indexOf("--");
const option = flag => args[args.indexOf(flag) + 1];
const kind = option("--kind"), output = option("--output");
if (split < 0 || !args.includes("--kind") || !args.includes("--output") ||
  !["live_provider", "process_restart", "electron_ui", "test", "check"].includes(kind) ||
  args.includes("--fixture") === args.includes("--live") || !output || !args.slice(split + 1).length) {
  throw new Error("Usage: node scripts/run-bound-acceptance.mjs --kind <kind> --output <new-directory> (--fixture|--live) -- <node arguments and acceptance script>");
}
const directory = path.resolve(root, output);
if (!directory.startsWith(path.join(root, "output") + path.sep)) throw new Error("Acceptance output must be a fresh directory under output/.");
const binding = sourceBinding(root);
fs.mkdirSync(directory, { recursive: false });
const logPath = path.join(directory, "acceptance.log"), fd = fs.openSync(logPath, "wx");
let child;
try { child = spawnSync(process.execPath, args.slice(split + 1), { cwd: root, stdio: ["ignore", fd, fd], windowsHide: true }); }
finally { fs.closeSync(fd); }
const after = sourceBinding(root), stable = after.source_tree_digest === binding.source_tree_digest && after.commit === binding.commit;
const report = {
  schema_version: 1, commit: binding.commit, source_binding_digest: binding.source_tree_digest, source_binding: binding,
  source_stable: stable, candidate_only: binding.dirty, argv: args.slice(split + 1),
  checks: [{ name: kind, kind, fixture: args.includes("--fixture"), ok: child.status === 0 && stable, exit_code: child.status, evidence: { file: "acceptance.log", sha256: sha256(fs.readFileSync(logPath)) } }],
};
fs.writeFileSync(path.join(directory, "verification.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ok: report.checks[0].ok, candidate_only: report.candidate_only, report: path.join(directory, "verification.json") }));
if (!report.checks[0].ok) process.exitCode = 1;
