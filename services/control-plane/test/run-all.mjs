// Parallel test runner for the Control Plane suite.
//
// The previous single-process aggregate (test/all.test.ts) serialized every
// test in one process and no longer finished within the six-minute process
// limit. This runner executes each *.test.ts file in its own process through
// the Node test runner with bounded concurrency, then reruns perf-sensitive
// files serially so timing assertions are not measured under parallel CPU
// contention.
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";

// Files containing wall-clock performance assertions (release evidence).
// They must run without parallel CPU contention to stay meaningful.
const SERIAL_FILES = new Set(["memory-m9.test.ts", "task-checkpoint.test.ts"]);
const PARALLEL_CONCURRENCY = process.platform === "win32" ? 4 : 8;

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

function runNode(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      cwd: packageRoot,
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

const baseArgs = ["--import", "tsx", "--test", "--test-force-exit"];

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
      if (exitCode !== 0) failed = true;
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

process.exit(parallelExit !== 0 || serialExit !== 0 ? 1 : 0);
