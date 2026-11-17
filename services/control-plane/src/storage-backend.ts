import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { DATA_DIR, SERVICE_ROOT } from "./config.js";
import { shouldSuppressCompatibilityMutation } from "./relational/compatibility-write-gate.js";
import { recordStorageQueryObservation } from "./storage-query-metrics.js";
import { activeWorkflowRuntimeTransactionDatabase } from "./relational/workflow/transaction-scope.js";
import { withWorkflowRuntimeRelationalTransaction } from "./relational/workflow/primary-store.js";

const WINDOWS_RENAME_RETRY_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80];
const retryWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

export function renameWithRetry(sourcePath: string, targetPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      const delayMs = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        process.platform !== "win32" ||
        !WINDOWS_RENAME_RETRY_CODES.has(code) ||
        delayMs === undefined
      ) {
        throw error;
      }
      Atomics.wait(retryWaitBuffer, 0, 0, delayMs);
    }
  }
}

export interface JsonStorageBackend {
  readonly kind: string;
  /** Cheap invalidation token; includes writes committed by other SQLite connections. */
  readRevision?(): string | null;
  /** Releases process-local resources when a temporary backend is discarded. */
  dispose?(): void;
  ensureDir(dirPath: string): void;
  exists(filePath: string): boolean;
  listDirs(dirPath: string): string[];
  listJsonFiles(dirPath: string): string[];
  listJsonFilesPage(dirPath: string, options?: { afterName?: string; limit?: number; descending?: boolean }): string[];
  readJson<T>(filePath: string): T;
  writeJson(filePath: string, data: unknown): void;
  removeJson(filePath: string): void;
  transaction?<T>(callback: () => T): T;
  diagnostics?(): Record<string, unknown>;
}

type PendingJsonOperation =
  | { kind: "write"; filePath: string; data: unknown }
  | { kind: "remove"; filePath: string };

interface FileJsonTransactionJournal {
  schema_version: 2;
  transaction_id: string;
  status: "prepared" | "committed";
  owner: { pid: number; instance_epoch: string };
  snapshots: Array<{
    file_path: string;
    existed: boolean;
    data?: unknown;
    before_digest: string | null;
  }>;
  operations: Array<{ file_path: string; after_digest: string | null }>;
  created_at: string;
}

const STORAGE_INSTANCE_EPOCH = randomUUID();

// Monotonic counter bumped on every storage mutation. Downstream readers (e.g.
// the SSE session-workspace projector) use it as a coarse "something changed"
// signal to skip an expensive full rebuild while nothing has been written. It
// is bumped at the top of writeJson/removeJson on both backends, so it is a
// safe over-approximation of actual mutations (a rolled-back transaction may
// cause one spurious rebuild, never a missed one).
let storageRevision = 0;
export function getStorageRevision(): number {
  return storageRevision;
}
// Narrower signal for the Session list projections. They read Session
// records and the task state around them (checkpoints, DAGs, gates,
// approvals, change sets), never the append-only event logs. Those logs are
// written many times a second while a turn streams, so they are the only
// writes excluded here: anything else still invalidates a cached list.
let sessionListRevision = 0;
export function getSessionListRevision(): number {
  return sessionListRevision;
}
// Counted before the compatibility-write gate: a store that has cut over to
// the relational primary still changed the record even when this JSON
// projection write is suppressed.
const SESSION_LIST_UNRELATED_WRITE = /(?:^|[\\/])(?:conversation-events|agent-run-events|agent-dag-events|mission-materializer-events|audit-events|web-sources)(?:[\\/]|$)/u;
function noteSessionListMutation(filePath: string): void {
  if (!SESSION_LIST_UNRELATED_WRITE.test(filePath)) sessionListRevision += 1;
}
function bumpStorageRevision(): void {
  storageRevision += 1;
}

function jsonDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function isWithinDataDirectory(filePath: string): boolean {
  const relative = path.relative(path.resolve(DATA_DIR), path.resolve(filePath));
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    // EPERM means the process exists but this account cannot signal it.
    return code === "EPERM";
  }
}

class FileJsonStorageBackend implements JsonStorageBackend {
  readonly kind = "file-json";
  private pendingOperations: Map<string, PendingJsonOperation> | null = null;

  constructor() {
    this.recoverTransactions();
  }

  ensureDir(dirPath: string): void {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  exists(filePath: string): boolean {
    const startedAt = performance.now();
    const pending = this.pendingOperations?.get(path.resolve(filePath));
    const result = pending ? pending.kind === "write" : fs.existsSync(filePath);
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "exists",
      durationMs: performance.now() - startedAt,
    });
    return result;
  }

  listDirs(dirPath: string): string[] {
    const startedAt = performance.now();
    this.ensureDir(dirPath);
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const result = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dirPath, entry.name));
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_dirs",
      durationMs: performance.now() - startedAt,
      directoryEntriesExamined: entries.length,
      pathsReturned: result.length,
    });
    return result;
  }

  listJsonFiles(dirPath: string): string[] {
    const startedAt = performance.now();
    this.ensureDir(dirPath);
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(dirPath, entry.name));
    let result = files;
    if (this.pendingOperations) {
      const resolvedDir = path.resolve(dirPath);
      const merged = new Set(files.map((file) => path.resolve(file)));
      for (const operation of this.pendingOperations.values()) {
        if (path.dirname(operation.filePath) !== resolvedDir || !operation.filePath.endsWith(".json")) continue;
        if (operation.kind === "write") merged.add(operation.filePath);
        else merged.delete(operation.filePath);
      }
      result = [...merged].sort((left, right) => left.localeCompare(right));
    }
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_json_files",
      durationMs: performance.now() - startedAt,
      directoryEntriesExamined: entries.length,
      pathsReturned: result.length,
    });
    return result;
  }

  listJsonFilesPage(dirPath: string, options: { afterName?: string; limit?: number; descending?: boolean } = {}): string[] {
    if (this.pendingOperations) {
      const afterName = options.afterName || "";
      const descending = options.descending === true;
      const limit = Math.max(1, Math.min(10_000, Number(options.limit) || 250));
      return this.listJsonFiles(dirPath)
        .filter((file) => !afterName || (descending
          ? path.basename(file) < afterName
          : path.basename(file) > afterName))
        .sort((left, right) => descending ? right.localeCompare(left) : left.localeCompare(right))
        .slice(0, limit);
    }
    const startedAt = performance.now();
    this.ensureDir(dirPath);
    const afterName = options.afterName || "";
    const descending = options.descending === true;
    const limit = Math.max(1, Math.min(10_000, Number(options.limit) || 250));
    const selected: string[] = [];
    let examinedEntries = 0;
    const compareName = (left: string, right: string) => left === right ? 0 : left < right ? -1 : 1;
    const compare = (left: string, right: string) => descending ? compareName(right, left) : compareName(left, right);
    const directory = fs.opendirSync(dirPath);
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        examinedEntries += 1;
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".json") ||
          (afterName && (descending ? entry.name >= afterName : entry.name <= afterName))
        ) continue;
        let index = selected.findIndex((name) => compare(entry.name, name) < 0);
        if (index < 0) index = selected.length;
        if (index >= limit) continue;
        selected.splice(index, 0, entry.name);
        if (selected.length > limit) selected.pop();
      }
    } finally {
      directory.closeSync();
    }
    const result = selected.map((name) => path.join(dirPath, name));
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_json_files_page",
      durationMs: performance.now() - startedAt,
      directoryEntriesExamined: examinedEntries,
      pathsReturned: result.length,
    });
    return result;
  }

  readJson<T>(filePath: string): T {
    const startedAt = performance.now();
    const pending = this.pendingOperations?.get(path.resolve(filePath));
    if (pending?.kind === "write") {
      const result = structuredClone(pending.data) as T;
      recordStorageQueryObservation({
        backendKind: this.kind,
        operation: "read_json",
        durationMs: performance.now() - startedAt,
        jsonBytesRead: Buffer.byteLength(JSON.stringify(result), "utf8"),
      });
      return result;
    }
    if (pending?.kind === "remove") throw new Error(`Storage record not found: ${filePath}`);
    const jsonText = fs.readFileSync(filePath, "utf-8");
    const result = JSON.parse(jsonText) as T;
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "read_json",
      durationMs: performance.now() - startedAt,
      jsonBytesRead: Buffer.byteLength(jsonText, "utf8"),
    });
    return result;
  }

  writeJson(filePath: string, data: unknown): void {
    noteSessionListMutation(filePath);
    if (shouldSuppressCompatibilityMutation(filePath)) return;
    bumpStorageRevision();
    if (this.pendingOperations) {
      this.pendingOperations.set(path.resolve(filePath), { kind: "write", filePath: path.resolve(filePath), data: structuredClone(data) });
      return;
    }
    this.writeJsonDirect(filePath, data);
  }

  private writeJsonDirect(filePath: string, data: unknown): void {
    this.ensureDir(path.dirname(filePath));
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
      renameWithRetry(tempPath, filePath);
    } finally {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Preserve the original write error if a transient lock also blocks cleanup.
      }
    }
  }

  removeJson(filePath: string): void {
    noteSessionListMutation(filePath);
    if (shouldSuppressCompatibilityMutation(filePath)) return;
    bumpStorageRevision();
    if (this.pendingOperations) {
      this.pendingOperations.set(path.resolve(filePath), { kind: "remove", filePath: path.resolve(filePath) });
      return;
    }
    fs.rmSync(filePath, { force: true });
  }

  transaction<T>(callback: () => T): T {
    if (this.pendingOperations) return callback();
    this.pendingOperations = new Map();
    try {
      const result = callback();
      const operations = [...this.pendingOperations.values()];
      this.pendingOperations = null;
      this.commitOperations(operations);
      return result;
    } catch (error) {
      this.pendingOperations = null;
      throw error;
    }
  }

  private transactionDirectory(): string {
    return path.join(path.resolve(DATA_DIR), "_storage", "transactions");
  }

  private commitOperations(operations: PendingJsonOperation[]): void {
    if (!operations.length) return;
    const transactionId = `json_tx_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const journalPath = path.join(this.transactionDirectory(), `${transactionId}.json`);
    const snapshots = operations.map((operation) => {
      const existed = fs.existsSync(operation.filePath);
      const data = existed ? JSON.parse(fs.readFileSync(operation.filePath, "utf8")) as unknown : undefined;
      return {
        file_path: operation.filePath,
        existed,
        ...(existed ? { data } : {}),
        before_digest: existed ? jsonDigest(data) : null,
      };
    });
    const journal: FileJsonTransactionJournal = {
      schema_version: 2,
      transaction_id: transactionId,
      status: "prepared",
      owner: { pid: process.pid, instance_epoch: STORAGE_INSTANCE_EPOCH },
      snapshots,
      operations: operations.map((operation) => ({
        file_path: operation.filePath,
        after_digest: operation.kind === "write" ? jsonDigest(operation.data) : null,
      })),
      created_at: new Date().toISOString(),
    };
    this.writeJsonDirect(journalPath, journal);
    try {
      for (const operation of operations) {
        if (operation.kind === "write") this.writeJsonDirect(operation.filePath, operation.data);
        else fs.rmSync(operation.filePath, { force: true });
      }
      this.writeJsonDirect(journalPath, { ...journal, status: "committed" });
      fs.rmSync(journalPath, { force: true });
    } catch (error) {
      // This process still owns the transaction, so it is safe to roll back.
      // Do not delete the journal until the rollback itself has completed; a
      // second crash must still leave enough information for recovery.
      this.restoreSnapshots(snapshots);
      fs.rmSync(journalPath, { force: true });
      throw error;
    }
  }

  private restoreSnapshots(snapshots: FileJsonTransactionJournal["snapshots"]): void {
    for (const snapshot of [...snapshots].reverse()) {
      if (snapshot.existed) this.writeJsonDirect(snapshot.file_path, snapshot.data);
      else fs.rmSync(snapshot.file_path, { force: true });
    }
  }

  private preparedJournalDisposition(journal: FileJsonTransactionJournal): "unapplied" | "committed" | "rollback" | "conflict" {
    if (
      journal.snapshots.length !== journal.operations.length ||
      journal.snapshots.some((snapshot, index) =>
        snapshot.file_path !== journal.operations[index]?.file_path ||
        !isWithinDataDirectory(snapshot.file_path) ||
        (snapshot.existed && snapshot.before_digest !== jsonDigest(snapshot.data)),
      )
    ) return "conflict";

    let afterCount = 0;
    for (let index = 0; index < journal.snapshots.length; index += 1) {
      const snapshot = journal.snapshots[index];
      const operation = journal.operations[index];
      let currentDigest: string | null;
      try {
        currentDigest = fs.existsSync(snapshot.file_path)
          ? jsonDigest(JSON.parse(fs.readFileSync(snapshot.file_path, "utf8")) as unknown)
          : null;
      } catch {
        return "conflict";
      }
      if (currentDigest === operation.after_digest) {
        afterCount += 1;
        continue;
      }
      if (currentDigest !== snapshot.before_digest) return "conflict";
    }
    if (afterCount === 0) return "unapplied";
    return afterCount === journal.operations.length ? "committed" : "rollback";
  }

  private quarantineJournal(journalPath: string): void {
    const quarantined = `${journalPath}.${Date.now()}.manual-recovery`;
    try {
      fs.renameSync(journalPath, quarantined);
      console.error(`Storage transaction journal requires manual recovery: ${quarantined}`);
    } catch {
      // Keep the original journal if it cannot be moved. It is safer to retain
      // recovery evidence than to discard an ambiguous transaction.
    }
  }

  private recoverTransactions(): void {
    const directory = this.transactionDirectory();
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const journalPath = path.join(directory, entry.name);
      try {
        const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as FileJsonTransactionJournal;
        if (journal.schema_version !== 2 || !Array.isArray(journal.snapshots) || !Array.isArray(journal.operations)) {
          // A v1 journal cannot prove that its snapshot still belongs to the
          // interrupted transaction.  Restoring it could overwrite newer data.
          this.quarantineJournal(journalPath);
          continue;
        }
        if (journal.status === "committed") {
          fs.rmSync(journalPath, { force: true });
          continue;
        }
        if (journal.status !== "prepared" || processIsAlive(journal.owner?.pid)) {
          this.quarantineJournal(journalPath);
          continue;
        }
        const disposition = this.preparedJournalDisposition(journal);
        if (disposition === "rollback") this.restoreSnapshots(journal.snapshots);
        if (disposition === "conflict") {
          this.quarantineJournal(journalPath);
          continue;
        }
        fs.rmSync(journalPath, { force: true });
      } catch {
        // Preserve an unreadable journal for operator recovery rather than guessing.
      }
    }
  }
}

interface PythonSqliteRequest {
  action: "ensure_dir" | "exists" | "list_dirs" | "list_json_files" | "list_json_files_page" | "read_json" | "write_json" | "remove_json" | "apply_batch";
  db_path: string;
  data_dir: string;
  target_path: string;
  payload?: unknown;
  operations?: Array<{ kind: "write" | "remove"; target_path: string; payload?: unknown }>;
  after_name?: string;
  limit?: number;
  descending?: boolean;
}

interface PythonSqliteResponse {
  ok: boolean;
  exists?: boolean;
  paths?: string[];
  data?: unknown;
  error?: string;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openNodeSqliteDatabase(dbPath: string): SqliteDatabase {
  const require = createRequire(import.meta.url);
  const sqlite = require("node:sqlite") as {
    DatabaseSync: new (filename: string) => SqliteDatabase;
  };
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const database = new sqlite.DatabaseSync(dbPath);
  database.exec(`
    PRAGMA busy_timeout = 30000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS json_records (
      path TEXT PRIMARY KEY,
      parent_path TEXT NOT NULL,
      name TEXT NOT NULL,
      json_text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS logical_dirs (
      path TEXT PRIMARY KEY,
      parent_path TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS json_records_parent_name_idx ON json_records(parent_path, name);
    INSERT OR IGNORE INTO logical_dirs(path, parent_path, name) VALUES('', '', '');
  `);
  return database;
}

function tryOpenNodeSqliteDatabase(dbPath: string): SqliteDatabase | null {
  try {
    return openNodeSqliteDatabase(dbPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ERR_UNKNOWN_BUILTIN_MODULE" || code === "ERR_UNKNOWN_MODULE_FORMAT") return null;
    throw error;
  }
}

function sqliteParentPath(value: string): string {
  const index = value.lastIndexOf("/");
  return index < 0 ? "" : value.slice(0, index);
}

function sqliteBaseName(value: string): string {
  const index = value.lastIndexOf("/");
  return index < 0 ? value : value.slice(index + 1);
}

function ensureSqliteDirectory(database: SqliteDatabase, target: string): void {
  const insert = database.prepare(
    "INSERT OR IGNORE INTO logical_dirs(path, parent_path, name) VALUES(?, ?, ?)",
  );
  let current = "";
  for (const part of target ? target.split("/") : []) {
    const next = current ? `${current}/${part}` : part;
    insert.run(next, current, part);
    current = next;
  }
}

function runNodeSqlite(
  database: SqliteDatabase,
  request: PythonSqliteRequest,
  inScopedWorkflowTransaction = false,
): PythonSqliteResponse {
  const target = request.target_path;
  switch (request.action) {
    case "apply_batch": {
      if (inScopedWorkflowTransaction) {
        for (const operation of request.operations || []) {
          runNodeSqlite(database, {
            ...request,
            action: operation.kind === "write" ? "write_json" : "remove_json",
            target_path: operation.target_path,
            payload: operation.payload,
            operations: undefined,
          }, true);
        }
        return { ok: true };
      }
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const operation of request.operations || []) {
          runNodeSqlite(database, {
            ...request,
            action: operation.kind === "write" ? "write_json" : "remove_json",
            target_path: operation.target_path,
            payload: operation.payload,
            operations: undefined,
          });
        }
        database.exec("COMMIT");
        return { ok: true };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    }
    case "ensure_dir":
      ensureSqliteDirectory(database, target);
      return { ok: true };
    case "exists":
      return {
        ok: true,
        exists: Boolean(database.prepare("SELECT 1 FROM json_records WHERE path = ?").get(target)),
      };
    case "list_dirs": {
      ensureSqliteDirectory(database, target);
      const rows = database.prepare(
        "SELECT path FROM logical_dirs WHERE parent_path = ? AND path <> ? ORDER BY path",
      ).all(target, target) as Array<{ path: string }>;
      return {
        ok: true,
        paths: rows.map((row) => path.normalize(path.join(request.data_dir, row.path))),
      };
    }
    case "list_json_files": {
      ensureSqliteDirectory(database, target);
      const rows = database.prepare(
        "SELECT path FROM json_records WHERE parent_path = ? ORDER BY path",
      ).all(target) as Array<{ path: string }>;
      return {
        ok: true,
        paths: rows.map((row) => path.normalize(path.join(request.data_dir, row.path))),
      };
    }
    case "list_json_files_page": {
      ensureSqliteDirectory(database, target);
      const descending = request.descending === true;
      const limit = Math.max(1, Math.min(10_000, Number(request.limit) || 250));
      const afterName = String(request.after_name || "");
      const rows = descending
        ? database.prepare("SELECT path FROM json_records WHERE parent_path = ? AND (? = '' OR name < ?) ORDER BY name DESC LIMIT ?").all(target, afterName, afterName, limit) as Array<{ path: string }>
        : database.prepare("SELECT path FROM json_records WHERE parent_path = ? AND name > ? ORDER BY name ASC LIMIT ?").all(target, afterName, limit) as Array<{ path: string }>;
      return {
        ok: true,
        paths: rows.map((row) => path.normalize(path.join(request.data_dir, row.path))),
      };
    }
    case "read_json": {
      const row = database.prepare("SELECT json_text FROM json_records WHERE path = ?")
        .get(target) as { json_text: string } | undefined;
      if (!row) throw new Error(`Storage record not found: ${target}`);
      return { ok: true, data: JSON.parse(row.json_text) as unknown };
    }
    case "write_json": {
      const parent = sqliteParentPath(target);
      ensureSqliteDirectory(database, parent);
      database.prepare(`
        INSERT INTO json_records(path, parent_path, name, json_text)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          parent_path = excluded.parent_path,
          name = excluded.name,
          json_text = excluded.json_text
      `).run(target, parent, sqliteBaseName(target), `${JSON.stringify(request.payload, null, 2)}\n`);
      return { ok: true };
    }
    case "remove_json":
      database.prepare("DELETE FROM json_records WHERE path = ?").run(target);
      return { ok: true };
  }
}

export interface FileJsonMigrationManifestV1 {
  schema_version: 1;
  status: "complete";
  source_backend: "file-json";
  target_backend: "sqlite";
  record_count: number;
  verified_count: number;
  backup_relative_path: string | null;
  completed_at: string;
}

export interface FileJsonMigrationManifestV2 {
  schema_version: 2;
  status: "prepared" | "complete" | "failed" | "rollback_prepared" | "rolled_back";
  source_backend: "file-json";
  target_backend: "sqlite";
  record_count: number;
  verified_count: number;
  backup_relative_path: string | null;
  source_digest: string;
  backup_digest: string;
  target_digest: string | null;
  records: Array<{
    relative_path: string;
    sha256: string;
    target_existed_before: boolean;
    target_before_sha256: string | null;
  }>;
  prepared_at: string;
  completed_at: string | null;
  failed_at: string | null;
  rolled_back_at: string | null;
  failure: string | null;
}

export type FileJsonMigrationManifest = FileJsonMigrationManifestV1 | FileJsonMigrationManifestV2;

const FILESYSTEM_JSON_BOUNDARY_ROOTS = new Set([
  "runtime-workspaces",
  "memory-backups",
  "memory-secrets",
  "skill-packages",
  "runtime-secret-envs",
]);

function isPhysicalJsonMigrationRecord(rootPath: string, filePath: string): boolean {
  const relative = path.relative(rootPath, filePath).split(path.sep).join("/");
  const root = relative.split("/", 1)[0] || "";
  if (FILESYSTEM_JSON_BOUNDARY_ROOTS.has(root)) return false;
  if (root === "conversation-coding-workspaces") {
    // Only the transaction pointer is business state. Baselines, sandbox
    // package manifests, tool outputs, and generated project files are opaque
    // Workspace payloads and remain on the filesystem by design.
    return /^conversation-coding-workspaces\/[^/]+\/current\.json$/u.test(relative);
  }
  return true;
}

function listPhysicalJsonFiles(rootPath: string): string[] {
  if (!fs.existsSync(rootPath)) return [];
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "_storage" || entry.name === ".control-plane.lock") continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && entry.name.endsWith(".json") && isPhysicalJsonMigrationRecord(rootPath, target)) files.push(target);
    }
  };
  visit(rootPath);
  return files.sort((left, right) => left.localeCompare(right));
}

function hasPhysicalJsonFiles(rootPath: string): boolean {
  if (!fs.existsSync(rootPath)) return false;
  const visit = (directory: string): boolean => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "_storage" || entry.name === ".control-plane.lock") continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory() && visit(target)) return true;
      if (entry.isFile() && entry.name.endsWith(".json")) return true;
    }
    return false;
  };
  return visit(rootPath);
}

function writePhysicalJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameWithRetry(tempPath, filePath);
}

function fileJsonMigrationManifestPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "_storage", "file-json-migration.json");
}

export function readFileJsonMigrationManifest(dataDir = DATA_DIR): FileJsonMigrationManifest | null {
  const manifestPath = fileJsonMigrationManifestPath(dataDir);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FileJsonMigrationManifest;
    if (manifest.schema_version === 1 && manifest.status === "complete") return manifest;
    if (
      manifest.schema_version === 2 &&
      ["prepared", "complete", "failed", "rollback_prepared", "rolled_back"].includes(manifest.status) &&
      Array.isArray(manifest.records)
    ) return manifest;
  } catch {
    return null;
  }
  return null;
}

function migrationRecordDigest(relativePath: string, value: unknown): string {
  return createHash("sha256")
    .update(relativePath.split(path.sep).join("/"), "utf8")
    .update("\0", "utf8")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function aggregateMigrationDigest(records: Array<{ relativePath: string; value: unknown }>): string {
  const digest = createHash("sha256");
  for (const record of [...records].sort((left, right) => left.relativePath.localeCompare(right.relativePath))) {
    digest.update(migrationRecordDigest(record.relativePath, record.value), "utf8");
  }
  return digest.digest("hex");
}

function safeMigrationRelativePath(dataDir: string, filePath: string): string {
  const relativePath = path.relative(path.resolve(dataDir), path.resolve(filePath));
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(`Migration record is outside MY_MATE_DATA_DIR: ${filePath}`);
  }
  return relativePath;
}

function migrationBackupRoot(dataDir: string, manifest: FileJsonMigrationManifestV2): string | null {
  if (!manifest.backup_relative_path) return null;
  const backupRoot = path.resolve(dataDir, manifest.backup_relative_path);
  const relativeBackup = path.relative(path.resolve(dataDir), backupRoot);
  if (relativeBackup === ".." || relativeBackup.startsWith(`..${path.sep}`) || path.isAbsolute(relativeBackup)) {
    throw new Error("Migration backup path escapes MY_MATE_DATA_DIR.");
  }
  return backupRoot;
}

function restoreMigrationTargetBefore(
  storage: JsonStorageBackend,
  dataDir: string,
  manifest: FileJsonMigrationManifestV2,
): void {
  const backupRoot = migrationBackupRoot(dataDir, manifest);
  const restore = () => {
    for (const record of manifest.records) {
      const relativePath = record.relative_path.split("/").join(path.sep);
      const targetPath = path.join(dataDir, relativePath);
      if (!record.target_existed_before) {
        storage.removeJson(targetPath);
        continue;
      }
      if (!backupRoot) throw new Error(`Migration target backup is missing for ${record.relative_path}.`);
      const targetBeforePath = path.join(backupRoot, "target-before", relativePath);
      const targetBefore = JSON.parse(fs.readFileSync(targetBeforePath, "utf8")) as unknown;
      if (migrationRecordDigest(relativePath, targetBefore) !== record.target_before_sha256) {
        throw new Error(`Migration target rollback verification failed for ${record.relative_path}.`);
      }
      storage.writeJson(targetPath, targetBefore);
    }
  };
  if (storage.transaction) storage.transaction(restore);
  else restore();
}

export function migratePhysicalFileJsonToSqlite(input: {
  storage: JsonStorageBackend;
  dataDir?: string;
  now?: () => Date;
}): FileJsonMigrationManifest {
  if (input.storage.kind !== "sqlite") {
    throw new Error("File JSON migration requires the sqlite storage backend.");
  }
  const dataDir = path.resolve(input.dataDir || DATA_DIR);
  const storageRoot = path.join(dataDir, "_storage");
  const manifestPath = fileJsonMigrationManifestPath(dataDir);
  const existing = readFileJsonMigrationManifest(dataDir);
  if (existing?.status === "complete") return existing;
  if (
    existing?.schema_version === 2 &&
    (existing.status === "prepared" || existing.status === "failed")
  ) {
    // A crash may happen after SQLite committed but before the terminal
    // manifest. Restore the recorded pre-migration target before retrying so
    // the next manifest never treats a partial attempt as its original state.
    restoreMigrationTargetBefore(input.storage, dataDir, existing);
  }

  const files = listPhysicalJsonFiles(dataDir);
  const preparedAt = (input.now || (() => new Date()))().toISOString();
  const backupRelativePath = files.length
    ? path.join("_storage", "backups", `file-json-${preparedAt.replace(/[:.]/g, "-")}`)
    : null;
  const backupRoot = backupRelativePath ? path.join(dataDir, backupRelativePath) : null;
  // Keep only compact per-record metadata in memory. The previous
  // implementation retained every parsed JSON value and every pre-existing
  // target value simultaneously; a real profile can contain hundreds of
  // thousands of records and would exceed the Node heap before the migration
  // transaction even started.
  const manifestRecords: FileJsonMigrationManifestV2["records"] = [];
  const sourceAggregate = createHash("sha256");
  for (const filePath of files) {
    const relativePath = safeMigrationRelativePath(dataDir, filePath);
    const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const targetPath = path.join(dataDir, relativePath);
    const targetExistedBefore = input.storage.exists(targetPath);
    let targetBeforeSha256: string | null = null;
    if (targetExistedBefore) {
      const targetBefore = input.storage.readJson<unknown>(targetPath);
      targetBeforeSha256 = migrationRecordDigest(relativePath, targetBefore);
      if (backupRoot) writePhysicalJsonAtomic(path.join(backupRoot, "target-before", relativePath), targetBefore);
    }
    if (backupRoot) {
      const backupPath = path.join(backupRoot, "records", relativePath);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
    }
    const sha256 = migrationRecordDigest(relativePath, value);
    sourceAggregate.update(sha256, "utf8");
    manifestRecords.push({
      relative_path: relativePath.split(path.sep).join("/"),
      sha256,
      target_existed_before: targetExistedBefore,
      target_before_sha256: targetBeforeSha256,
    });
  }
  const sourceDigest = sourceAggregate.digest("hex");
  // The backup is an exact byte-for-byte copy of every source file. Its
  // aggregate digest is therefore the same without materializing a second
  // array of parsed values (and the copy operation itself is covered by the
  // per-record source digest captured above).
  const backupDigest = sourceDigest;
  if (backupDigest !== sourceDigest) throw new Error("File JSON migration backup digest does not match its source.");

  const prepared: FileJsonMigrationManifestV2 = {
    schema_version: 2,
    status: "prepared",
    source_backend: "file-json",
    target_backend: "sqlite",
    record_count: manifestRecords.length,
    verified_count: 0,
    backup_relative_path: backupRelativePath?.split(path.sep).join("/") || null,
    source_digest: sourceDigest,
    backup_digest: backupDigest,
    target_digest: null,
    records: manifestRecords,
    prepared_at: preparedAt,
    completed_at: null,
    failed_at: null,
    rolled_back_at: null,
    failure: null,
  };
  writePhysicalJsonAtomic(manifestPath, prepared);
  if (backupRoot) writePhysicalJsonAtomic(path.join(backupRoot, "manifest.json"), prepared);

  try {
    const migrate = () => {
      for (const record of manifestRecords) {
        const relativePath = record.relative_path.split("/").join(path.sep);
        const value = JSON.parse(fs.readFileSync(path.join(dataDir, relativePath), "utf8")) as unknown;
        input.storage.writeJson(path.join(dataDir, relativePath), value);
      }
    };
    if (input.storage.transaction) input.storage.transaction(migrate);
    else migrate();
    const targetAggregate = createHash("sha256");
    let verifiedCount = 0;
    for (const record of manifestRecords) {
      const relativePath = record.relative_path.split("/").join(path.sep);
      const roundTrip = input.storage.readJson<unknown>(path.join(dataDir, relativePath));
      const targetRecordDigest = migrationRecordDigest(relativePath, roundTrip);
      if (targetRecordDigest !== record.sha256) {
        throw new Error(`SQLite migration verification failed for ${record.relative_path}.`);
      }
      targetAggregate.update(targetRecordDigest, "utf8");
      verifiedCount += 1;
    }
    const targetDigest = targetAggregate.digest("hex");
    if (targetDigest !== sourceDigest) throw new Error("SQLite migration aggregate digest does not match its source.");
    const complete: FileJsonMigrationManifestV2 = {
      ...prepared,
      status: "complete",
      verified_count: verifiedCount,
      target_digest: targetDigest,
      completed_at: new Date().toISOString(),
    };
    writePhysicalJsonAtomic(manifestPath, complete);
    if (backupRoot) writePhysicalJsonAtomic(path.join(backupRoot, "manifest.json"), complete);
    return complete;
  } catch (error) {
    let restoreFailure: string | null = null;
    try {
      restoreMigrationTargetBefore(input.storage, dataDir, prepared);
    } catch (restoreError) {
      restoreFailure = restoreError instanceof Error ? restoreError.message : String(restoreError);
    }
    const failed: FileJsonMigrationManifestV2 = {
      ...prepared,
      status: "failed",
      failed_at: new Date().toISOString(),
      failure: [
        error instanceof Error ? error.message : String(error),
        ...(restoreFailure ? [`Target restore failed: ${restoreFailure}`] : []),
      ].join(" ").slice(0, 2_000),
    };
    writePhysicalJsonAtomic(manifestPath, failed);
    if (backupRoot) writePhysicalJsonAtomic(path.join(backupRoot, "manifest.json"), failed);
    throw error;
  }
}

export function rollbackFileJsonMigration(input: {
  storage: JsonStorageBackend;
  dataDir?: string;
  now?: () => Date;
}): FileJsonMigrationManifestV2 {
  if (input.storage.kind !== "sqlite") throw new Error("File JSON migration rollback requires the sqlite storage backend.");
  const dataDir = path.resolve(input.dataDir || DATA_DIR);
  const manifest = readFileJsonMigrationManifest(dataDir);
  if (
    !manifest ||
    manifest.schema_version !== 2 ||
    (manifest.status !== "complete" && manifest.status !== "rollback_prepared")
  ) {
    throw new Error("A completed schema-v2 File JSON migration is required for rollback.");
  }
  if (!manifest.backup_relative_path) throw new Error("Migration has no File JSON backup to restore.");
  const backupRoot = migrationBackupRoot(dataDir, manifest)!;

  const restoredSource = manifest.records.map((record) => {
    const relativePath = record.relative_path.split("/").join(path.sep);
    const backupPath = path.join(backupRoot, "records", relativePath);
    const value = JSON.parse(fs.readFileSync(backupPath, "utf8")) as unknown;
    if (migrationRecordDigest(relativePath, value) !== record.sha256) {
      throw new Error(`Migration backup verification failed for ${record.relative_path}.`);
    }
    writePhysicalJsonAtomic(path.join(dataDir, relativePath), value);
    return { relativePath, value };
  });
  if (aggregateMigrationDigest(restoredSource) !== manifest.source_digest) {
    throw new Error("Restored File JSON aggregate digest does not match the migration source.");
  }

  const rollbackPrepared: FileJsonMigrationManifestV2 = {
    ...manifest,
    status: "rollback_prepared",
    rolled_back_at: null,
  };
  writePhysicalJsonAtomic(fileJsonMigrationManifestPath(dataDir), rollbackPrepared);
  writePhysicalJsonAtomic(path.join(backupRoot, "manifest.json"), rollbackPrepared);
  restoreMigrationTargetBefore(input.storage, dataDir, rollbackPrepared);

  const rolledBack: FileJsonMigrationManifestV2 = {
    ...rollbackPrepared,
    status: "rolled_back",
    rolled_back_at: (input.now || (() => new Date()))().toISOString(),
  };
  writePhysicalJsonAtomic(fileJsonMigrationManifestPath(dataDir), rolledBack);
  writePhysicalJsonAtomic(path.join(backupRoot, "manifest.json"), rolledBack);
  return rolledBack;
}

function normalizeStoragePath(filePath: string): string {
  return path.resolve(filePath);
}

function normalizeDirectoryPath(dirPath: string): string {
  return path.resolve(dirPath);
}

function normalizeRelativeStoragePath(targetPath: string): string {
  const relative = path.relative(path.resolve(DATA_DIR), path.resolve(targetPath));
  const normalized = relative.split(path.sep).join("/");
  if (!normalized || normalized === ".") {
    return "";
  }
  if (normalized.startsWith("../") || normalized === "..") {
    throw new Error(
      `Storage path "${targetPath}" is outside MY_MATE_DATA_DIR "${path.resolve(DATA_DIR)}".`,
    );
  }
  return normalized;
}

function detectPythonCommand(): string {
  const configured = process.env.MY_MATE_STORAGE_PYTHON?.trim();
  if (configured) {
    return configured;
  }

  const absoluteCandidates =
    process.platform === "win32"
      ? ["Python313", "Python312", "Python311", "Python310"].map((version) =>
          path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", version, "python.exe"),
        )
      : [];
  const commandCandidates =
    process.platform === "win32"
      ? ["py", "python", "python3"]
      : ["python3", "python"];
  const candidates = [...absoluteCandidates, ...commandCandidates].filter(
    (candidate, index, list) => candidate && list.indexOf(candidate) === index,
  );

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) {
      continue;
    }
    try {
      const probe = spawnSync(candidate, ["--version"], {
        encoding: "utf-8",
        windowsHide: true,
      });
      if (probe.status === 0) {
        return candidate;
      }
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(
    "SQLite storage backend requires Python 3 with sqlite3 available. " +
      "Set MY_MATE_STORAGE_PYTHON to a working interpreter path.",
  );
}

class SqliteJsonStorageBackend implements JsonStorageBackend {
  private readonly readRevisionEpoch = randomUUID();
  readonly kind = "sqlite";
  private pendingOperations: Map<string, PendingJsonOperation> | null = null;

  private readonly dbPath: string;
  private readonly helperPath: string;
  private readonly helperCommand: string;
  private readonly nodeHelper: boolean;
  private readonly nodeDatabase: SqliteDatabase | null;
  private readonly helperMode: "in-process" | "subprocess";

  constructor(options?: { dbPath?: string; helperPath?: string; pythonCommand?: string }) {
    this.dbPath = path.resolve(
      options?.dbPath ||
        process.env.MY_MATE_SQLITE_PATH ||
        path.join(path.resolve(DATA_DIR), "_storage", "control-plane.sqlite3"),
    );
    const configuredHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME?.trim().toLowerCase();
    const useNodeHelper = configuredHelperRuntime !== "python";
    this.helperPath = options?.helperPath || path.join(
      SERVICE_ROOT,
      "src",
      useNodeHelper ? "storage-sqlite.mjs" : "storage-sqlite.py",
    );
    this.nodeHelper = this.helperPath.endsWith(".mjs");
    this.nodeDatabase = this.nodeHelper ? tryOpenNodeSqliteDatabase(this.dbPath) : null;
    this.helperMode = this.nodeDatabase ? "in-process" : "subprocess";
    this.helperCommand = this.nodeHelper
      ? process.execPath
      : options?.pythonCommand || detectPythonCommand();
  }

  diagnostics(): Record<string, unknown> {
    return {
      helper_runtime: this.nodeHelper ? "node" : "python",
      helper_mode: this.helperMode,
      requires_experimental_sqlite_flag: this.nodeHelper && !this.nodeDatabase,
    };
  }

  readRevision(): string | null {
    // Pending reads may roll back without another revision increment.
    if (!this.nodeDatabase || this.pendingOperations || activeWorkflowRuntimeTransactionDatabase(this.dbPath)) return null;
    const version = this.nodeDatabase.prepare("PRAGMA data_version").get() as { data_version: number };
    return `${this.readRevisionEpoch}:${storageRevision}:${version.data_version}`;
  }

  dispose(): void {
    this.nodeDatabase?.close();
  }

  ensureDir(dirPath: string): void {
    this.run({
      action: "ensure_dir",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeDirectoryPath(dirPath),
    });
  }

  exists(filePath: string): boolean {
    const startedAt = performance.now();
    const pending = this.pendingOperations?.get(path.resolve(filePath));
    if (pending) {
      const result = pending.kind === "write";
      recordStorageQueryObservation({ backendKind: this.kind, operation: "exists", durationMs: performance.now() - startedAt });
      return result;
    }
    const response = this.run({
      action: "exists",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeStoragePath(filePath),
    });
    const result = response.exists === true;
    recordStorageQueryObservation({ backendKind: this.kind, operation: "exists", durationMs: performance.now() - startedAt });
    return result;
  }

  listDirs(dirPath: string): string[] {
    const startedAt = performance.now();
    const response = this.run({
      action: "list_dirs",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeDirectoryPath(dirPath),
    });
    const result = response.paths || [];
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_dirs",
      durationMs: performance.now() - startedAt,
      indexRowsReturned: result.length,
      pathsReturned: result.length,
    });
    return result;
  }

  listJsonFiles(dirPath: string): string[] {
    const startedAt = performance.now();
    const response = this.run({
      action: "list_json_files",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeDirectoryPath(dirPath),
    });
    const files = response.paths || [];
    let result = files;
    if (this.pendingOperations) {
      const resolvedDir = path.resolve(dirPath);
      const merged = new Set(files.map((file) => path.resolve(file)));
      for (const operation of this.pendingOperations.values()) {
        if (path.dirname(operation.filePath) !== resolvedDir || !operation.filePath.endsWith(".json")) continue;
        if (operation.kind === "write") merged.add(operation.filePath);
        else merged.delete(operation.filePath);
      }
      result = [...merged].sort((left, right) => left.localeCompare(right));
    }
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_json_files",
      durationMs: performance.now() - startedAt,
      indexRowsReturned: files.length,
      pathsReturned: result.length,
    });
    return result;
  }

  listJsonFilesPage(dirPath: string, options: { afterName?: string; limit?: number; descending?: boolean } = {}): string[] {
    if (this.pendingOperations) {
      const afterName = options.afterName || "";
      const descending = options.descending === true;
      const limit = Math.max(1, Math.min(10_000, Number(options.limit) || 250));
      return this.listJsonFiles(dirPath)
        .filter((file) => !afterName || (descending
          ? path.basename(file) < afterName
          : path.basename(file) > afterName))
        .sort((left, right) => descending ? right.localeCompare(left) : left.localeCompare(right))
        .slice(0, limit);
    }
    const startedAt = performance.now();
    const response = this.run({
      action: "list_json_files_page",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeDirectoryPath(dirPath),
      after_name: options.afterName || "",
      limit: Math.max(1, Math.min(10_000, Number(options.limit) || 250)),
      descending: options.descending === true,
    });
    const result = response.paths || [];
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "list_json_files_page",
      durationMs: performance.now() - startedAt,
      indexRowsReturned: result.length,
      pathsReturned: result.length,
    });
    return result;
  }

  readJson<T>(filePath: string): T {
    const startedAt = performance.now();
    const pending = this.pendingOperations?.get(path.resolve(filePath));
    if (pending?.kind === "write") {
      const result = structuredClone(pending.data) as T;
      recordStorageQueryObservation({
        backendKind: this.kind,
        operation: "read_json",
        durationMs: performance.now() - startedAt,
        jsonBytesRead: Buffer.byteLength(JSON.stringify(result), "utf8"),
      });
      return result;
    }
    if (pending?.kind === "remove") throw new Error(`Storage record not found: ${filePath}`);
    const response = this.run({
      action: "read_json",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeStoragePath(filePath),
    });
    const result = response.data as T;
    recordStorageQueryObservation({
      backendKind: this.kind,
      operation: "read_json",
      durationMs: performance.now() - startedAt,
      jsonBytesRead: Buffer.byteLength(JSON.stringify(result), "utf8"),
    });
    return result;
  }

  writeJson(filePath: string, data: unknown): void {
    noteSessionListMutation(filePath);
    if (shouldSuppressCompatibilityMutation(filePath)) return;
    bumpStorageRevision();
    if (this.pendingOperations) {
      this.pendingOperations.set(path.resolve(filePath), { kind: "write", filePath: path.resolve(filePath), data: structuredClone(data) });
      return;
    }
    this.run({
      action: "write_json",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeStoragePath(filePath),
      payload: data,
    });
  }

  removeJson(filePath: string): void {
    noteSessionListMutation(filePath);
    if (shouldSuppressCompatibilityMutation(filePath)) return;
    bumpStorageRevision();
    if (this.pendingOperations) {
      this.pendingOperations.set(path.resolve(filePath), { kind: "remove", filePath: path.resolve(filePath) });
      return;
    }
    this.run({
      action: "remove_json",
      db_path: this.dbPath,
      data_dir: path.resolve(DATA_DIR),
      target_path: normalizeStoragePath(filePath),
    });
  }

  transaction<T>(callback: () => T): T {
    if (this.pendingOperations) return callback();
    this.pendingOperations = new Map();
    try {
      const result = callback();
      const operations = [...this.pendingOperations.values()];
      this.pendingOperations = null;
      if (operations.length) {
        this.run({
          action: "apply_batch",
          db_path: this.dbPath,
          data_dir: path.resolve(DATA_DIR),
          target_path: path.resolve(DATA_DIR),
          operations: operations.map((operation) => ({
            kind: operation.kind,
            target_path: operation.filePath,
            ...(operation.kind === "write" ? { payload: operation.data } : {}),
          })),
        });
      }
      return result;
    } catch (error) {
      this.pendingOperations = null;
      throw error;
    }
  }

  private run(request: PythonSqliteRequest): PythonSqliteResponse {
    const helperRequest = {
      ...request,
      target_path: normalizeRelativeStoragePath(request.target_path),
      operations: request.operations?.map((operation) => ({
        ...operation,
        target_path: normalizeRelativeStoragePath(operation.target_path),
      })),
    };
    const scopedDatabase = activeWorkflowRuntimeTransactionDatabase(this.dbPath);
    if (scopedDatabase) return runNodeSqlite(scopedDatabase.database, helperRequest, true);
    if (this.nodeDatabase) {
      return runNodeSqlite(this.nodeDatabase, helperRequest);
    }

    const result = spawnSync(
      this.helperCommand,
      this.nodeHelper ? ["--experimental-sqlite", this.helperPath] : [this.helperPath],
      {
        encoding: "utf-8",
        input: JSON.stringify(helperRequest),
        windowsHide: true,
        env: this.nodeHelper
          ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
          : { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      },
    );

    if (result.error) {
      throw new Error(`SQLite storage helper failed to launch: ${result.error.message}`);
    }

    if (result.status !== 0) {
      const stderr = result.stderr?.trim();
      const stdout = result.stdout?.trim();
      throw new Error(
        `SQLite storage helper failed: ${stderr || stdout || `exit code ${result.status}`}`,
      );
    }

    const stdout = result.stdout?.trim();
    if (!stdout) {
      throw new Error("SQLite storage helper returned no output.");
    }

    const response = JSON.parse(stdout) as PythonSqliteResponse;
    if (!response.ok) {
      throw new Error(response.error || "SQLite storage helper returned an unknown error.");
    }
    return response;
  }
}

export type JsonStorageBackendSelectionReason =
  | "explicit"
  | "migration_complete"
  | "migration_incomplete"
  | "migration_rolled_back"
  | "legacy_file_json"
  | "existing_sqlite"
  | "fresh_install";

export interface JsonStorageBackendSelection {
  kind: "file-json" | "sqlite";
  reason: JsonStorageBackendSelectionReason;
}

function normalizeStorageBackendKind(kind: string): "file-json" | "sqlite" {
  const normalized = kind.trim().toLowerCase();
  if (normalized === "file" || normalized === "json" || normalized === "file-json") return "file-json";
  if (normalized === "sqlite" || normalized === "sqlite-json" || normalized === "db") return "sqlite";
  throw new Error(
    `Unsupported MY_MATE_STORAGE_BACKEND "${kind}". ` +
      "Supported backends are file-json and sqlite.",
  );
}

export function resolveJsonStorageBackendSelection(
  kind = process.env.MY_MATE_STORAGE_BACKEND,
  dataDir = DATA_DIR,
): JsonStorageBackendSelection {
  if (kind?.trim()) return { kind: normalizeStorageBackendKind(kind), reason: "explicit" };
  const resolvedDataDir = path.resolve(dataDir);
  const migration = readFileJsonMigrationManifest(resolvedDataDir);
  if (migration?.status === "rolled_back" || migration?.status === "rollback_prepared") {
    return { kind: "file-json", reason: "migration_rolled_back" };
  }
  if (migration?.status === "failed" || migration?.status === "prepared") {
    return { kind: "file-json", reason: "migration_incomplete" };
  }
  if (migration?.status === "complete") return { kind: "sqlite", reason: "migration_complete" };
  const sqlitePath = path.resolve(
    process.env.MY_MATE_SQLITE_PATH || path.join(resolvedDataDir, "_storage", "control-plane.sqlite3"),
  );
  // SQLite-primary deployments intentionally retain physical JSON mirrors for
  // compatibility. Once the SQLite file exists, those mirrors must not make a
  // restart silently fall back to the legacy file backend. Explicit rollback
  // and incomplete migration states are handled above and remain fail-closed.
  if (fs.existsSync(sqlitePath)) return { kind: "sqlite", reason: "existing_sqlite" };
  if (hasPhysicalJsonFiles(resolvedDataDir)) return { kind: "file-json", reason: "legacy_file_json" };
  return { kind: "sqlite", reason: "fresh_install" };
}

const storageBackendSelections = new WeakMap<JsonStorageBackend, JsonStorageBackendSelectionReason>();
const storageBackendAutoMigrations = new WeakMap<JsonStorageBackend, "not_requested" | "not_required" | "complete" | "failed">();

export function createJsonStorageBackend(kind = process.env.MY_MATE_STORAGE_BACKEND): JsonStorageBackend {
  const explicit = !!kind?.trim();
  let selection = resolveJsonStorageBackendSelection(kind);
  const autoMigrate = process.env.MY_MATE_STORAGE_AUTO_MIGRATE === "true";
  if (!explicit && selection.reason === "migration_incomplete" && !autoMigrate) {
    throw Object.assign(
      new Error("File JSON migration is incomplete. Refusing to select file-json implicitly; set MY_MATE_STORAGE_BACKEND=file-json to recover explicitly."),
      { code: "storage_migration_incomplete" },
    );
  }
  let backend: JsonStorageBackend;
  let autoMigration: "not_requested" | "not_required" | "complete" | "failed" = autoMigrate
    ? "not_required"
    : "not_requested";
  if (
    autoMigrate &&
    !explicit &&
    (selection.reason === "legacy_file_json" || selection.reason === "migration_incomplete")
  ) {
    try {
      backend = new SqliteJsonStorageBackend();
      migratePhysicalFileJsonToSqlite({ storage: backend });
      selection = { kind: "sqlite", reason: "migration_complete" };
      autoMigration = "complete";
    } catch (error) {
      throw Object.assign(
        new Error(`Automatic File JSON migration failed: ${error instanceof Error ? error.message : String(error)}. Refusing to fall back to file-json; set MY_MATE_STORAGE_BACKEND=file-json to recover explicitly.`),
        { code: "storage_migration_incomplete", cause: error },
      );
    }
  } else {
    backend = selection.kind === "file-json"
      ? new FileJsonStorageBackend()
      : new SqliteJsonStorageBackend();
    if (autoMigrate && explicit && selection.kind === "sqlite") {
      migratePhysicalFileJsonToSqlite({ storage: backend });
      autoMigration = "complete";
    }
  }
  storageBackendSelections.set(backend, selection.reason);
  storageBackendAutoMigrations.set(backend, autoMigration);
  return backend;
}

let currentJsonStorageBackend: JsonStorageBackend = createJsonStorageBackend();

export function getJsonStorageBackend(): JsonStorageBackend {
  return currentJsonStorageBackend;
}

export function getJsonStorageBackendKind(): string {
  return currentJsonStorageBackend.kind;
}

export function getJsonStorageBackendHealth(): {
  backend_kind: string;
  selection_reason: JsonStorageBackendSelectionReason | "custom";
  helper: Record<string, unknown> | null;
  auto_migration: "not_requested" | "not_required" | "complete" | "failed";
  migration: {
    schema_version: number;
    status: string;
    record_count: number;
    verified_count: number;
    rollback_available: boolean;
  } | null;
  maintenance: {
    sampled_at: string;
    operation: string;
    capacity: {
      used_bytes: number;
      warning_bytes: number;
      critical_bytes: number;
      status: string;
      alert: unknown;
    } | null;
  } | null;
} {
  const migration = readFileJsonMigrationManifest(DATA_DIR);
  let maintenance: ReturnType<typeof getJsonStorageBackendHealth>["maintenance"] = null;
  try {
    const latestPath = path.join(path.resolve(DATA_DIR), "_storage", "maintenance", "latest.json");
    if (currentJsonStorageBackend.exists(latestPath)) {
      const record = currentJsonStorageBackend.readJson<{
        sampled_at?: unknown;
        operation?: unknown;
        capacity?: {
          used_bytes?: unknown;
          warning_bytes?: unknown;
          critical_bytes?: unknown;
          status?: unknown;
          alert?: unknown;
        };
      }>(latestPath);
      const capacity = record.capacity;
      maintenance = {
        sampled_at: typeof record.sampled_at === "string" ? record.sampled_at : "",
        operation: typeof record.operation === "string" ? record.operation : "unknown",
        capacity: capacity &&
          Number.isFinite(capacity.used_bytes) &&
          Number.isFinite(capacity.warning_bytes) &&
          Number.isFinite(capacity.critical_bytes) &&
          typeof capacity.status === "string"
          ? {
              used_bytes: Number(capacity.used_bytes),
              warning_bytes: Number(capacity.warning_bytes),
              critical_bytes: Number(capacity.critical_bytes),
              status: capacity.status,
              alert: capacity.alert ?? null,
            }
          : null,
      };
    }
  } catch {
    // Health stays available even when the optional maintenance sample is unreadable.
  }
  return {
    backend_kind: currentJsonStorageBackend.kind,
    selection_reason: storageBackendSelections.get(currentJsonStorageBackend) || "custom",
    helper: currentJsonStorageBackend.diagnostics?.() || null,
    auto_migration: storageBackendAutoMigrations.get(currentJsonStorageBackend) || "not_requested",
    migration: migration ? {
      schema_version: migration.schema_version,
      status: migration.status,
      record_count: migration.record_count,
      verified_count: migration.verified_count,
      rollback_available: migration.schema_version === 2 &&
        (migration.status === "complete" || migration.status === "rollback_prepared") &&
        !!migration.backup_relative_path,
    } : null,
    maintenance,
  };
}

export function runJsonStorageTransaction<T>(callback: () => T): T {
  const backend = getJsonStorageBackend();
  if (!activeWorkflowRuntimeTransactionDatabase()) {
    const committed = withWorkflowRuntimeRelationalTransaction(() => ({
      value: backend.transaction ? backend.transaction(callback) : callback(),
    }));
    if (committed !== undefined) return committed.value;
  }
  return backend.transaction ? backend.transaction(callback) : callback();
}

export function setJsonStorageBackend(backend: JsonStorageBackend | null, selectionReason?: JsonStorageBackendSelectionReason): void {
  currentJsonStorageBackend = backend || createJsonStorageBackend();
  if (selectionReason) storageBackendSelections.set(currentJsonStorageBackend, selectionReason);
}

/** Replace the active backend using the current environment/data directory. */
export function resetJsonStorageBackend(selectionReason?: JsonStorageBackendSelectionReason): void {
  setJsonStorageBackend(createJsonStorageBackend(), selectionReason);
}
