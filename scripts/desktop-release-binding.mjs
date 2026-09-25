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

export function sourceBinding(repoRoot) {
  const listed = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "buffer", windowsHide: true })
    .toString("utf8").split("\0").filter(Boolean);
  const maintained = (relative) => {
    const segments = relative.split("/");
    return !segments.some((segment) => segment === "node_modules" || ignoredUntrackedRoots.has(segment)) &&
      !relative.startsWith("apps/desktop/runtime/") && !relative.startsWith("apps/desktop/release/");
  };
  const tracked = [...new Set([...listed(["ls-files", "-z"]), ...listed(["ls-files", "--others", "--exclude-standard", "-z"])])]
    .filter(maintained).sort();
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
export function validateReleaseVerificationReport(report, binding) {
  if (!report || report.schema_version !== 1 || report.source_binding_digest !== binding.source_tree_digest || report.commit !== binding.commit || !Array.isArray(report.checks)) {
    throw new Error("Release verification report does not bind to this source candidate.");
  }
  for (const check of report.checks) {
    if (!check || typeof check.name !== "string" || !verificationKinds.has(check.kind) || check.ok !== true
      || (check.fixture !== undefined && typeof check.fixture !== "boolean") ||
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
