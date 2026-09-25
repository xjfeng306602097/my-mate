import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

function valueAfter(flag, args) {
  const index = args.indexOf(flag);
  return index < 0 ? null : args[index + 1] || null;
}

const args = process.argv.slice(2);
const repo = path.resolve(valueAfter("--repo", args) || ".");
const output = valueAfter("--output", args);
const git = (gitArgs) => execFileSync("git", gitArgs, { cwd: repo, encoding: "utf8" }).trimEnd();
const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
const statusLines = status ? status.split(/\r?\n/u) : [];
const modifiedFiles = statusLines.filter((line) => !line.startsWith("??")).length;
const untrackedFiles = statusLines.length - modifiedFiles;
const threshold = Number(process.env.MY_MATE_DIRTY_TREE_WARNING_THRESHOLD || 20);
const snapshot = {
  schema_version: 1,
  generated_at: new Date().toISOString(),
  repository: git(["rev-parse", "--show-toplevel"]),
  branch: git(["branch", "--show-current"]) || null,
  head: git(["rev-parse", "HEAD"]),
  clean: statusLines.length === 0,
  changed_files: statusLines.length,
  modified_files: modifiedFiles,
  untracked_files: untrackedFiles,
  warning_threshold: threshold,
  status_lines: statusLines,
  recommendation: statusLines.length > threshold
    ? "Create a reviewed milestone checkpoint before starting another large change."
    : null,
};

const rendered = `${JSON.stringify(snapshot, null, 2)}\n`;
if (output) {
  const outputPath = path.resolve(repo, output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, rendered, "utf8");
}
process.stdout.write(rendered);
