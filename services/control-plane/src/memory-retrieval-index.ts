import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import {
  MEMORY_RETRIEVAL_INDEX_DIR,
  MEMORIES_DIR,
  SERVICE_ROOT,
} from "./config.js";
import {
  getMemoryEmbeddingProvider,
  memoryEmbeddingProviderStatus,
} from "./memory-embedding-provider.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  MemoryKind,
  MemoryRecord,
  MemoryRetrievalHit,
  MemoryRetrievalIndexStatus,
  MemoryRetrievalResult,
  MemoryScopeKind,
} from "./types.js";
import { nowIso } from "./utils.js";
import { recordMemoryRetrieval } from "./memory-observability.js";
import { deserializeMemoryRecord } from "./memory-encryption.js";
import { listPrimaryMemories } from "./relational/memory/primary-store.js";

interface MemoryJournalRecord {
  schema_version: 1;
  memory_id: string;
  version: number;
  workspace_id: string;
  scope_kind: MemoryRecord["scope_kind"];
  scope_id: string;
  kind: MemoryRecord["kind"];
  sensitivity: MemoryRecord["sensitivity"];
  status: MemoryRecord["status"];
  content: string;
  tags: string[];
  importance: number;
  confidence: number;
  updated_at: string;
  digest: string;
}

interface LocalIndexHit {
  memory_id: string;
  version: number;
  digest: string;
  lexical_score: number;
  semantic_score: number;
  fused_score: number;
  lexical_rank: number | null;
  semantic_rank: number | null;
  matched_by: Array<"lexical" | "ngram">;
}

interface LocalIndexResponse {
  ok?: boolean;
  error?: string;
  hits?: LocalIndexHit[];
  journal_records?: number;
  indexed_records?: number;
  active_records?: number;
  journal_fingerprint?: string;
  index_fingerprint?: string | null;
}

interface EmbeddingCache {
  schema_version: 1;
  fingerprint: string;
  entries: Record<string, { version: number; digest: string; vector: number[] }>;
}

export interface MemoryRetrievalSearchInput {
  query: string;
  workspaceId?: string;
  principalId?: string;
  /** Trusted runtime identity. Omit to exclude Agent-scoped memory. */
  agentId?: string;
  /** Automatic recall supplies a project or null; omitted keeps explicit cross-project search available. */
  projectId?: string | null;
  scopeKind?: MemoryScopeKind;
  scopeId?: string;
  kind?: MemoryKind;
  limit?: number;
  /** Interactive recall caps remote embedding work; explicit search can warm the cache. */
  embeddingBudgetMs?: number;
}

const retrievalCache = new Map<string, {
  generation: number;
  fingerprint: string;
  expiresAt: number;
  result: MemoryRetrievalResult;
}>();
let retrievalGeneration = 0;

function invalidateRetrievalCache(): void {
  retrievalGeneration += 1;
  retrievalCache.clear();
}

function journalPath(): string {
  return path.join(MEMORY_RETRIEVAL_INDEX_DIR, "journal.jsonl");
}

function journalFingerprint(): string {
  return createHash("sha256")
    .update(fs.existsSync(journalPath()) ? fs.readFileSync(journalPath()) : Buffer.alloc(0))
    .digest("hex");
}

function databasePath(): string {
  return path.join(MEMORY_RETRIEVAL_INDEX_DIR, "memory-retrieval.sqlite3");
}

function embeddingCachePath(): string {
  return path.join(MEMORY_RETRIEVAL_INDEX_DIR, "embedding-cache.json");
}

function rebuildMarkerPath(): string {
  return path.join(MEMORY_RETRIEVAL_INDEX_DIR, "last-rebuild.json");
}

function helperPath(): string {
  return path.join(SERVICE_ROOT, "src", "memory-retrieval-sqlite.py");
}

function canonicalDigest(record: MemoryRecord): string {
  return createHash("sha256")
    .update(JSON.stringify([
      record.memory_id,
      record.version,
      record.workspace_id,
      record.scope_kind,
      record.scope_id,
      record.kind,
      record.sensitivity,
      record.status,
      record.content,
      record.tags,
      record.updated_at,
      record.importance,
      record.confidence,
      record.valid_from,
      record.valid_until,
      record.expires_at,
      "journal-v2-private-redaction",
    ]))
    .digest("hex");
}

function journalRecord(record: MemoryRecord): MemoryJournalRecord {
  return {
    schema_version: 1,
    memory_id: record.memory_id,
    version: record.version,
    workspace_id: record.workspace_id,
    scope_kind: record.scope_kind,
    scope_id: record.scope_id,
    kind: record.kind,
    sensitivity: record.sensitivity,
    status: record.status,
    content: record.sensitivity === "private" ? "" : record.content,
    tags: record.sensitivity === "private" ? [] : [...record.tags],
    importance: record.importance,
    confidence: record.confidence,
    updated_at: record.updated_at,
    digest: canonicalDigest(record),
  };
}

function rawMemories(workspaceId?: string): MemoryRecord[] {
  const relational = listPrimaryMemories(workspaceId ?? null, { status: "all" });
  if (relational !== undefined) return relational;
  const storage = getJsonStorageBackend();
  const directories = workspaceId ? [path.join(MEMORIES_DIR, encodeURIComponent(workspaceId))] : storage.listDirs(MEMORIES_DIR);
  return directories.flatMap((workspaceDirectory) =>
    storage.listJsonFiles(workspaceDirectory).map((file) =>
      deserializeMemoryRecord(storage.readJson<unknown>(file)).record,
    ),
  );
}

function memoryReader(): typeof rawMemories {
  // Request-local only: callers may mutate returned records, and storage can
  // change while Python or an embedding Provider is running.
  let snapshot: {
    storage: ReturnType<typeof getJsonStorageBackend>;
    directory: string;
    database: string | undefined;
    workspaceId: string | undefined;
    revision: string;
    records: MemoryRecord[];
  } | undefined;
  return (workspaceId) => {
    const storage = getJsonStorageBackend();
    const revision = storage.readRevision?.();
    const database = process.env.MY_MATE_SQLITE_PATH;
    if (revision && snapshot?.revision === revision && snapshot.storage === storage && snapshot.directory === MEMORIES_DIR &&
      snapshot.database === database && snapshot.workspaceId === workspaceId) return snapshot.records;
    snapshot = undefined;
    const records = rawMemories(workspaceId);
    if (revision && storage === getJsonStorageBackend() && revision === storage.readRevision?.()) {
      snapshot = { storage, directory: MEMORIES_DIR, database, workspaceId, revision, records };
    }
    return records;
  };
}

export function appendMemoryRetrievalJournal(record: MemoryRecord): void {
  invalidateRetrievalCache();
  fs.mkdirSync(MEMORY_RETRIEVAL_INDEX_DIR, { recursive: true });
  fs.appendFileSync(journalPath(), `${JSON.stringify(journalRecord(record))}\n`, "utf-8");
}

export function rebuildMemoryRetrievalIndex(): number {
  invalidateRetrievalCache();
  fs.mkdirSync(MEMORY_RETRIEVAL_INDEX_DIR, { recursive: true });
  const records = rawMemories().map(journalRecord);
  const temporary = `${journalPath()}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(
    temporary,
    records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""),
    "utf-8",
  );
  fs.renameSync(temporary, journalPath());
  fs.rmSync(databasePath(), { force: true });
  fs.rmSync(embeddingCachePath(), { force: true });
  fs.writeFileSync(rebuildMarkerPath(), `${JSON.stringify({ rebuilt_at: nowIso(), records: records.length })}\n`, "utf-8");
  return records.length;
}

const execFileAsync = promisify(execFile);
const pythonExecutables = new Map<string, Promise<string>>();
const indexRequests = new Map<string, Promise<void>>();

async function detectPython(): Promise<string> {
  const configured = process.env.MY_MATE_STORAGE_PYTHON?.trim();
  if (configured) return configured;
  const key = process.env.LOCALAPPDATA || "";
  const existing = pythonExecutables.get(key);
  if (existing) return existing;
  const detection = discoverPython();
  pythonExecutables.set(key, detection);
  try { return await detection; }
  catch (error) { pythonExecutables.delete(key); throw error; }
}

async function discoverPython(): Promise<string> {
  const candidates = process.platform === "win32"
    ? [
        ...["Python313", "Python312", "Python311", "Python310"].map((version) =>
          path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", version, "python.exe"),
        ),
        "py",
        "python",
        "python3",
      ]
    : ["python3", "python"];
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
    try {
      await execFileAsync(candidate, ["--version"], { encoding: "utf-8", windowsHide: true, timeout: 2_000 });
      return candidate;
    } catch { /* Try the next installed interpreter. */ }
  }
  throw new Error("Memory retrieval requires Python 3 with SQLite FTS5 support.");
}

function ensureJournal(): boolean {
  if (fs.existsSync(journalPath())) {
    const canonical = listPrimaryMemories(null, { status: "all" });
    if (canonical === undefined) return false;
    // ponytail: compare the current primary snapshot on index access. An
    // incremental database generation can replace this scan at larger scale.
    try {
      const latest = new Map<string, string>();
      for (const line of fs.readFileSync(journalPath(), "utf-8").split("\n")) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line) as MemoryJournalRecord;
        latest.set(entry.memory_id, entry.digest);
      }
      if (latest.size === canonical.length && canonical.every((record) => latest.get(record.memory_id) === canonicalDigest(record))) return false;
    } catch {
      // A partial or corrupt derived journal is rebuilt from the primary.
    }
  }
  rebuildMemoryRetrievalIndex();
  return true;
}

async function runLocalIndex(request: Record<string, unknown>, signal: AbortSignal): Promise<LocalIndexResponse> {
  const command = await detectPython();
  signal.throwIfAborted();
  let stdout: string;
  try {
    const execution = execFileAsync(command, ["-X", "utf8", helperPath()], {
      encoding: "utf-8", windowsHide: true, maxBuffer: 8 * 1024 * 1024, signal,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    execution.child.stdin!.on("error", () => { /* The process result reports early exit or timeout. */ });
    execution.child.stdin!.end(JSON.stringify({
      ...request,
      journal_fingerprint: journalFingerprint(),
      db_path: databasePath(),
      journal_path: journalPath(),
    }));
    ({ stdout } = await execution);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if ((error as { killed?: boolean }).killed && (error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw Object.assign(new Error("Memory retrieval helper timed out."), { code: "memory_retrieval_timeout" });
    }
    throw error;
  }
  const response = JSON.parse(stdout) as LocalIndexResponse;
  if (!response.ok) throw new Error(response.error || "Memory retrieval index failed.");
  return response;
}

async function executeLocalIndex(request: Record<string, unknown>, forceRebuild = false): Promise<{ response: LocalIndexResponse; rebuilt: boolean }> {
  // SQLite synchronization/rebuild is single-writer per derived index. Waiting
  // callers yield to HTTP, Provider streams and cancellation callbacks.
  const key = databasePath();
  const controller = new AbortController();
  const timeoutError = () => Object.assign(new Error("Memory retrieval timed out."), { code: "memory_retrieval_timeout" });
  const timeout = Math.max(100, Math.min(120_000, Number(process.env.MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS) || 30_000));
  const timer = setTimeout(() => controller.abort(timeoutError()), timeout);
  const deadline = new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  const execution = (indexRequests.get(key) || Promise.resolve()).then(async () => {
    controller.signal.throwIfAborted();
    let rebuilt = forceRebuild ? (rebuildMemoryRetrievalIndex(), true) : ensureJournal();
    try { return { response: await runLocalIndex(request, controller.signal), rebuilt }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "memory_retrieval_timeout") throw error;
      rebuildMemoryRetrievalIndex();
      rebuilt = true;
      controller.signal.throwIfAborted();
      return { response: await runLocalIndex(request, controller.signal), rebuilt };
    }
  });
  const settled = execution.then(() => {}, () => {});
  indexRequests.set(key, settled);
  void settled.then(() => { if (indexRequests.get(key) === settled) indexRequests.delete(key); });
  return Promise.race([execution, deadline]).finally(() => clearTimeout(timer));
}

function currentlyValid(record: MemoryRecord, timestamp: string): boolean {
  if (record.status !== "active") return false;
  if (record.valid_from && record.valid_from > timestamp) return false;
  if (record.valid_until && record.valid_until <= timestamp) return false;
  if (record.expires_at && record.expires_at <= timestamp) return false;
  return true;
}

function visibleRecords(input: MemoryRetrievalSearchInput, workspaceId: string, principalId: string, records: MemoryRecord[]): MemoryRecord[] {
  const timestamp = nowIso();
  return records
    .filter((record) => record.workspace_id === workspaceId)
    .filter((record) => currentlyValid(record, timestamp))
    .filter((record) => record.sensitivity !== "restricted")
    .filter((record) => record.scope_kind !== "user" || ownsUserMemory(record.scope_id, principalId))
    .filter((record) => record.scope_kind !== "agent" || Boolean(input.agentId) && record.scope_id === input.agentId)
    .filter((record) => input.projectId === undefined || record.scope_kind !== "project" || record.scope_id === input.projectId)
    .filter((record) => record.sensitivity !== "private" || (record.scope_kind === "user" && ownsUserMemory(record.scope_id, principalId)))
    .filter((record) => !input.scopeKind || record.scope_kind === input.scopeKind)
    .filter((record) => !input.scopeId || record.scope_id === input.scopeId)
    .filter((record) => !input.kind || record.kind === input.kind);
}

function readEmbeddingCache(fingerprint: string): EmbeddingCache {
  try {
    const cache = JSON.parse(fs.readFileSync(embeddingCachePath(), "utf-8")) as EmbeddingCache;
    if (cache.schema_version === 1 && cache.fingerprint === fingerprint && cache.entries) return cache;
  } catch {
    // Derived cache is rebuilt lazily.
  }
  return { schema_version: 1, fingerprint, entries: {} };
}

function writeEmbeddingCache(cache: EmbeddingCache): void {
  fs.mkdirSync(MEMORY_RETRIEVAL_INDEX_DIR, { recursive: true });
  const target = embeddingCachePath();
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(cache)}\n`, "utf-8");
  fs.renameSync(temporary, target);
}

function cosine(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! ** 2;
    rightNorm += right[index]! ** 2;
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

async function embeddingRanks(
  query: string,
  records: MemoryRecord[],
  signal?: AbortSignal,
): Promise<{ ranks: Map<string, number>; scores: Map<string, number>; fallback: boolean }> {
  records = records.filter((record) => record.sensitivity !== "private");
  const provider = getMemoryEmbeddingProvider();
  if (!provider || !query.trim() || !records.length) {
    return { ranks: new Map(), scores: new Map(), fallback: false };
  }
  try {
    const generation = retrievalGeneration;
    const cache = readEmbeddingCache(provider.fingerprint);
    const missing = records.filter((record) => {
      const entry = cache.entries[record.memory_id];
      return !entry || entry.version !== record.version || entry.digest !== canonicalDigest(record);
    });
    for (let offset = 0; offset < missing.length; offset += 32) {
      const batch = missing.slice(offset, offset + 32);
      const vectors = await provider.embed(batch.map((record) => `${record.kind}: ${record.content}\nTags: ${record.tags.join(", ")}`), signal);
      batch.forEach((record, index) => {
        cache.entries[record.memory_id] = {
          version: record.version,
          digest: canonicalDigest(record),
          vector: vectors[index]!,
        };
      });
    }
    const [queryVector] = await provider.embed([query], signal);
    const ordered = records
      .map((record) => [record.memory_id, cosine(queryVector!, cache.entries[record.memory_id]!.vector)] as const)
      .filter(([, score]) => score > 0)
      .sort((left, right) => right[1] - left[1]);
    if (generation === retrievalGeneration) writeEmbeddingCache(cache);
    return {
      ranks: new Map(ordered.map(([memoryId], index) => [memoryId, index + 1])),
      scores: new Map(ordered),
      fallback: false,
    };
  } catch {
    return { ranks: new Map(), scores: new Map(), fallback: true };
  }
}

function searchTerms(value: string): Set<string> {
  const normalized = value.toLowerCase().replace(/\s+/gu, " ").trim();
  const terms = new Set(normalized.split(/[^\p{L}\p{N}]+/u).filter((item) => item.length >= 2));
  const compact = normalized.replace(/[^\p{L}\p{N}]/gu, "");
  for (let index = 0; index < compact.length - 1; index += 1) terms.add(compact.slice(index, index + 2));
  return terms;
}

function privateMemoryRanks(query: string, records: MemoryRecord[]): {
  ranks: Map<string, number>;
  scores: Map<string, number>;
} {
  const queryTerms = searchTerms(query);
  if (!queryTerms.size) return { ranks: new Map(), scores: new Map() };
  const ordered = records
    .filter((record) => record.sensitivity === "private")
    .map((record) => {
      const terms = searchTerms(`${record.content} ${record.tags.join(" ")}`);
      let matches = 0;
      for (const term of queryTerms) if (terms.has(term)) matches += 1;
      return [record.memory_id, matches / queryTerms.size] as const;
    })
    .filter(([, score]) => score > 0)
    .sort((left, right) => right[1] - left[1]);
  return {
    ranks: new Map(ordered.map(([memoryId], index) => [memoryId, index + 1])),
    scores: new Map(ordered),
  };
}

async function searchMemoryRetrievalInternal(input: MemoryRetrievalSearchInput, readMemories: typeof rawMemories): Promise<MemoryRetrievalResult> {
  const activeWorkspaceId = getActiveWorkspaceId();
  const workspaceId = input.workspaceId || activeWorkspaceId || "default";
  if (activeWorkspaceId && input.workspaceId && input.workspaceId !== activeWorkspaceId) {
    throw new Error("WORKSPACE_SCOPE_MISMATCH");
  }
  const principalId = input.principalId || memoryPrincipalId() || "dev-user";
  const limit = Math.min(20, Math.max(1, Math.floor(input.limit || 8)));
  const request = {
    action: "search",
    query: input.query.trim(),
    workspace_id: workspaceId,
    principal_id: principalId,
    agent_id: input.agentId || null,
    ...(input.projectId === undefined ? {} : { project_id: input.projectId }),
    scope_kind: input.scopeKind || null,
    scope_id: input.scopeId || null,
    kind: input.kind || null,
    limit: 500,
  };
  let indexed = await executeLocalIndex(request);
  let records = visibleRecords(input, workspaceId, principalId, readMemories(workspaceId));
  let recordMap = new Map(records.map((record) => [record.memory_id, record]));
  const stale = (indexed.response.hits || []).some((hit) => {
    const record = recordMap.get(hit.memory_id);
    return !record || record.version !== hit.version || canonicalDigest(record) !== hit.digest;
  });
  if (stale) {
    indexed = await executeLocalIndex(request, true);
    records = visibleRecords(input, workspaceId, principalId, readMemories(workspaceId));
    recordMap = new Map(records.map((record) => [record.memory_id, record]));
  }
  const embedding = await embeddingRanks(input.query, records,
    input.embeddingBudgetMs === undefined ? undefined : AbortSignal.timeout(input.embeddingBudgetMs));
  // Embedding can await external I/O. A record deleted, expired or rebound
  // while it was in flight must not be returned with its earlier visibility.
  const currentRecords = new Map(visibleRecords(input, workspaceId, principalId, readMemories(workspaceId)).map((record) => [record.memory_id, record]));
  const privateMemory = privateMemoryRanks(input.query, records);
  const embeddingEnabled = Boolean(getMemoryEmbeddingProvider()) && !embedding.fallback;
  const localHits = new Map((indexed.response.hits || []).map((hit) => [hit.memory_id, hit]));
  const candidateIds = new Set([
    ...localHits.keys(),
    ...(embeddingEnabled ? embedding.ranks.keys() : []),
    ...privateMemory.ranks.keys(),
  ]);
  const hits: MemoryRetrievalHit[] = [...candidateIds].flatMap((memoryId) => {
    const original = recordMap.get(memoryId);
    const memory = currentRecords.get(memoryId);
    if (!memory || !original || canonicalDigest(memory) !== canonicalDigest(original)) return [];
    const local = localHits.get(memoryId);
    const embeddingRank = embedding.ranks.get(memoryId) || null;
    const privateRank = privateMemory.ranks.get(memoryId) || null;
    const privateScore = privateMemory.scores.get(memoryId) || 0;
    const fused = (local?.fused_score || 0) +
      (embeddingRank ? 1 / (60 + embeddingRank) : 0) +
      (privateRank ? privateScore + 1 / (60 + privateRank) : 0);
    return [{
      memory,
      evidence: {
        lexical_score: local?.lexical_score || privateScore,
        semantic_score: embeddingEnabled
          ? Number((embedding.scores.get(memoryId) || 0).toFixed(8))
          : local?.semantic_score || 0,
        fused_score: Number(fused.toFixed(8)),
        lexical_rank: local?.lexical_rank || null,
        semantic_rank: embeddingEnabled ? embeddingRank : local?.semantic_rank || privateRank,
        matched_by: [
          ...(local?.matched_by || []),
          ...(embeddingRank ? ["embedding" as const] : []),
          ...(privateRank ? ["ngram" as const] : []),
        ].filter((value, index, values) => values.indexOf(value) === index),
      },
    }];
  }).sort((left, right) => right.evidence.fused_score - left.evidence.fused_score).slice(0, limit);
  return {
    query: input.query.trim(),
    workspace_id: workspaceId,
    count: hits.length,
    retrieval: embeddingEnabled ? "hybrid_lexical_embedding_v1" : "hybrid_lexical_ngram_v1",
    index_rebuilt: indexed.rebuilt,
    embedding_fallback: embedding.fallback,
    hits,
  };
}

export async function searchMemoryRetrieval(input: MemoryRetrievalSearchInput): Promise<MemoryRetrievalResult> {
  return retrieveMemory(input, memoryReader());
}

async function retrieveMemory(input: MemoryRetrievalSearchInput, readMemories: typeof rawMemories): Promise<MemoryRetrievalResult> {
  const startedAt = Date.now();
  try {
    const result = await searchMemoryRetrievalInternal(input, readMemories);
    recordMemoryRetrieval(result, Date.now() - startedAt);
    return result;
  } catch (error) {
    recordMemoryRetrieval(null, Date.now() - startedAt, true);
    throw error;
  }
}

export async function searchMemoryRetrievalCached(
  input: MemoryRetrievalSearchInput,
  ttlSeconds = 60,
): Promise<{ result: MemoryRetrievalResult; cache_hit: boolean }> {
  const activeWorkspaceId = getActiveWorkspaceId();
  const workspaceId = input.workspaceId || activeWorkspaceId || "default";
  if (activeWorkspaceId && input.workspaceId && input.workspaceId !== activeWorkspaceId) {
    throw new Error("WORKSPACE_SCOPE_MISMATCH");
  }
  const principalId = input.principalId || memoryPrincipalId() || "dev-user";
  const readMemories = memoryReader();
  const key = JSON.stringify([
    workspaceId,
    principalId,
    input.agentId || null,
    input.projectId === undefined ? "*" : input.projectId,
    input.query.trim().toLowerCase(),
    input.scopeKind || null,
    input.scopeId || null,
    input.kind || null,
    input.limit || 8,
    input.embeddingBudgetMs ?? null,
    getMemoryEmbeddingProvider()?.fingerprint || null,
  ]);
  const fingerprint = () => {
    const scanRevision = getJsonStorageBackend().readRevision?.() || null;
    const records = readMemories(workspaceId);
    const now = Date.now();
    let nextBoundary = Infinity;
    for (const record of records) {
      if (record.status !== "active") continue;
      for (const date of [record.valid_from, record.valid_until, record.expires_at]) {
        const at = date ? Date.parse(date) : NaN;
        if (at > now) nextBoundary = Math.min(nextBoundary, at);
      }
    }
    const digest = createHash("sha256").update(JSON.stringify(visibleRecords(input, workspaceId, principalId, records).map(canonicalDigest).sort())).digest("hex");
    return { digest, nextBoundary, revision: scanRevision === (getJsonStorageBackend().readRevision?.() || null) ? scanRevision : null };
  };
  const revision = () => getJsonStorageBackend().readRevision?.() || null;
  const cached = retrievalCache.get(key);
  let before: ReturnType<typeof fingerprint> | undefined;
  if (ttlSeconds > 0 && cached && cached.generation === retrievalGeneration && cached.expiresAt > Date.now()) {
    const token = revision() || (before = fingerprint()).digest;
    if (cached.fingerprint === token) return { result: structuredClone(cached.result), cache_hit: true };
  }
  before ||= fingerprint();
  const result = await retrieveMemory(input, readMemories);
  if (ttlSeconds > 0 && !result.embedding_fallback) {
    const after = fingerprint();
    if (after.digest === before.digest) retrievalCache.set(key, {
      generation: retrievalGeneration,
      fingerprint: after.revision || after.digest,
      expiresAt: Math.min(Date.now() + ttlSeconds * 1_000, before.nextBoundary, after.nextBoundary),
      result: structuredClone(result),
    });
  }
  return { result, cache_hit: false };
}

function embeddingCacheCount(): number {
  try {
    const cache = JSON.parse(fs.readFileSync(embeddingCachePath(), "utf-8")) as EmbeddingCache;
    return Object.keys(cache.entries || {}).length;
  } catch {
    return 0;
  }
}

function lastRebuiltAt(): string | null {
  try {
    const marker = JSON.parse(fs.readFileSync(rebuildMarkerPath(), "utf-8")) as { rebuilt_at?: unknown };
    return typeof marker.rebuilt_at === "string" ? marker.rebuilt_at : null;
  } catch {
    return null;
  }
}

export async function getMemoryRetrievalIndexStatus(): Promise<MemoryRetrievalIndexStatus> {
  const workspaceId = getActiveWorkspaceId() || "default";
  const indexed = await executeLocalIndex({
    action: "status",
    workspace_id: workspaceId,
    principal_id: memoryPrincipalId() || "dev-user",
  });
  const embedding = memoryEmbeddingProviderStatus(embeddingCacheCount());
  return {
    schema_version: 1,
    retrieval: embedding.state === "ready" ? "hybrid_lexical_embedding_v1" : "hybrid_lexical_ngram_v1",
    workspace_id: workspaceId,
    journal_records: indexed.response.journal_records || 0,
    indexed_records: indexed.response.indexed_records || 0,
    active_records: indexed.response.active_records || 0,
    journal_fingerprint: journalFingerprint(),
    index_fingerprint: indexed.response.index_fingerprint || null,
    database_bytes: fs.existsSync(databasePath()) ? fs.statSync(databasePath()).size : 0,
    last_rebuilt_at: lastRebuiltAt(),
    embedding,
  };
}

export function memoryRetrievalPathsForTests(): {
  journal: string;
  database: string;
  embeddingCache: string;
} {
  return { journal: journalPath(), database: databasePath(), embeddingCache: embeddingCachePath() };
}
