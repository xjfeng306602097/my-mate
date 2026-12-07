/**
 * Coding benchmark CLI. See scripts/bench/README.md.
 *   npm run bench -- --suite local --fixture reference
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import type { SuiteOptions } from "./suite.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const { values } = parseArgs({ options: {
  suite: { type: "string" }, tasks: { type: "string" }, fixture: { type: "string" }, "dry-run": { type: "boolean" },
  only: { type: "string" }, limit: { type: "string" }, "run-id": { type: "string" }, "output-root": { type: "string" },
  "max-tool-rounds": { type: "string" }, "import-swebench": { type: "string" }, commands: { type: "string" }, out: { type: "string" },
  "require-delivery": { type: "boolean", default: false },
  "require-pricing": { type: "boolean", default: false },
  "pricing-catalog": { type: "string" },
  connections: { type: "string" },
  "failover-to": { type: "string" },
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
assert.match(runId, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u, "Invalid benchmark run ID.");
const outputRoot = path.resolve(values["output-root"] || path.join(repoRoot, "output", "bench"));
const memoryAB = values.suite === "memory-ab";
assert.ok(memoryAB ? !fixtureAgent && !values.tasks : values.suite === "local" || values.tasks,
  "Pass --suite local, --suite memory-ab (live), or --tasks <file.json|jsonl>.");
const connections = values.connections?.split(",").map(id => id.trim());
const failoverTo = values["failover-to"];
if (failoverTo) assert.ok(!fixtureAgent && !memoryAB && (!connections || connections.length === 1)
  && !process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV, "Failover requires one primary lane and two managed connections.");
const maxToolRounds = values["max-tool-rounds"] ? Number(values["max-tool-rounds"]) : memoryAB ? 8 : undefined;
assert.ok(maxToolRounds === undefined || Number.isInteger(maxToolRounds) && maxToolRounds >= 1, "Invalid tool-round limit.");
if (connections) {
  assert.ok(!fixtureAgent && new Set(connections).size === connections.length, "--connections needs distinct live connection IDs.");
  assert.ok(connections.every(id => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(id)), "Invalid live Provider connection ID.");
  assert.ok(connections.length === 1 || !process.env.MY_MATE_LIVE_PROVIDER_API_KEY_ENV, "Use managed credentials when comparing multiple connections.");
}
if (values["pricing-catalog"]) process.env.MY_MATE_PRICING_CATALOG_PATH = path.resolve(values["pricing-catalog"]);

const dataRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-bench-data-")));
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";

const { shutdownLifecycleTracing } = await import("../../src/lifecycle-tracing.js");
try {
  const { loadTasksFile } = await import("./tasks.js");
  const { loadLocalSuite } = await import("./local-suite.js");
  const { runSuite } = await import("./suite.js");
  const memory = memoryAB ? await import("./memory-ab.js") : undefined;
  const selectedIds = values.only ? new Set(values.only.split(",")) : undefined;
  let tasks = memory ? memory.seedMemoryBenchmark(selectedIds)
    : values.suite === "local" ? loadLocalSuite() : loadTasksFile(path.resolve(values.tasks!));
  if (selectedIds) tasks = tasks.filter(task => selectedIds.has(task.instance_id));
  if (values.limit) tasks = tasks.slice(0, Number(values.limit));
  assert.ok(tasks.length, "No tasks selected.");
  const { loadPricingCatalog } = await import("../../src/evaluation/pricing/catalog.js");
  const pricingCatalog = loadPricingCatalog();
  const lanes = [];
  for (const id of connections ?? [undefined]) {
    let route;
    if (!fixtureAgent) {
      const { prepareLiveDataDir } = await import("./live-setup.js");
      try { route = prepareLiveDataDir(dataRoot, repoRoot, id); }
      catch (error) {
        if (!connections) throw error;
        lanes.push({ connection_id: id, status: "unavailable", error: error instanceof Error ? error.message : String(error) });
        process.exitCode = 1;
        continue;
      }
    }
    let routeOptions: Pick<SuiteOptions, "modelRoutingPolicy" | "fetchImpl"> = {};
    let injectedFailures = 0;
    if (failoverTo && route) {
      const { prepareLiveDataDir } = await import("./live-setup.js");
      const { providerFetchWithRetry } = await import("../../src/provider-fetch.js");
      const fallback = prepareLiveDataDir(dataRoot, repoRoot, failoverTo);
      const primary = route;
      assert.ok(primary.origin && fallback.origin && fallback.provider !== primary.provider && fallback.origin !== primary.origin,
        "Failover needs distinct Provider origins.");
      routeOptions = {
        modelRoutingPolicy: { routing_mode: "preferred", routing_preference: "balanced", fallback_models: [], allow_model_escalation: false,
          fallback_routes: [{ connection_id: fallback.connectionId, model: fallback.model }] },
        fetchImpl: (request, init) => {
          const url = new URL(request instanceof Request ? request.url : request);
          if (url.origin !== primary.origin) return providerFetchWithRetry(request, init);
          injectedFailures += 1;
          return Promise.resolve(new Response("Benchmark primary failure injected locally", { status: 503 }));
        },
      };
    }
    for (const recall of memoryAB ? [false, true] : [undefined]) {
      const variant = recall === undefined ? undefined : recall ? "memory-on" : "memory-off";
      const laneRunId = [runId, id, variant].filter(Boolean).join("-");
      const { summary, results, outputDir } = await runSuite(tasks, {
        runId: laneRunId, outputRoot, fixtureAgent, ...route, ...routeOptions, memoryRecall: recall,
        scenario: values.suite ?? values.tasks ?? null, log: console.log, maxToolRounds, pricingCatalog, streamOutput: !fixtureAgent,
      });
      console.log(JSON.stringify(summary, null, 2));
      console.log(`Results: ${outputDir}`);
      const delivered = summary.delivery_succeeded_count === summary.total_tasks;
      const controlled = recall === undefined || results.every(result => result.memory_recall_status === (recall ? "available" : "not_requested"));
      const failoverVerified = !failoverTo || (injectedFailures > 0 && results.every(result => result.cost?.rounds.some(round => round.connection_id === failoverTo)));
      const pricingVerified = !values["require-pricing"] || summary.cost_completeness === "complete";
      const passed = controlled && failoverVerified && pricingVerified && (recall === false ? summary.delivery_succeeded_count === 0 : delivered);
      lanes.push({ connection_id: route?.connectionId, variant, status: passed ? "passed" : "failed", summary,
        memory: memory?.memoryBenchmarkMetrics(results),
        failover: failoverTo ? { target: failoverTo, injected_primary_failures: injectedFailures, verified: failoverVerified } : undefined });
      if ((values["require-delivery"] || values["require-pricing"] || memoryAB || failoverTo) && !passed) process.exitCode = 1;
    }
  }
  if (connections || memoryAB || failoverTo) {
    fs.mkdirSync(outputRoot, { recursive: true });
    fs.writeFileSync(path.join(outputRoot, `${runId}-comparison.json`), JSON.stringify({
      run_id: runId, task_ids: tasks.map(task => task.instance_id), task_digest: createHash("sha256").update(JSON.stringify(tasks)).digest("hex"),
      max_tool_rounds: maxToolRounds ?? null, pricing_catalog: { id: pricingCatalog.catalog_id, version: pricingCatalog.catalog_version }, lanes,
    }, null, 2) + "\n");
  }
} finally {
  await shutdownLifecycleTracing();
  assert.equal(path.dirname(dataRoot), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(dataRoot).startsWith("my-mate-bench-data-"));
  await fs.promises.rm(dataRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
process.exit(process.exitCode ?? 0);
