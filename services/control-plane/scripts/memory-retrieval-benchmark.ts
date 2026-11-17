import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";

const { values } = parseArgs({ options: { sizes: { type: "string", default: "1000,10000,50000" }, samples: { type: "string", default: "5" },
  relational: { type: "boolean", default: false }, baseline: { type: "string" }, out: { type: "string" } } });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-retrieval-bench-"));
process.env.MY_MATE_DATA_DIR = scratch;
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
for (const key of Object.keys(process.env)) if (key.startsWith("MY_MATE_MEMORY_EMBEDDING_")) delete process.env[key];
const config = await import("../src/config.js");
const storage = await import("../src/storage-backend.js");
const { createMemory } = await import("../src/memory-store.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { isMemoryRelationalPrimaryAdapterActive } = await import("../src/relational/memory/primary-store.js");
let index = await import("../src/memory-retrieval-index.js");
if (values.baseline) {
  const source = fs.readFileSync(path.resolve(values.baseline), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
    .replace(/(from\s+["'])(\.[^"']+)(["'])/gu, (_match, prefix, specifier, suffix) => {
      const target = path.resolve(import.meta.dirname, "../src", specifier.replace(/\.js$/u, ".ts"));
      return prefix + pathToFileURL(target).href + suffix;
    });
  const target = path.join(scratch, "baseline.mjs");
  fs.writeFileSync(target, compiled);
  index = await import(pathToFileURL(target).href);
}
const server = http.createServer((_req, res) => res.end("ok"));
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const health = `http://127.0.0.1:${(server.address() as { port: number }).port}/health`;
const quantile = (values: number[], ratio: number) => [...values].sort((a,b) => a-b)[Math.max(0, Math.ceil(values.length*ratio)-1)];
const cases: unknown[] = [];
try {
  for (const count of values.sizes!.split(",").map(Number)) {
    assert.ok(Number.isSafeInteger(count) && count > 0);
    const directory = path.join(scratch, String(count));
    config.overrideDataDir(directory);
    process.env.MY_MATE_SQLITE_PATH = path.join(directory, "_storage", "control-plane.sqlite3");
    storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
    const seed = createMemory({ content: "Benchmark seed", scope_kind: "workspace", scope_id: "default" });
    // Bulk synthetic corpus setup is excluded from measurements. Production
    // mutations remain covered by retrieval/privacy integration tests.
    storage.runJsonStorageTransaction(() => {
      for (let i=0;i<count;i++) {
        const record = { ...seed, memory_id: i===0 ? seed.memory_id : `mem_bench_${i}`,
          content: `Orbit project ${i} release evidence requires review and regression tests. Record ${i}.`, tags: [`project-${i%17}`] };
        storage.getJsonStorageBackend().writeJson(path.join(config.MEMORIES_DIR, "default", `${record.memory_id}.json`), record);
      }
    });
    if (values.relational) runRelationalCutover({
      databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: directory, domains: ["memory"],
      targetPhase: "relational_primary", updatedBy: "memory-retrieval-benchmark",
      runtimeCapabilities: { memory: { reader: true, writer: true,
        isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "isolated synthetic benchmark" } },
    });
    index.rebuildMemoryRetrievalIndex();
    const measured: Array<{ retrieval_ms: number; health_probe_ms: number; cache_hit: boolean }> = [];
    const samples = Number(values.samples);
    assert.ok(Number.isSafeInteger(samples) && samples > 0);
    for (let sample=0;sample<samples;sample++) {
      const started = performance.now();
      // Both operations share this event loop: report time from scheduling the
      // health probe, including any synchronous retrieval that delays it.
      const probe = new Promise<number>((resolve,reject) => setTimeout(() => {
        http.get(health, response => { response.resume(); response.on("end", () => resolve(performance.now()-started)); }).on("error",reject);
      },0));
      const result = await index.searchMemoryRetrievalCached({ query: "Orbit release evidence", principalId: "bench-owner", limit: 8 },60);
      const elapsed = performance.now()-started;
      assert.ok(result.result.count>0);
      measured.push({ retrieval_ms: elapsed, health_probe_ms: await probe, cache_hit: result.cache_hit });
    }
    const result = { count, samples, cold_ms: measured[0]!.retrieval_ms,
      warm_median_ms: quantile(measured.slice(1).map(x=>x.retrieval_ms),0.5) ?? null,
      health_probe_p95_ms: quantile(measured.map(x=>x.health_probe_ms),0.95), rss_mb: process.memoryUsage().rss/1024/1024, measured };
    cases.push(result);
    console.log(JSON.stringify(result));
  }
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
const report = { version: values.baseline ? "baseline" : "current", generated_at: new Date().toISOString(),
  node: process.version, platform: process.platform, storage_mode: values.relational ? "relational_primary" : "sqlite_kv",
  corpus: `synthetic public workspace memory, ${values.relational ? "relational primary" : "SQLite KV"}`, scratch,
  measurement: "retrieval and scheduled loopback HTTP probe share a Node event loop; samples are not production percentiles", cases };
if(values.out) { fs.mkdirSync(path.dirname(path.resolve(values.out)),{recursive:true}); fs.writeFileSync(values.out,JSON.stringify(report,null,2)); }
console.log(JSON.stringify({ finished: true, out: values.out }));
