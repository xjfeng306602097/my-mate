import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createMemory, deleteMemory, updateMemory } from "../src/memory-store.js";
import { hardPurgeMemory } from "../src/memory-operations.js";
import { getMemoryRetrievalIndexStatus, memoryRetrievalPathsForTests, searchMemoryRetrieval, searchMemoryRetrievalCached } from "../src/memory-retrieval-index.js";
import { DATA_DIR } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, getStorageRevision, setJsonStorageBackend } from "../src/storage-backend.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isMemoryRelationalPrimaryAdapterActive } from "../src/relational/memory/primary-store.js";
import { resetTestRoot } from "./helpers.js";

test("a locked retrieval index yields to HTTP, times out once, and recovers after release", { timeout: 20_000 }, async () => {
  resetTestRoot();
  const memory = createMemory({ content: "Quasar release checks require evidence." });
  await getMemoryRetrievalIndexStatus();
  const previousTimeout = process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS;
  const server = http.createServer((_req, res) => res.end("responsive"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const lock = spawn(process.env.MY_MATE_STORAGE_PYTHON || (process.platform === "win32" ? "python" : "python3"), ["-u", "-c",
    "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('BEGIN EXCLUSIVE'); print('locked',flush=True); sys.stdin.read(); c.rollback()",
    memoryRetrievalPathsForTests().database], { windowsHide: true });
  try {
    await Promise.race([once(lock.stdout, "data"), once(lock, "error").then(([error]) => { throw error; })]);
    process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS = "1000";
    let settled = false;
    const started = Date.now();
    const result = searchMemoryRetrieval({ query: "Quasar", principalId: "owner" })
      .then(() => null, error => error).finally(() => { settled = true; });
    const queued = searchMemoryRetrieval({ query: "evidence", principalId: "owner" }).then(() => null, error => error);
    const health = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    assert.equal(await health.text(), "responsive");
    assert.equal(settled, false, "the HTTP callback must run while SQLite is still locked");
    assert.equal((await result)?.code, "memory_retrieval_timeout");
    assert.equal((await queued)?.code, "memory_retrieval_timeout", "queue waiting is included in the same deadline");
    assert.ok(Date.now() - started < 4_000, "timeout must not rebuild and wait for a second locked query");
    lock.stdin.end();
    await once(lock, "close");
    delete process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS;
    const recovered = await searchMemoryRetrieval({ query: "Quasar", principalId: "owner" });
    assert.equal(recovered.hits[0]?.memory.memory_id, memory.memory_id);
    const parallel = await Promise.all(Array.from({ length: 4 }, () => searchMemoryRetrieval({ query: "Quasar", principalId: "owner" })));
    assert.ok(parallel.every(value => value.hits[0]?.memory.memory_id === memory.memory_id));
  } finally {
    if (lock.exitCode === null) { lock.stdin.end(); lock.kill(); }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previousTimeout === undefined) delete process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS;
    else process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS = previousTimeout;
  }
});

test("a cold SQLite search reads the canonical corpus at most twice", async t => {
  resetTestRoot();
  const oldPath = process.env.MY_MATE_SQLITE_PATH;
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage", "control-plane.sqlite3");
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  try {
    const memory = createMemory({ content: "Aster stable revision evidence." });
    await getMemoryRetrievalIndexStatus();
    const backend = getJsonStorageBackend();
    const directory = path.join(DATA_DIR, "memories", "default");
    const list = backend.listJsonFiles.bind(backend);
    const read = backend.readJson.bind(backend);
    let scans = 0;
    let reads = 0;
    t.mock.method(backend, "listJsonFiles", (target: string) => {
      if (path.resolve(target) === directory) scans += 1;
      return list(target);
    });
    t.mock.method(backend, "readJson", <T>(file: string): T => {
      if (path.dirname(path.resolve(file)) === directory) reads += 1;
      return read<T>(file);
    });
    const result = await searchMemoryRetrievalCached({ query: "Aster", principalId: "owner" });
    assert.equal(result.cache_hit, false);
    assert.equal(result.result.hits[0]?.memory.memory_id, memory.memory_id);
    assert.ok(scans > 0 && scans <= 2, `one cold search scanned the canonical corpus ${scans} times`);
    assert.ok(reads > 0 && reads <= 2, `one cold search read its canonical record ${reads} times`);
  } finally {
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    if (oldPath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = oldPath;
  }
});

for (const primary of [false, true]) test(`SQLite cache skips scans and invalidates external ${primary ? "relational" : "KV"} writes`, async t => {
  resetTestRoot();
  const oldPath = process.env.MY_MATE_SQLITE_PATH;
  const databasePath = path.join(DATA_DIR, "_storage", "control-plane.sqlite3");
  process.env.MY_MATE_SQLITE_PATH = databasePath;
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  try {
    const memory = createMemory({ content: "Nebula release evidence." });
    if (primary) runRelationalCutover({ databasePath, dataDir: DATA_DIR, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "test",
      runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "cache invalidation test" } } });
    const query = { query: "Nebula", principalId: "owner" };
    assert.equal((await searchMemoryRetrievalCached(query)).cache_hit, false);
    const scan = t.mock.method(getJsonStorageBackend(), "listJsonFiles", () => { throw new Error("cache hit must not scan canonical files"); });
    assert.equal((await searchMemoryRetrievalCached(query)).cache_hit, true);
    scan.mock.restore();
    const localRevision = getStorageRevision();
    const external = openRelationalDatabase(databasePath);
    try {
      if (primary) external.prepare("UPDATE memories SET content=?,current_version=current_version+1 WHERE memory_id=?").run("Nebula external revision.",memory.memory_id);
      else external.prepare("UPDATE json_records SET json_text=json_set(json_text,'$.content',?,'$.version',2) WHERE parent_path=? AND name=?")
        .run("Nebula external revision.","memories/default",`${memory.memory_id}.json`);
    } finally { external.close(); }
    assert.equal(getStorageRevision(),localRevision,"external commits must be detected independently of local mutation counters");
    const refreshed = await searchMemoryRetrievalCached(query);
    assert.equal(refreshed.cache_hit,false);
    assert.equal(refreshed.result.hits[0]?.memory.content,"Nebula external revision.");
    assert.equal((await searchMemoryRetrievalCached(query)).cache_hit,true);
    const deletion = openRelationalDatabase(databasePath);
    try {
      if (primary) deletion.prepare("UPDATE memories SET status='deleted',current_version=current_version+1 WHERE memory_id=?").run(memory.memory_id);
      else deletion.prepare("UPDATE json_records SET json_text=json_set(json_text,'$.status','deleted','$.version',3) WHERE parent_path=? AND name=?")
        .run("memories/default",`${memory.memory_id}.json`);
    } finally { deletion.close(); }
    const afterDelete = await searchMemoryRetrievalCached(query);
    assert.equal(afterDelete.cache_hit,false);
    assert.equal(afterDelete.result.hits.some(hit => hit.memory.memory_id === memory.memory_id),false);
    const privateMemory = createMemory({ content: "Private PANDA preference.",scope_kind:"user",scope_id:"private-owner",sensitivity:"private" });
    const privateQuery = { query:"PANDA",principalId:"private-owner" };
    assert.equal((await searchMemoryRetrievalCached(privateQuery)).result.hits[0]?.memory.memory_id,privateMemory.memory_id);
    assert.equal((await searchMemoryRetrievalCached(privateQuery)).cache_hit,true);
    assert.equal((await searchMemoryRetrievalCached({ ...privateQuery,principalId:"other-owner" })).result.hits.length,0);
    hardPurgeMemory(privateMemory.memory_id);
    assert.equal((await searchMemoryRetrievalCached(privateQuery)).result.hits.length,0);
  } finally {
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    if(oldPath===undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH=oldPath;
  }
});

for (const primary of [false, true]) test(`SQLite ${primary ? "relational" : "KV"} retrieval rechecks records changed while an embedding request is in flight`, async () => {
  resetTestRoot();
  const oldPath = process.env.MY_MATE_SQLITE_PATH;
  const embeddingEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("MY_MATE_MEMORY_EMBEDDING_")));
  for (const key of Object.keys(embeddingEnvironment)) delete process.env[key];
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR, "_storage", "control-plane.sqlite3");
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  const stable = createMemory({ content: "Linden unchanged release evidence." });
  const changed = createMemory({ content: "Linden obsolete release evidence." });
  const deleted = createMemory({ content: "Linden deleted release evidence." });
  const rebound = createMemory({ content: "Linden reassigned release evidence." });
  if (primary) runRelationalCutover({ databasePath: process.env.MY_MATE_SQLITE_PATH!, dataDir: DATA_DIR, domains: ["memory"], targetPhase: "relational_primary", updatedBy: "test",
    runtimeCapabilities: { memory: { reader: true, writer: true, isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }), evidence: "embedding in-flight visibility test" } } });
  let mutated = false;
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { input: string[] };
      if (!mutated && payload.input.length === 1 && payload.input[0] === "Linden") {
        mutated = true;
        updateMemory(changed.memory_id, { content: "Linden current release evidence." });
        deleteMemory(deleted.memory_id);
        updateMemory(rebound.memory_id, { scope_kind: "agent", scope_id: "another-agent" });
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: payload.input.map((_text, index) => ({ index, embedding: [1, 0] })) }));
    });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "openai-compatible";
    process.env.MY_MATE_MEMORY_EMBEDDING_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.MY_MATE_MEMORY_EMBEDDING_MODEL = "in-flight-test";
    const result = await searchMemoryRetrievalCached({ query: "Linden", principalId: "owner" });
    assert.equal(mutated, true, "mutations must occur before the query-vector response returns");
    assert.equal(result.result.retrieval, "hybrid_lexical_embedding_v1");
    assert.deepEqual(result.result.hits.map(hit => hit.memory.memory_id), [stable.memory_id]);
    const next = await searchMemoryRetrievalCached({ query: "Linden", principalId: "owner" });
    assert.equal(next.cache_hit, false, "an in-flight mutation must prevent caching the earlier result");
    assert.deepEqual(new Set(next.result.hits.map(hit => hit.memory.memory_id)), new Set([stable.memory_id, changed.memory_id]));
    assert.equal(next.result.hits.find(hit => hit.memory.memory_id === changed.memory_id)?.memory.content, "Linden current release evidence.");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) if (key.startsWith("MY_MATE_MEMORY_EMBEDDING_")) delete process.env[key];
    Object.assign(process.env, embeddingEnvironment);
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    if (oldPath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = oldPath;
  }
});

test("SQLite cache expires at memory validity boundaries even without a storage write", async t => {
  resetTestRoot();
  const oldPath = process.env.MY_MATE_SQLITE_PATH;
  process.env.MY_MATE_SQLITE_PATH = path.join(DATA_DIR,"_storage","control-plane.sqlite3");
  setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  try {
    const expiring = createMemory({ content: "Quasar expiry evidence.", expires_at: new Date(start+2_000).toISOString() });
    const future = createMemory({ content: "Quasar future evidence.", valid_from: new Date(start+2_000).toISOString() });
    const query = { query: "Quasar", principalId: "owner" };
    const before = await searchMemoryRetrievalCached(query,60);
    assert.deepEqual(before.result.hits.map(x=>x.memory.memory_id),[expiring.memory_id]);
    assert.equal((await searchMemoryRetrievalCached(query,60)).cache_hit,true);
    t.mock.timers.tick(3_000);
    const after = await searchMemoryRetrievalCached(query,60);
    assert.equal(after.cache_hit,false);
    assert.deepEqual(after.result.hits.map(x=>x.memory.memory_id),[future.memory_id]);
  } finally {
    t.mock.timers.reset();
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    if(oldPath===undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH=oldPath;
  }
});
