import { execFileSync } from "node:child_process";

const output = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8" }).trimEnd();
const entries = output ? output.split(/\r?\n/u) : [];
const modified = entries.filter((line) => !line.startsWith("??")).length;
const untracked = entries.length - modified;
const threshold = Number(process.env.MY_MATE_DIRTY_TREE_WARNING_THRESHOLD || 20);
const report = {
  clean: entries.length === 0,
  changed_files: entries.length,
  modified_files: modified,
  untracked_files: untracked,
  warning_threshold: threshold,
  recommendation: entries.length > threshold
    ? "Create a reviewed milestone checkpoint before starting another large change."
    : null,
};

console.log(JSON.stringify(report, null, 2));
if (process.argv.includes("--fail-over-threshold") && entries.length > threshold) process.exit(2);
