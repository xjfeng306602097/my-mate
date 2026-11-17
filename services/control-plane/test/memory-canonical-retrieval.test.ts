import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { MemoryRecord } from "../src/types.js";

const testParent = fileURLToPath(new URL("../../../tmp/", import.meta.url));
fs.mkdirSync(testParent, { recursive: true });
const dataRoot = fs.mkdtempSync(path.join(testParent, "memory-canonical-retrieval-"));
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_SQLITE_PATH = path.join(dataRoot, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "disabled";

const store = await import("../src/memory-store.js");
const retrieval = await import("../src/memory-retrieval-index.js");
const storage = await import("../src/storage-backend.js");
const config = await import("../src/config.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { isMemoryRelationalPrimaryAdapterActive } = await import("../src/relational/memory/primary-store.js");

function writeInOtherProcess(record: MemoryRecord): void {
  const moduleUrl = new URL("../src/relational/memory/primary-store.ts", import.meta.url).href;
  const script = `import fs from 'node:fs';
    const { writePrimaryMemory } = await import(${JSON.stringify(moduleUrl)});
    if (!writePrimaryMemory(JSON.parse(fs.readFileSync(0, 'utf8')))) throw new Error('Primary unavailable');`;
  const result = spawnSync(process.execPath, [
    "--experimental-sqlite", "--import", new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
    "--input-type=module", "--eval", script,
  ], { input: JSON.stringify(record), encoding: "utf8", env: { ...process.env }, windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
}

test("primary Memory remains searchable without mirrors, including rebuild and missed journal exports", async () => {
  const memory = store.createMemory({ content: "canonicalorchid delivery convention", kind: "convention" });
  const cutover = runRelationalCutover({
    databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: dataRoot, domains: ["memory"],
    targetPhase: "relational_primary", updatedBy: "isolated-test",
    runtimeCapabilities: { memory: { reader: true, writer: true,
      isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "isolated test" } },
  });
  assert.equal(cutover.domains[0]!.phase, "relational_primary");
  const backend = storage.getJsonStorageBackend();
  for (const file of backend.listJsonFiles(path.join(config.MEMORIES_DIR, "default"))) backend.removeJson(file);
  assert.equal(store.getMemory(memory.memory_id)?.content, memory.content);
  assert.equal((await retrieval.searchMemoryRetrieval({ query: "canonicalorchid" })).hits[0]?.memory.memory_id, memory.memory_id);
  assert.ok(retrieval.rebuildMemoryRetrievalIndex() >= 1);
  assert.equal((await retrieval.searchMemoryRetrieval({ query: "canonicalorchid" })).hits[0]?.memory.memory_id, memory.memory_id);

  const query = { query: "qxjzzv" };
  assert.equal((await retrieval.searchMemoryRetrievalCached(query)).result.count, 0);
  assert.equal((await retrieval.searchMemoryRetrievalCached(query)).cache_hit, true);
  // Another process commits canonical data while the derived journal/mirror
  // exporter is unavailable. A cached miss must not hide that durable write.
  const newer = { ...memory, content: "qxjzzv delivery convention", version: memory.version + 1 };
  writeInOtherProcess(newer);
  const recovered = await retrieval.searchMemoryRetrievalCached(query);
  assert.equal(recovered.cache_hit, false);
  assert.equal(recovered.result.hits[0]?.memory.content, newer.content);
  assert.equal(recovered.result.hits[0]?.memory.version, newer.version);

  writeInOtherProcess({ ...newer, scope_kind: "agent", scope_id: "other-agent", version: newer.version + 1 });
  assert.equal((await retrieval.searchMemoryRetrievalCached(query)).result.count, 0);
  assert.equal((await retrieval.searchMemoryRetrieval({ ...query, agentId: "other-agent" })).hits[0]?.memory.memory_id, memory.memory_id);
});

test("cached Memory revalidates expiry before TTL and never returns a caller-mutated cached record", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const memory = store.createMemory({
    content: "cacheexpiryviolet preference", kind: "preference", expires_at: new Date(Date.now() + 5_000).toISOString(),
  });
  const query = { query: "cacheexpiryviolet" };
  const initial = await retrieval.searchMemoryRetrievalCached(query, 60);
  assert.equal(initial.result.hits[0]?.memory.memory_id, memory.memory_id);
  initial.result.hits[0]!.memory.content = "caller mutation";
  const warm = await retrieval.searchMemoryRetrievalCached(query, 60);
  assert.equal(warm.cache_hit, true);
  assert.equal(warm.result.hits[0]?.memory.content, memory.content);
  t.mock.timers.tick(6_000);
  const expired = await retrieval.searchMemoryRetrievalCached(query, 60);
  assert.equal(expired.cache_hit, false);
  assert.equal(expired.result.count, 0);
  assert.equal((await retrieval.searchMemoryRetrieval(query)).count, 0);
});
