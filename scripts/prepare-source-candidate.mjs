import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, maintainedSourcePaths, sourceBinding } from "./desktop-release-binding.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const directory = path.join(repo, "output", "source-candidates", stamp);
const branch = `codex/source-candidate-${stamp}`;
const root = path.join(repo, "output", "source-candidates");
if (!directory.startsWith(root + path.sep) || fs.existsSync(directory)) throw new Error("A fresh, isolated source candidate directory is required.");
const before = sourceBinding(repo);
const paths = maintainedSourcePaths(repo);
for (const relative of paths) {
  const file = path.join(repo, ...relative.split("/"));
  if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) {
    throw new Error(`Cannot snapshot a non-regular source file: ${relative}`);
  }
}
fs.mkdirSync(root, { recursive: true });
git(repo, ["worktree", "add", "--detach", directory, before.commit]);
git(directory, ["switch", "-c", branch]);
// HEAD can still track files removed from the original index with --cached.
// Drop every inherited file outside the maintained set before copying source.
const maintained = new Set(paths);
const inherited = git(directory, ["ls-files", "-z"]).split("\0").filter(Boolean);
const excluded = inherited.filter((relative) => !maintained.has(relative));
for (const relative of excluded) {
  const target = path.resolve(directory, ...relative.split("/"));
  if (!target.startsWith(directory + path.sep)) throw new Error("Excluded candidate path escaped its boundary.");
}
if (excluded.length) execFileSync("git", ["rm", "-r", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], {
  cwd: directory, windowsHide: true, stdio: "pipe",
  input: Buffer.from(excluded.map((file) => `:(literal)${file}\0`).join("")),
});
for (const relative of paths) {
  const source = path.join(repo, ...relative.split("/"));
  const target = path.resolve(directory, ...relative.split("/"));
  if (!target.startsWith(directory + path.sep)) throw new Error("Source candidate path escaped its boundary.");
  if (fs.existsSync(source)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  } else if (fs.existsSync(target)) {
    if (!fs.lstatSync(target).isFile()) throw new Error(`Refusing to remove a non-file candidate path: ${relative}`);
    fs.unlinkSync(target);
  }
}
if (JSON.stringify(sourceBinding(repo)) !== JSON.stringify(before)) throw new Error("Source changed while preparing the candidate. Keep the incomplete candidate for inspection.");
// This commit snapshots all existing work, including changes made before this
// task. It is deliberately isolated from the user's branch and index.
git(directory, ["add", "--all"]);
git(directory, ["-c", "commit.gpgsign=false", "commit", "-m", "Snapshot current source for release verification", "-m", "Includes existing workspace changes and current fixes. Local acceptance candidate; no publication or installation."]);
// Normalize the candidate to the bytes a checkout of this commit will use.
execFileSync("git", ["checkout-index", "--all", "--force"], { cwd: directory, windowsHide: true, stdio: "pipe" });
const candidate = sourceBinding(directory);
if (candidate.dirty) throw new Error("The source candidate must be clean before verification.");
if (JSON.stringify(sourceBinding(repo)) !== JSON.stringify(before)) throw new Error("The original workspace changed while committing the isolated candidate.");
const report = { schema_version: 1, directory, branch, original: before, candidate, scope: "Snapshot of all maintained working source, including pre-existing changes. Original branch and index preserved; no push or installation." };
const output = path.join(root, `${stamp}.json`);
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ output, ...report }));
