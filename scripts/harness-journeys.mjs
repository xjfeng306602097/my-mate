import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { journeys } from "./fixtures/harness-journeys.mjs";
import { sourceBinding } from "./desktop-release-binding.mjs";
import { commandEvidence } from "./verification-evidence.mjs";
import { killTree } from "./lib/headless-smoke-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({ options: { list: { type: "boolean" }, only: { type: "string" }, "include-browser": { type: "boolean" } } });
const requested = values.only === undefined ? null : new Set(values.only.split(",").map(id => id.trim()).filter(Boolean));
if (requested && (!requested.size || [...requested].some(id => !journeys.some(item => item.id === id)))) {
  console.error("Use --list for valid journey IDs; --only accepts comma-separated IDs.");
  process.exit(2);
}
const selected = journeys.filter(item => requested ? requested.has(item.id) : values.list || values["include-browser"] || !item.optional);
if (values.list) {
  console.table(selected.map(({ id, layer, priority, area, optional }) => ({ id, layer, priority, area, default: !optional })));
  process.exit(0);
}

const runId = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${process.pid}`;
const output = path.join(root, "output", "harness-journeys", runId);
const relative = file => path.relative(root, file).replaceAll("\\", "/");
const evidenceRoot = name => path.join(root, "output", name);
const directories = dir => {
  try { return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
};

// These children use local fixture Providers and isolated stores. Don't inherit
// a developer's live Provider routing, auth, ports, data paths, or Node preload.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:MY_MATE_|HEADLESS_SMOKE_|OPENAI_|ANTHROPIC_|DEEPSEEK_|NODE_OPTIONS$|NODE_PATH$)/iu.test(key)));

async function runCheck(journey, check, index) {
  const logPath = path.join(output, `${journey.id}-${index + 1}.log`);
  const cwd = path.join(root, check.cwd || "");
  const nativeDir = check.nativeEvidence ? evidenceRoot(check.nativeEvidence) : null;
  const before = nativeDir ? new Set(directories(nativeDir)) : null;
  const started = Date.now();
  const fd = openSync(logPath, "wx");
  let timedOut = false;
  let errors;
  let code;
  try {
    const child = spawn(process.execPath, check.args, { cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", fd, fd] });
    const timeout = setTimeout(() => { timedOut = true; killTree(child); }, journey.timeout * 1000);
    try {
      code = await new Promise(resolve => {
        child.once("error", error => { errors = error.message; });
        child.once("close", resolve);
      });
    } finally { clearTimeout(timeout); }
  } finally { closeSync(fd); }
  const log = readFileSync(logPath, "utf8");
  const testCount = check.minimumPassed ? Number(log.match(/^# pass (\d+)\r?$/mu)?.[1] || 0) : null;
  let nativeEvidence = null;
  if (nativeDir) {
    const candidates = directories(nativeDir).filter(dir => !before.has(dir));
    // The child logs its own output paths. This ties evidence to this process
    // even when someone is running the underlying probe in another terminal.
    const own = candidates.filter(dir => log.includes(dir));
    const [matched] = own.length === 1 ? own : [];
    if (matched) {
      const file = path.join(nativeDir, matched, check.nativeEvidence === "standalone-multi-agent-e2e" ? "report.json" : "evidence.json");
      try { nativeEvidence = { ...commandEvidence(file, root), ok: JSON.parse(readFileSync(file, "utf8")).ok === true }; }
      catch (error) { errors ||= `Native report could not be read: ${error.code || error.name}`; }
    }
  }
  const reason = timedOut ? "timeout" : errors || (code !== 0 ? "command_failed" :
    testCount !== null && testCount < check.minimumPassed ? "insufficient_assertions" : nativeDir && nativeEvidence?.ok !== true ? "missing_or_failed_native_evidence" : null);
  return { cwd: check.cwd || ".", argv: ["node", ...check.args], duration_ms: Date.now() - started,
    status: reason ? "failed" : "passed", reason, exit_code: code, passed_assertions: testCount,
    log: commandEvidence(logPath, root), native_evidence: nativeEvidence };
}

mkdirSync(output, { recursive: true });
const initialSource = sourceBinding(root);
const results = [];
for (const journey of selected) {
  const { id, checks, ...sample } = journey;
  console.log(`RUN  ${id} (${sample.layer})`);
  if (sample.platform && process.platform !== sample.platform) {
    results.push({ id, ...sample, status: "blocked", reason: `requires ${sample.platform}`, checks: [] });
    console.log(`BLOCKED  ${id}: requires ${sample.platform}`);
    continue;
  }
  const details = [];
  for (const [index, check] of checks.entries()) details.push(await runCheck(journey, check, index));
  const failed = details.find(check => check.status !== "passed");
  results.push({ id, ...sample, status: failed ? "failed" : "passed", reason: failed?.reason || null, checks: details });
  console.log(failed ? `FAIL ${id}: ${failed.reason}; ${failed.log.file}` : `PASS ${id}`);
}
const finalSource = sourceBinding(root);
const sourceStable = finalSource.commit === initialSource.commit && finalSource.source_tree_digest === initialSource.source_tree_digest;
const counts = Object.fromEntries(["passed", "failed", "blocked"].map(status => [status, results.filter(item => item.status === status).length]));
const summary = { schema_version: 1, run_id: runId, model: "offline fixture only", source_binding: initialSource,
  source_stable: sourceStable, final_source_digest: finalSource.source_tree_digest, counts, cases: results };
const file = path.join(output, "summary.json");
writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`Result: ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked; ${relative(file)}`);
if (!sourceStable) console.error("Source changed during the run; rerun against a stable snapshot.");
process.exitCode = sourceStable && counts.passed === results.length ? 0 : 1;
