import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const repoRoot = path.resolve(".");
const codeExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const defaultBaseline = "scripts/quality-gate-baseline.json";
const maintainedRoots = new Set(["apps", "packages", "scripts", "services", "src"]);
const ignoredPathSegments = new Set([".git", "node_modules", "output", "coverage", "dist", "build", ".my-mate", "artifacts", "data", "tmp", "research", "third_party", "vendor"]);
const forbiddenPatterns = [
  { pattern: /(?<!\?):\s*any\b|\bas\s+any\b|<any>\b/u, message: "new explicit any is not allowed; use an unknown or a domain type" },
  { pattern: /@ts-(?:ignore|expect-error)\b/u, message: "TypeScript suppression is not allowed in new code" },
];
const appExportAllowlist = new Set(["filterActionableDagProposals", "checkpointResumeToolHistory", "guardConversationArtifactClaims", "createApp"]);
const monolithFiles = ["services/control-plane/src/app.ts", "services/control-plane/src/conversation-provider.ts", "apps/studio/src/app.js", "apps/studio/src/styles.css"];
const appRoutePattern = /^\s*app\.(?:get|post|put|patch|delete|head|options|all)\(/u;

function git(args) {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`Unable to inspect git ${args.join(" ")}: ${error.message}`);
  }
}

function normalizePath(file) {
  return file.replaceAll("\\", "/");
}

function isMaintainedPath(file) {
  const normalized = normalizePath(file);
  const parts = normalized.split("/");
  return maintainedRoots.has(parts[0]) && !parts.some((part) => ignoredPathSegments.has(part) || part.startsWith("dist-"));
}

function isSourcePath(file) {
  return isMaintainedPath(file) && codeExtensions.has(path.posix.extname(normalizePath(file)));
}

function nullSeparatedPaths(output) {
  return output.split("\0").filter(Boolean).map(normalizePath);
}

function parseAddedLines(diff, file) {
  const records = [];
  const lines = diff.split(/\r?\n/u);
  const removedRoutes = new Map();
  if (file === "services/control-plane/src/app.ts") {
    for (const line of lines) {
      if (line.startsWith("-") && appRoutePattern.test(line.slice(1))) {
        const route = line.slice(1).trim();
        removedRoutes.set(route, (removedRoutes.get(route) || 0) + 1);
      }
    }
  }
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) records.push({ file, line: line.slice(1) });
  }
  // Git can represent unchanged route registrations as moves after extraction.
  // Pair occurrences only for this rule; every added line still gets type checks.
  for (const record of records) {
    const route = record.line.trim();
    const count = removedRoutes.get(route) || 0;
    if (count > 0) {
      record.movedRoute = true;
      removedRoutes.set(route, count - 1);
    }
  }
  return records;
}

function changedFilesFromGit({ staged, base, head, includeUntracked }) {
  const args = ["-c", "core.quotepath=false", "diff", "--name-only", "-z", "--no-ext-diff", "--diff-filter=ACMR"];
  if (base || head) {
    if (!base || !head) throw new Error("--base and --head must be supplied together");
    args.push(base, head);
  } else if (staged) args.push("--cached");
  args.push("--", ".");
  const files = new Set(nullSeparatedPaths(git(args)).filter(isMaintainedPath));
  if (includeUntracked) for (const file of nullSeparatedPaths(git(["-c", "core.quotepath=false", "ls-files", "-z", "--others", "--exclude-standard"]))) if (isMaintainedPath(file)) files.add(file);
  return files;
}

function changedLinesFromGit(scope) {
  const files = [...changedFilesFromGit(scope)].filter(isSourcePath);
  const records = [];
  for (const file of files) {
    const args = ["diff", "--unified=0", "--no-ext-diff", "--no-renames"];
    if (scope.base || scope.head) args.push(scope.base, scope.head);
    else if (scope.staged) args.push("--cached");
    args.push("--", file);
    records.push(...parseAddedLines(git(args), file));
  }
  return records;
}

function filesFromArgs(files) {
  const records = [];
  for (const input of files) {
    const absolute = path.resolve(input);
    const relative = normalizePath(path.relative(repoRoot, absolute));
    if (!fs.existsSync(absolute) || !isSourcePath(relative)) continue;
    for (const line of fs.readFileSync(absolute, "utf8").split(/\r?\n/u)) records.push({ file: relative, line });
  }
  return records;
}

function untrackedRecords() {
  return filesFromArgs(nullSeparatedPaths(git(["-c", "core.quotepath=false", "ls-files", "-z", "--others", "--exclude-standard"])));
}

function loadBaseline(file) {
  const baselinePath = path.resolve(file || defaultBaseline);
  try {
    return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read quality-gate baseline ${baselinePath}: ${error.message}`);
  }
}

function readRevisionFile(revision, file) {
  if (!revision) return fs.existsSync(path.join(repoRoot, file)) ? fs.readFileSync(path.join(repoRoot, file)) : null;
  try {
    return execFileSync("git", ["show", revision === "INDEX" ? `:${file}` : `${revision}:${file}`], { cwd: repoRoot, encoding: null, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function checkMonolithBudget(baseline, changedFiles, revisions) {
  const problems = [];
  for (const file of monolithFiles) {
    if (!changedFiles.has(file)) continue;
    const snapshots = revisions.map(revision => readRevisionFile(revision, file)).filter(content => content !== null);
    if (!snapshots.length) continue;
    const limit = baseline.monoliths?.[file];
    if (!limit) problems.push(`${file}: no monolith baseline is configured`);
    else {
      const maximum = limit.bytes + (limit.allowedGrowthBytes ?? 0);
      for (const content of snapshots) {
        if (Buffer.byteLength(content) > maximum) {
          problems.push(`${file}: ${Buffer.byteLength(content)} bytes exceeds migration budget of ${maximum}; move new code into a focused module`);
          break;
        }
      }
    }
  }
  return problems;
}

function check(records, baseline) {
  const problems = [];
  const exemptRoutes = new Set(baseline.migrationExemptions?.controlPlaneAppRouteLines ?? []);
  // Full scans and a first public import use the frozen route inventory,
  // so source archives do not depend on private development history.
  const existingRoutes = new Map();
  if (allFiles || explicitFiles.length > 0 || isInitialImport) {
    let snapshot = baseline.migrationExemptions?.controlPlaneAppRouteSnapshot;
    const revision = baseline.migrationExemptions?.controlPlaneAppRouteRevision;
    if (snapshot === undefined && revision) {
      const source = readRevisionFile(revision, "services/control-plane/src/app.ts");
      if (!source) throw new Error(`Unable to read route migration snapshot ${revision}`);
      snapshot = source.toString("utf8").split(/\r?\n/u);
    }
    for (const line of snapshot || []) {
      if (appRoutePattern.test(line)) existingRoutes.set(line.trim(), (existingRoutes.get(line.trim()) || 0) + 1);
    }
  }
  for (const { file, line, movedRoute } of records) {
    if (file.endsWith(".ts") || file.endsWith(".tsx")) {
      const code = line.replace(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*")/gu, "");
      for (const { pattern, message } of forbiddenPatterns) {
        if (pattern.source.includes("@ts-")) {
          if (/^\s*\/\/\s*@ts-(?:ignore|expect-error)\b/u.test(line)) problems.push(`${file}: ${message}: ${line.trim()}`);
        } else if (pattern.test(code)) problems.push(`${file}: ${message}: ${line.trim()}`);
      }
    }
    const appExport = line.match(/^\s*export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/u);
    if (file === "services/control-plane/src/app.ts" && appExport && !appExportAllowlist.has(appExport[1])) problems.push(`${file}: new exported domain functions must live in a route/domain module, not app.ts`);
    if (file === "services/control-plane/src/app.ts" && appRoutePattern.test(line) && !movedRoute && !exemptRoutes.has(line.trim())) {
      const existing = existingRoutes.get(line.trim()) || 0;
      if (existing > 0) existingRoutes.set(line.trim(), existing - 1);
      else problems.push(`${file}: new HTTP routes must be registered from services/control-plane/src/routes`);
    }
  }
  return [...new Set(problems)];
}

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? null : process.argv[index + 1] || null;
}

const staged = process.argv.includes("--staged");
const allFiles = process.argv.includes("--all");
const base = argValue("--base");
const head = argValue("--head");
const baselinePath = argValue("--baseline");
const explicitFiles = process.argv.slice(2).filter((arg, index, args) => !arg.startsWith("--") && args[index - 1] !== "--base" && args[index - 1] !== "--head" && args[index - 1] !== "--baseline");
if ((base && !head) || (!base && head)) throw new Error("--base and --head must be supplied together");
if ((base || head) && (staged || allFiles || explicitFiles.length)) throw new Error("--base/--head cannot be combined with local scope options");

const baseline = loadBaseline(baselinePath);
const isRevisionRange = Boolean(base && head);
const isInitialImport = isRevisionRange && base === git(["hash-object", "-t", "tree", "--stdin"]).trim();
const records = explicitFiles.length ? filesFromArgs(explicitFiles) : allFiles ? filesFromArgs(nullSeparatedPaths(git(["-c", "core.quotepath=false", "ls-files", "-z"]))) : isRevisionRange ? changedLinesFromGit({ base, head }) : staged ? changedLinesFromGit({ staged: true }) : [...changedLinesFromGit({ staged: true }), ...changedLinesFromGit({}), ...untrackedRecords()];
const changedFiles = explicitFiles.length
  ? new Set(explicitFiles.map((file) => normalizePath(path.relative(repoRoot, path.resolve(file)))).filter(isMaintainedPath))
  : allFiles
    ? new Set(monolithFiles)
    : isRevisionRange
      ? changedFilesFromGit({ base, head })
      : staged
        ? changedFilesFromGit({ staged: true })
        : new Set([...changedFilesFromGit({ staged: true }), ...changedFilesFromGit({}), ...changedFilesFromGit({ includeUntracked: true })]);
const budgetRevisions = isRevisionRange ? [head] : staged ? ["INDEX"] : explicitFiles.length || allFiles ? [null] : ["INDEX", null];
const localIndexFiles = !isRevisionRange && !staged && !explicitFiles.length && !allFiles
  ? changedFilesFromGit({ staged: true }) : changedFiles;
const problems = [...check(records, baseline), ...budgetRevisions.flatMap((revision) =>
  checkMonolithBudget(baseline, revision === "INDEX" ? localIndexFiles : changedFiles, [revision]))];
if (problems.length) {
  console.error(`Quality gate failed with ${problems.length} issue(s):`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
} else {
  const scope = explicitFiles.length ? "requested files" : allFiles ? "all tracked files" : isRevisionRange ? `${base}..${head}` : staged ? "staged additions" : "staged, unstaged, and untracked source additions";
  console.log(`Quality gate passed (${scope}).`);
}
