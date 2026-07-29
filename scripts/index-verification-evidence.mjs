import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const repoRoot = path.resolve(import.meta.dirname, "..");
const indexPath = path.join(repoRoot, "docs", "verification-evidence-index.json");
const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || !value) throw new Error("Usage: node scripts/index-verification-evidence.mjs --scenario <name> --root <directory>");
  args.set(key.slice(2), value);
}
const scenario = args.get("scenario")?.trim();
const evidenceRoot = path.resolve(repoRoot, args.get("root") || "");
if (!scenario || !args.get("root")) throw new Error("Both --scenario and --root are required.");
if (!fs.existsSync(evidenceRoot) || !fs.statSync(evidenceRoot).isDirectory()) throw new Error(`Evidence directory does not exist: ${evidenceRoot}`);

const allowedExtensions = new Set([".json", ".md", ".png", ".txt", ".webm", ".mp4"]);
const forbiddenNames = /(?:secret|credential|api[-_]?key|heap(?:snapshot)?)/iu;
const artifacts = [];
const visit = (directory) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      visit(absolutePath);
      continue;
    }
    if (!entry.isFile() || !allowedExtensions.has(path.extname(entry.name).toLowerCase()) || forbiddenNames.test(entry.name)) continue;
    const bytes = fs.readFileSync(absolutePath);
    artifacts.push({
      path: path.relative(repoRoot, absolutePath).split(path.sep).join("/"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size_bytes: bytes.length,
    });
  }
};
visit(evidenceRoot);
artifacts.sort((left, right) => left.path.localeCompare(right.path));
if (!artifacts.length) throw new Error(`No indexable evidence files found under ${evidenceRoot}`);

const git = (...gitArgs) => execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
// Updating the durable index must not make the next scenario look dirty.
// Only source/evidence changes outside the index count against the baseline.
const dirty = Boolean(git("status", "--porcelain", "--", ".", ":(exclude)docs/verification-evidence-index.json"));
const manifestSha256 = createHash("sha256").update(JSON.stringify(artifacts)).digest("hex");
const existing = fs.existsSync(indexPath)
  ? JSON.parse(fs.readFileSync(indexPath, "utf8"))
  : { schema_version: 1, entries: [] };
const entry = {
  scenario,
  recorded_at: new Date().toISOString(),
  git_commit: commit,
  working_tree_dirty: dirty,
  evidence_root: path.relative(repoRoot, evidenceRoot).split(path.sep).join("/"),
  manifest_sha256: manifestSha256,
  artifacts,
};
existing.schema_version = 1;
existing.entries = [
  ...(Array.isArray(existing.entries) ? existing.entries : []).filter((item) => !(item.scenario === scenario && item.manifest_sha256 === manifestSha256)),
  entry,
].sort((left, right) => String(left.recorded_at).localeCompare(String(right.recorded_at)));
fs.writeFileSync(indexPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ ok: true, index: path.relative(repoRoot, indexPath), scenario, artifact_count: artifacts.length, manifest_sha256: manifestSha256, working_tree_dirty: dirty }, null, 2));
