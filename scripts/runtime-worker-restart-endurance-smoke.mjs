import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetMs = Math.max(1_000, Number(process.env.MY_MATE_RUNTIME_RESTART_ENDURANCE_TARGET_MS || 60_000));
const maxCycles = Math.max(1, Math.min(100, Number(process.env.MY_MATE_RUNTIME_RESTART_ENDURANCE_MAX_CYCLES || 100)));
const maxAttempts = Math.max(1, Math.min(3, Number(process.env.MY_MATE_RUNTIME_RESTART_ENDURANCE_ATTEMPTS || 3)));
const outputArg = process.argv.find((value) => value.startsWith("--output="));
const outputPath = outputArg ? path.resolve(repoRoot, outputArg.slice("--output=".length)) : null;
const startedAt = new Date().toISOString();
const startedMs = Date.now();
const cycles = [];

function parseSmokeResult(stdout) {
  const text = String(stdout || "");
  const matches = [...text.matchAll(/\{\s*"status":\s*"passed"[\s\S]*?\n\}/g)];
  if (!matches.length) return null;
  try {
    return JSON.parse(matches.at(-1)[0]);
  } catch {
    return null;
  }
}

function redact(value) {
  return String(value || "")
    .replace(/("(?:token|worker_token|api_key|secret)"\s*:\s*")[^"]+(")/giu, "$1[REDACTED]$2")
    .replace(/(MY_MATE_(?:WORKER_TOKEN|API_KEY|SECRET)\s*[=:]\s*)[^\s\r\n]+/giu, "$1[REDACTED]")
    .slice(-2000);
}

for (let cycle = 1; cycle <= maxCycles && Date.now() - startedMs < targetMs; cycle += 1) {
  const cycleStarted = Date.now();
  const attempts = [];
  let passed = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "runtime-worker-process-restart-smoke.mjs")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        // Keep every iteration/attempt on a unique loopback port even if a
        // previous process takes a moment to release its listener.
        MY_MATE_RUNTIME_PROCESS_SMOKE_PORT: String(4500 + ((process.pid + cycle * maxAttempts + attempt) % 300)),
      },
      encoding: "utf8",
      windowsHide: true,
    });
    const parsed = parseSmokeResult(result.stdout);
    const attemptPassed = result.status === 0 && parsed?.status === "passed";
    attempts.push({
      attempt,
      duration_ms: Date.now() - cycleStarted,
      exit_code: result.status ?? 1,
      status: attemptPassed ? "passed" : "failed",
      events: parsed?.events || null,
      last_sequence: parsed?.last_sequence || null,
      resumed: parsed?.resumed ?? null,
      stderr_tail: attemptPassed ? null : redact(result.stderr || result.stdout || ""),
    });
    if (attemptPassed) {
      passed = true;
      break;
    }
  }
  cycles.push({ cycle, duration_ms: Date.now() - cycleStarted, status: passed ? "passed" : "failed", attempts });
  if (!passed) break;
}

const elapsedMs = Date.now() - startedMs;
const failed = cycles.find((cycle) => cycle.status !== "passed");
const result = {
  schema_version: 1,
  kind: "my-mate.runtime-worker-restart-endurance-smoke",
  started_at: startedAt,
  completed_at: new Date().toISOString(),
  target_duration_ms: targetMs,
  elapsed_ms: elapsedMs,
  cycles_requested: maxCycles,
  cycles_completed: cycles.filter((cycle) => cycle.status === "passed").length,
  status: failed ? "failed" : "passed",
  long_duration_gate: elapsedMs >= targetMs ? "target_reached" : "target_not_reached",
  scope: "cross-process-control-plane-restart-with-live-runtime-worker",
  docker_sigkill_endurance: "not_run",
  cycles,
};
if (outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}
console.log(JSON.stringify(result, null, 2));
process.exitCode = failed ? 1 : 0;
