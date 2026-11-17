/**
 * Coding benchmark CLI. See scripts/bench/README.md.
 *   npm run bench -- --suite local --fixture reference
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const { values } = parseArgs({ options: {
  suite: { type: "string" }, tasks: { type: "string" }, fixture: { type: "string" }, "dry-run": { type: "boolean" },
  only: { type: "string" }, limit: { type: "string" }, "run-id": { type: "string" }, "output-root": { type: "string" },
  "max-tool-rounds": { type: "string" }, "import-swebench": { type: "string" }, commands: { type: "string" }, out: { type: "string" },
  "require-delivery": { type: "boolean", default: false },
} });

if (values["import-swebench"]) {
  assert.ok(values.commands, "--commands <mapping.json> is required with --import-swebench");
  assert.ok(values.out, "--out <tasks.jsonl> is required with --import-swebench");
  const { importSweBenchLite } = await import("./tasks.js");
  const tasks = importSweBenchLite(fs.readFileSync(values["import-swebench"], "utf8"), JSON.parse(fs.readFileSync(values.commands, "utf8")));
  fs.writeFileSync(values.out, tasks.map(task => JSON.stringify(task)).join("\n") + "\n", "utf8");
  console.log(`Imported ${tasks.length} task(s) -> ${values.out}`);
  process.exit(0);
}

const fixtureAgent = values["dry-run"] || values.fixture !== undefined
  ? (values.fixture === "noop" ? "noop" : "reference") as "noop" | "reference" : undefined;
const runId = values["run-id"] || `${fixtureAgent ? "fixture" : "live"}-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
const outputRoot = path.resolve(values["output-root"] || path.join(repoRoot, "output", "bench"));
const dataRoot = fixtureAgent ? fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-bench-data-")) : path.join(outputRoot, runId, "data");
let connectionId: string | undefined;
let model: string | undefined;
if (!fixtureAgent) {
  const { prepareLiveDataDir } = await import("./live-setup.js");
  ({ connectionId, model } = prepareLiveDataDir(dataRoot, repoRoot));
}
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";

const { loadTasksFile } = await import("./tasks.js");
const { loadLocalSuite } = await import("./local-suite.js");
const { runSuite } = await import("./suite.js");
assert.ok(values.suite === "local" || values.tasks, "Pass --suite local or --tasks <file.json|jsonl>.");
let tasks = values.suite === "local" ? loadLocalSuite() : loadTasksFile(path.resolve(values.tasks!));
if (values.only) { const ids = new Set(values.only.split(",")); tasks = tasks.filter(task => ids.has(task.instance_id)); }
if (values.limit) tasks = tasks.slice(0, Number(values.limit));
assert.ok(tasks.length, "No tasks selected.");
const { summary, outputDir } = await runSuite(tasks, {
  runId, outputRoot, fixtureAgent, connectionId, model, scenario: values.suite ?? values.tasks ?? null, log: console.log,
  maxToolRounds: values["max-tool-rounds"] ? Number(values["max-tool-rounds"]) : undefined,
});
console.log(JSON.stringify(summary, null, 2));
console.log(`Results: ${outputDir}`);
const { shutdownLifecycleTracing } = await import("../../src/lifecycle-tracing.js");
await shutdownLifecycleTracing();
process.exit(values["require-delivery"] && summary.delivery_succeeded_count !== summary.total_tasks ? 1 : 0);
