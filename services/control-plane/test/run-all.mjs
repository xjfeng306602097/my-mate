// Parallel test runner for the Control Plane suite.
//
// The previous single-process aggregate (test/all.test.ts) serialized every
// test in one process and no longer finished within the six-minute process
// limit. This runner executes each *.test.ts file in its own process through
// the Node test runner with bounded concurrency, then reruns perf-sensitive
// files serially so timing assertions are not measured under parallel CPU
// contention.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

// Files containing wall-clock performance assertions (release evidence).
// They must run without parallel CPU contention to stay meaningful.
const SERIAL_FILES = new Set(["memory-m9.test.ts", "task-checkpoint.test.ts", "agent-dag-restart-process.test.ts", "agent-dag-long-task-e2e.test.ts"]);
const DEFAULT_CONCURRENCY = process.platform === "win32" ? 4 : 8;
const requestedConcurrency = Number.parseInt(process.env.MY_MATE_TEST_CONCURRENCY ?? "", 10);
// Lower this on memory-constrained machines; each test file runs in its own Node process.
const PARALLEL_CONCURRENCY = requestedConcurrency >= 1 && requestedConcurrency <= 32 ? requestedConcurrency : DEFAULT_CONCURRENCY;
const failedFiles = [];
// Fixture MCP drivers must never acquire or resume the user's real desktop
// mutex. Set this before any child imports the process-wide McpHost singleton.
const desktopControlRoot = mkdtempSync(path.join(os.tmpdir(), "my-mate-test-desktop-control-"));

const testDir = new URL(".", import.meta.url);
const packageRoot = new URL("..", testDir);

const files = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort();

const parallelFiles = files
  .filter((name) => !SERIAL_FILES.has(name))
  .map((name) => `test/${name}`);
const serialFiles = files
  .filter((name) => SERIAL_FILES.has(name))
  .map((name) => `test/${name}`);

console.log(`Control Plane test runner: ${files.length} files (${parallelFiles.length} parallel, ${serialFiles.length} serial), concurrency ${PARALLEL_CONCURRENCY}`);

function runNode(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      cwd: packageRoot,
      env: { ...process.env, MY_MATE_DESKTOP_CONTROL_DIR: path.join(desktopControlRoot, path.basename(args.at(-1))) },
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

// The relational storage layer imports node:sqlite.  Keep the feature flag in
// the aggregate runner as well as in the focused test commands; otherwise the
// suite silently runs under a runtime that cannot resolve the module and every
// SQLite-backed test fails before collection.
const baseArgs = ["--experimental-sqlite", "--experimental-test-coverage", "--import", "tsx", "--test", "--test-force-exit"];

async function runFiles(files, concurrency) {
  let nextIndex = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      const file = files[index];
      if (!file) return;
      const exitCode = await runNode([...baseArgs, "--test-concurrency=1", file]);
      if (exitCode !== 0) {
        failed = true;
        failedFiles.push(file);
      }
    }
  });
  await Promise.all(workers);
  return failed ? 1 : 0;
}

// Tests mutate process-wide MY_MATE_DATA_DIR through resetTestRoot(). Running
// multiple files inside one Node test process lets one file redirect another
// file's stores and HTTP server. Separate processes preserve bounded parallel
// throughput while keeping every file's mutable globals isolated.
const parallelExit = await runFiles(parallelFiles, PARALLEL_CONCURRENCY);

const serialExit = serialFiles.length
  ? await runFiles(serialFiles, 1)
  : 0;

if (failedFiles.length) {
  console.error(`Failed test files (${failedFiles.length}): ${failedFiles.join(", ")}`);
}

const exitCode = parallelExit !== 0 || serialExit !== 0 ? 1 : 0;
if (!path.resolve(desktopControlRoot).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Invalid test desktop cleanup boundary.");
rmSync(desktopControlRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
console.log(`Control Plane test runner summary: total_files=${files.length} failed_files=${failedFiles.length} exit_code=${exitCode}`);
process.exit(exitCode);
