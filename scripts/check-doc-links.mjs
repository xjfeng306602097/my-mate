import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const docsRoot = path.join(root, "docs");
const fix = process.argv.includes("--fix");
const requireArtifacts = process.argv.includes("--require-artifacts");
// Generated evidence is delivered as release/CI artifacts, not required source.
// Strict evidence audits opt in; missing source/document links always fail.
const artifactRoots = ["output", "tmp", ".tmp", "docs/evidence", "apps/studio/docs/evidence", "apps/desktop/runtime", "apps/desktop/release"];
const markdownFiles = [];

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(target);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) markdownFiles.push(target);
  }
}

function splitTarget(raw) {
  const value = raw.trim().replace(/^<|>$/g, "");
  const hash = value.indexOf("#");
  return hash >= 0 ? { path: value.slice(0, hash), fragment: value.slice(hash + 1) } : { path: value, fragment: null };
}

function isExternal(value) {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(value) || value.startsWith("#");
}

function resolveLocal(file, target) {
  if (/^\/C:\/project\/my-mate\//iu.test(target)) {
    const workspaceRelative = target.replace(/^\/C:\/project\/my-mate\//iu, "");
    return { absolute: path.resolve(root, workspaceRelative), replacement: path.relative(path.dirname(file), path.resolve(root, workspaceRelative)).replaceAll(path.sep, "/") || "." };
  }
  const absolute = path.resolve(path.dirname(file), target);
  return { absolute, replacement: null };
}

for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) markdownFiles.push(path.join(root, entry.name));
}
if (fs.existsSync(docsRoot)) walk(docsRoot);
const failures = [];
let changed = 0;
const missingArtifacts = new Set();
for (const file of markdownFiles) {
  const source = fs.readFileSync(file, "utf8");
  let next = source;
  for (const match of source.matchAll(/\]\(([^)]+)\)/g)) {
    const raw = match[1];
    const { path: targetPath } = splitTarget(raw);
    if (!targetPath || isExternal(targetPath)) continue;
    const resolved = resolveLocal(file, targetPath);
    if (resolved.replacement && fix) {
      const replacement = raw.replace(targetPath, resolved.replacement);
      next = next.replace(`](${raw})`, `](${replacement})`);
    }
    if (outsideRoot(root, resolved.absolute)) {
      failures.push(`${path.relative(root, file)}: link escapes workspace: ${targetPath}`);
    } else if (!fs.existsSync(resolved.absolute)) {
      const relative = path.relative(root, resolved.absolute).replaceAll(path.sep, "/");
      const artifact = artifactRoots.some((directory) => relative === directory || relative.startsWith(`${directory}/`));
      if (artifact && !requireArtifacts) missingArtifacts.add(relative);
      else failures.push(`${path.relative(root, file)}: missing target: ${targetPath}`);
    }
  }
  if (fix && next !== source) {
    fs.writeFileSync(file, next, "utf8");
    changed += 1;
  }
}

function outsideRoot(workspaceRoot, target) {
  const relative = path.relative(workspaceRoot, target);
  return relative.startsWith("..") || path.isAbsolute(relative);
}

if (fix) console.log(`Rewrote absolute local links in ${changed} Markdown files.`);
if (missingArtifacts.size) console.log(`${missingArtifacts.size} generated evidence target(s) unavailable in this checkout; use --require-artifacts to audit evidence completeness.`);
if (failures.length) {
  console.error(`Documentation link check failed (${failures.length} issue(s)).`);
  for (const failure of failures) console.error(failure);
  process.exitCode = 1;
} else {
  console.log(`Documentation link check passed (${markdownFiles.length} Markdown files).`);
}
