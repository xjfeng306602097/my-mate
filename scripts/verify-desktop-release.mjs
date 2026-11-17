import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingDigest, sha256, sourceBinding, validateReleaseVerificationReport, verifyReleaseEvidenceFiles } from "./desktop-release-binding.mjs";
import { verifyWindowsArtifactSignatures } from "./desktop-signatures.mjs";

const publishing = process.argv.includes("--publish");
const requireArtifacts = publishing || process.env.MY_MATE_REQUIRE_DESKTOP_ARTIFACTS === "true";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (String(process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION || "").trim() === "1") {
  throw new Error("MY_MATE_ENABLE_LEGACY_RUN_CREATION=1 is test-only and cannot be used for a Desktop release.");
}
const desktopPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
const rootPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
if (desktopPackage.version !== rootPackage.version) {
  throw new Error(`Desktop version ${desktopPackage.version} does not match repository version ${rootPackage.version}.`);
}

const runtimeRoot = path.join(repoRoot, "apps", "desktop", "runtime");
const runtimeManifestPath = path.join(runtimeRoot, "runtime-manifest.json");
const required = [
  "runtime-manifest.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "packages/execution-runtime/package.json",
  "packages/execution-runtime/dist/process-output.js",
  "packages/execution-runtime/dist/native-sandbox.js",
  "services/control-plane/dist/src/server.js",
  "services/control-plane/dist/src/db/migrations/0001-system.sql",
  "services/api-gateway/dist/src/server.js",
  "apps/studio/server.mjs",
  "apps/studio/index.html",
  "schemas",
  "plugins",
  "skills",
];
for (const relativePath of required) {
  if (!fs.existsSync(path.join(runtimeRoot, ...relativePath.split("/")))) {
    throw new Error(`Packaged Desktop runtime is incomplete: ${relativePath}`);
  }
}
const runtimeManifest = JSON.parse(fs.readFileSync(runtimeManifestPath, "utf8"));
const binding = runtimeManifest.release_binding;
if (!binding || runtimeManifest.release_binding_digest !== bindingDigest(binding)) {
  throw new Error("Packaged Desktop runtime has no valid source binding.");
}
const current = sourceBinding(repoRoot);
if ((binding.dirty || current.dirty) && process.env.MY_MATE_ALLOW_DIRTY_DESKTOP_RUNTIME !== "1") {
  throw new Error("Desktop release candidate is dirty; rebuild from a clean candidate worktree.");
}
if (binding.commit !== current.commit || binding.source_tree_digest !== current.source_tree_digest ||
  JSON.stringify(binding.lockfile_digests) !== JSON.stringify(current.lockfile_digests)) {
  throw new Error("Packaged Desktop runtime source binding does not match this candidate.");
}
const releaseRoot = path.join(repoRoot, "apps", "desktop", "release");
const artifactManifestPath = path.join(releaseRoot, "release-artifacts.json");
if (fs.existsSync(artifactManifestPath)) {
  const artifactManifest = JSON.parse(fs.readFileSync(artifactManifestPath, "utf8"));
  if (artifactManifest.release_binding_digest !== runtimeManifest.release_binding_digest) throw new Error("Desktop artifact belongs to a different runtime source binding.");
  for (const [fileName, digest] of Object.entries(artifactManifest.artifacts || {})) {
    if (path.basename(fileName) !== fileName || fileName === "." || fileName === "..") throw new Error("Desktop artifact filename is invalid.");
    const artifact = path.join(releaseRoot, fileName);
    if (!fs.existsSync(artifact) || sha256(fs.readFileSync(artifact)) !== digest) throw new Error(`Desktop artifact digest mismatch: ${fileName}`);
  }
  const evidenceChecks = [];
  for (const [fileName, entry] of Object.entries(artifactManifest.evidence || {})) {
    if (path.basename(fileName) !== fileName || !entry || typeof entry !== "object") throw new Error("Desktop release evidence filename is invalid.");
    const evidence = path.join(releaseRoot, "evidence", fileName);
    if (!fs.existsSync(evidence) || sha256(fs.readFileSync(evidence)) !== entry.sha256) throw new Error(`Desktop release evidence digest mismatch: ${fileName}`);
    const report = validateReleaseVerificationReport(JSON.parse(fs.readFileSync(evidence, "utf8")), binding,
      { strict: requireArtifacts });
    verifyReleaseEvidenceFiles(report, path.dirname(evidence));
    evidenceChecks.push(...report.checks);
  }
  if (requireArtifacts) {
    if (!Object.keys(artifactManifest.evidence || {}).length || !Object.keys(artifactManifest.artifacts || {}).some((name) => name.endsWith(".exe"))) {
      throw new Error("Strict Desktop release requires an .exe artifact and verification evidence.");
    }
    for (const kind of ["check", "test", "live_provider", "process_restart", "electron_ui"]) {
      if (!evidenceChecks.some((check) => check.kind === kind && check.ok === true && check.fixture === false)) throw new Error(`Strict Desktop release lacks a passing ${kind} check.`);
    }
  }
  if (publishing || process.env.MY_MATE_REQUIRE_DESKTOP_SIGNING === "true") {
    const files = Object.keys(artifactManifest.artifacts || {}).filter(name => name.endsWith(".exe")).map(name => path.join(releaseRoot, name));
    const executable = path.join(releaseRoot, "win-unpacked", "My Mate.exe");
    if (fs.existsSync(executable)) files.push(executable);
    verifyWindowsArtifactSignatures(files);
  }
} else if (requireArtifacts) {
  throw new Error("Desktop release artifacts and release-artifacts.json are required for this gate.");
}

const retiredRuntimePaths = [
  "services/execution-adapter",
  "services/runtime-worker/src/harness/openclaw.ts",
  "services/runtime-worker/src/provider-adapters/openclaw.ts",
  "services/runtime-worker/test/fixtures/providers/openclaw.jsonl",
  "schemas/agent/agent-profile.schema.json",
];
for (const relativePath of retiredRuntimePaths) {
  if (fs.existsSync(path.join(runtimeRoot, ...relativePath.split("/")))) {
    throw new Error(`Packaged Desktop runtime contains retired compatibility code: ${relativePath}`);
  }
}

if (!fs.existsSync(artifactManifestPath) && process.env.MY_MATE_REQUIRE_DESKTOP_SIGNING === "true") {
  if (!process.env.CSC_LINK || !process.env.CSC_KEY_PASSWORD) {
    throw new Error("Desktop signing is required but CSC_LINK or CSC_KEY_PASSWORD is missing.");
  }
}
console.log(`Desktop release inputs verified for ${rootPackage.version}.`);
