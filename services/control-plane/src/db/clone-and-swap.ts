import fs from "node:fs";
import path from "node:path";
import { RelationalDatabase } from "./sqlite-database.js";
import { assertStorageHealthy } from "./health.js";

const retryDelaysMs = [5, 10, 20, 40, 80];
const retryBuffer = new Int32Array(new SharedArrayBuffer(4));

function renameWithRetry(sourcePath: string, targetPath: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      const delay = retryDelaysMs[attempt];
      if (process.platform !== "win32" || !["EACCES", "EBUSY", "EPERM"].includes(code) || delay === undefined) throw error;
      Atomics.wait(retryBuffer, 0, 0, delay);
    }
  }
}

function assertDistinctPaths(...paths: string[]): void {
  const normalized = paths.map((candidate) => path.resolve(candidate));
  if (new Set(normalized).size !== normalized.length) throw new Error("SQLite clone/swap paths must be distinct.");
}

/**
 * Clone only after checkpointing WAL. Callers must own the data-directory
 * lease and stop writers before invoking it.
 */
export function cloneSqliteDatabase(sourcePath: string, targetPath: string): void {
  assertDistinctPaths(sourcePath, targetPath);
  const source = path.resolve(sourcePath);
  const target = path.resolve(targetPath);
  if (!fs.existsSync(source)) throw new Error(`SQLite source database does not exist: ${source}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const database = new RelationalDatabase(source);
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    assertStorageHealthy(database);
  } finally {
    database.close();
  }
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    renameWithRetry(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export interface CloneAndSwapOptions {
  sourcePath: string;
  stagedPath: string;
  backupPath: string;
  prepareStaged: (database: RelationalDatabase) => void;
}

/** Creates and validates a staged clone before atomically installing it. */
export function cloneAndSwapSqliteDatabase(options: CloneAndSwapOptions): void {
  assertDistinctPaths(options.sourcePath, options.stagedPath, options.backupPath);
  const source = path.resolve(options.sourcePath);
  const staged = path.resolve(options.stagedPath);
  const backup = path.resolve(options.backupPath);
  if (fs.existsSync(staged) || fs.existsSync(backup)) {
    throw new Error("Staged and backup SQLite paths must not already exist.");
  }
  cloneSqliteDatabase(source, staged);
  const stagedDatabase = new RelationalDatabase(staged);
  try {
    options.prepareStaged(stagedDatabase);
    assertStorageHealthy(stagedDatabase);
    stagedDatabase.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    stagedDatabase.close();
  }
  renameWithRetry(source, backup);
  try {
    renameWithRetry(staged, source);
  } catch (error) {
    try { renameWithRetry(backup, source); } catch { /* Preserve failed install error. */ }
    throw error;
  }
}

/** Restore a complete backup, retaining the failed current DB at failedPath. */
export function restoreSqliteDatabase(options: { targetPath: string; backupPath: string; failedPath: string }): void {
  assertDistinctPaths(options.targetPath, options.backupPath, options.failedPath);
  const target = path.resolve(options.targetPath);
  const backup = path.resolve(options.backupPath);
  const failed = path.resolve(options.failedPath);
  if (!fs.existsSync(target) || !fs.existsSync(backup) || fs.existsSync(failed)) {
    throw new Error("Rollback requires an existing target and backup and a missing failed path.");
  }
  renameWithRetry(target, failed);
  try {
    renameWithRetry(backup, target);
  } catch (error) {
    try { renameWithRetry(failed, target); } catch { /* Preserve failed restore error. */ }
    throw error;
  }
}
