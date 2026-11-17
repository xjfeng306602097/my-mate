import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingDigest, sha256, sourceBinding, validateReleaseVerificationReport, verifyReleaseEvidenceFiles } from "./desktop-release-binding.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseRoot = path.join(repoRoot, "apps", "desktop", "release");
if (!fs.existsSync(releaseRoot)) throw new Error("Desktop release directory does not exist.");
const runtimeManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps", "desktop", "runtime", "runtime-manifest.json"), "utf8"));
const binding = runtimeManifest.release_binding;
if (!binding || runtimeManifest.release_binding_digest !== bindingDigest(binding)) throw new Error("Desktop runtime release binding is missing or invalid.");
const current = sourceBinding(repoRoot);
if (current.dirty || binding.dirty || binding.commit !== current.commit || binding.source_tree_digest !== current.source_tree_digest ||
  JSON.stringify(binding.lockfile_digests) !== JSON.stringify(current.lockfile_digests)) {
  throw new Error("Desktop release hash requires a clean runtime built from the current candidate source.");
}
const files = fs.readdirSync(releaseRoot, { withFileTypes: true })
  .filter((entry) => entry.isFile() && !["SHA256SUMS.txt", "release-artifacts.json"].includes(entry.name))
  .map((entry) => entry.name)
  .sort();
if (!files.length) throw new Error("Desktop release directory contains no distributable files.");
const lines = files.map((fileName) => {
  const digest = createHash("sha256").update(fs.readFileSync(path.join(releaseRoot, fileName))).digest("hex");
  return `${digest}  ${fileName}`;
});
fs.writeFileSync(path.join(releaseRoot, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
const evidence = {};
for (const file of (process.env.MY_MATE_RELEASE_EVIDENCE || "").split(path.delimiter).filter(Boolean)) {
  if (!fs.existsSync(file)) throw new Error(`Release evidence file is missing: ${file}`);
  const name = path.basename(file);
  if (name !== path.basename(name) || evidence[name]) throw new Error(`Release evidence filename is unsafe or duplicated: ${name}`);
  const content = fs.readFileSync(file);
  const report = validateReleaseVerificationReport(JSON.parse(content.toString("utf8")), binding);
  verifyReleaseEvidenceFiles(report, path.dirname(path.resolve(file)));
  for (const check of report.checks) {
    const destination = path.join(releaseRoot, "evidence", check.evidence.file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.resolve(path.dirname(file), check.evidence.file), destination);
  }
  fs.mkdirSync(path.join(releaseRoot, "evidence"), { recursive: true });
  fs.copyFileSync(file, path.join(releaseRoot, "evidence", name));
  evidence[name] = { sha256: sha256(content), checks: report.checks };
}
fs.writeFileSync(path.join(releaseRoot, "release-artifacts.json"), `${JSON.stringify({
  schema_version: 1,
  release_binding: binding,
  release_binding_digest: runtimeManifest.release_binding_digest,
  source_binding_at_hash: sourceBinding(repoRoot),
  evidence,
  artifacts: Object.fromEntries(lines.map((line) => {
    const [digest, fileName] = line.split("  ");
    return [fileName, digest];
  })),
}, null, 2)}\n`, "utf8");
console.log(`Hashed ${files.length} Desktop release artifact(s).`);
