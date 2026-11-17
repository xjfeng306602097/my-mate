import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ignoredUntrackedRoots = new Set(["tmp", "output"]);

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function git(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", windowsHide: true }).trim();
}

export function assertPublicSourcePaths(files) {
  const localRoots = new Set(["docs", "output", "tmp", "research", "prototypes", "claude outputs", ".codex-logs", ".codex-tmp"]);
  const localOnlyFiles = new Set(["services/control-plane/liepin-gz-ai.yml", "services/control-plane/src/relational/conversation/integration-notes.md"]);
  const localDirectories = new Set([".my-mate", ".ssh", ".auth", ".playwright", ".playwright-mcp", "playwright-report", "test-results", "blob-report", "__pycache__"]);
  const rejected = files.filter((file) => {
    if (file === "apps/mobile/android/app/debug.keystore") return false;
    const segments = file.toLowerCase().split("/");
    const name = segments.at(-1);
    return localRoots.has(segments[0]) || localOnlyFiles.has(segments.join("/")) || segments.some((part) => localDirectories.has(part)) ||
      (/^\.env(?:\.|$)/iu.test(name) && !/\.example$/iu.test(name)) || name === ".npmrc" ||
      /^(?:\.envrc|\.netrc|_netrc|\.pypirc|\.git-credentials|auth(?:-state)?\.json|tokens?\.json)$/iu.test(name) || /(?:^|\.)(?:credentials|secrets)\.json$/iu.test(name) ||
      /^(?:id_rsa|id_ed25519|control-plane-provider-key\.json|studio-bearer-token\.json|storagestate\.json|storage-state\.json|cookies|login data|local state)$/iu.test(name) ||
      /\.(?:pem|key|p12|pfx|jks|keystore|har|log|py[co]|(?:db|sqlite3?)(?:-shm|-wal|-journal)?)$/iu.test(name);
  });
  if (rejected.length) throw new Error(`Private or local-only files cannot be distributed:\n${rejected.join("\n")}`);
}

export function maintainedSourcePaths(repoRoot) {
  const listed = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "buffer", windowsHide: true })
    .toString("utf8").split("\0").filter(Boolean);
  const maintained = (relative) => {
    const segments = relative.split("/");
    return segments[0] !== "docs" && !segments.some((segment) => segment === "node_modules" || ignoredUntrackedRoots.has(segment)) &&
      !relative.startsWith("apps/desktop/runtime/") && !relative.startsWith("apps/desktop/release/");
  };
  const files = [...new Set([...listed(["ls-files", "-z"]), ...listed(["ls-files", "--others", "--exclude-standard", "-z"])])]
    // Git reports an untracked nested repository as a directory, not files.
    // Its external checkout is not part of this repository's source binding.
    .filter(relative => !relative.endsWith("/"))
    .filter(maintained).sort();
  assertPublicSourcePaths(files);
  return files;
}

export function sourceBinding(repoRoot) {
  const tracked = maintainedSourcePaths(repoRoot);
  const tree = createHash("sha256");
  for (const relative of tracked) {
    const source = path.join(repoRoot, ...relative.split("/"));
    if (!fs.existsSync(source)) {
      tree.update(relative).update("\0missing\0");
      continue;
    }
    if (!fs.statSync(source).isFile()) continue;
    tree.update(relative).update("\0").update(fs.readFileSync(source)).update("\0");
  }
  return {
    commit: git(repoRoot, ["rev-parse", "HEAD"]),
    dirty: Boolean(git(repoRoot, ["status", "--porcelain", "--untracked-files=all"])),
    source_tree_digest: tree.digest("hex"),
    lockfile_digests: Object.fromEntries(tracked.filter((file) => file === "package-lock.json" || file.endsWith("/package-lock.json"))
      .map((file) => {
        const target = path.join(repoRoot, ...file.split("/"));
        return [file, sha256(fs.readFileSync(target))];
      })),
  };
}

export function bindingDigest(binding) {
  return sha256(JSON.stringify(binding));
}

const verificationKinds = new Set(["check", "test", "live_provider", "process_restart", "electron_ui"]);
export function validateReleaseVerificationReport(report, binding, { strict = false } = {}) {
  if (!report || report.schema_version !== 1 || report.source_binding_digest !== binding.source_tree_digest || report.commit !== binding.commit || !Array.isArray(report.checks)) {
    throw new Error("Release verification report does not bind to this source candidate.");
  }
  if (strict && (binding.dirty || report.producer !== "my-mate-desktop-release/v1" || report.source_stable !== true || report.candidate_only !== false)) {
    throw new Error("Strict release requires maintained acceptance from a stable, clean source candidate.");
  }
  for (const check of report.checks) {
    if (!check || typeof check.name !== "string" || !verificationKinds.has(check.kind) || check.ok !== true
      || (check.fixture !== undefined && typeof check.fixture !== "boolean") ||
      (strict && (check.fixture !== false || check.exit_code !== 0)) ||
      !check.evidence || typeof check.evidence.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(check.evidence.sha256)
      || typeof check.evidence.file !== "string" || !check.evidence.file
      || path.isAbsolute(check.evidence.file) || /[:\u0000]/u.test(check.evidence.file)
      || check.evidence.file.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")) {
      throw new Error("Release verification report contains an invalid check.");
    }
  }
  return report;
}

export function verifyReleaseEvidenceFiles(report, reportDirectory) {
  for (const check of report.checks) {
    const file = path.resolve(reportDirectory, check.evidence.file);
    if (!fs.existsSync(file) || sha256(fs.readFileSync(file)) !== check.evidence.sha256) {
      throw new Error(`Release check evidence digest mismatch: ${check.name}`);
    }
  }
}
