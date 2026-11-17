import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { assertStorageHealthy, inspectStorageHealth, type StorageHealth } from "./db/health.js";
import { cloneAndSwapSqliteDatabase, restoreSqliteDatabase } from "./db/clone-and-swap.js";
import { openRelationalDatabase } from "./db/sqlite-database.js";

export interface RelationalBackupRestoreGateOptions {
  /**
   * A quiescent relational database. The caller must stop writers and own the
   * data-directory lease for the rehearsal; this gate never writes to source.
   * It rejects a non-empty WAL observed before or after the copy, but cannot
   * prevent a writer from starting after its final observation.
   */
  readonly databasePath: string;
  /** A directory that does not exist yet; it is removed after the rehearsal. */
  readonly rehearsalDirectory: string;
}

export interface RelationalBackupRestoreGateResult {
  readonly ok: boolean;
  readonly database_path: string;
  readonly rehearsal_directory: string;
  readonly source_digest: string;
  readonly backup_digest: string | null;
  readonly restored_digest: string | null;
  readonly source_health: StorageHealth | null;
  readonly restored_health: StorageHealth | null;
  readonly failure: string | null;
}

function digest(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function emptyResult(databasePath: string, rehearsalDirectory: string, failure: string): RelationalBackupRestoreGateResult {
  return {
    ok: false,
    database_path: databasePath,
    rehearsal_directory: rehearsalDirectory,
    source_digest: "",
    backup_digest: null,
    restored_digest: null,
    source_health: null,
    restored_health: null,
    failure,
  };
}

function copyDatabaseSnapshot(source: string, target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  const database = openRelationalDatabase(target);
  try { assertStorageHealthy(database); }
  finally { database.close(); }
}

function hasActiveWal(databasePath: string): boolean {
  const walPath = `${databasePath}-wal`;
  return fs.existsSync(walPath) && fs.statSync(walPath).size > 0;
}

/**
 * Rehearses an atomic relational backup and rollback against an isolated copy.
 * The source database is opened only for validation and is never renamed or
 * written. A pre-existing rehearsal directory is rejected to keep outcomes
 * deterministic and prevent accidental deletion of operator files.
 */
export function runRelationalBackupRestoreGate(
  options: RelationalBackupRestoreGateOptions,
): RelationalBackupRestoreGateResult {
  const source = path.resolve(options.databasePath);
  const rehearsal = path.resolve(options.rehearsalDirectory);
  if (!fs.existsSync(source)) return emptyResult(source, rehearsal, "RELATIONAL_SOURCE_NOT_FOUND");
  if (hasActiveWal(source)) {
    return emptyResult(source, rehearsal, "RELATIONAL_SOURCE_WAL_ACTIVE");
  }
  if (fs.existsSync(rehearsal)) return emptyResult(source, rehearsal, "RELATIONAL_REHEARSAL_DIRECTORY_EXISTS");

  const target = path.join(rehearsal, "current.sqlite3");
  const staged = path.join(rehearsal, "staged.sqlite3");
  const backup = path.join(rehearsal, "backup.sqlite3");
  const failed = path.join(rehearsal, "failed.sqlite3");
  let sourceHealth: StorageHealth | null = null;
  let restoredHealth: StorageHealth | null = null;
  let backupDigest: string | null = null;
  let restoredDigest: string | null = null;
  let sourceDigest = "";
  try {
    const sourceDatabase = openRelationalDatabase(source, { readonlyPath: true });
    try { sourceHealth = assertStorageHealthy(sourceDatabase); }
    finally { sourceDatabase.close(); }
    if (hasActiveWal(source)) throw new Error("RELATIONAL_SOURCE_WAL_ACTIVE");
    sourceDigest = digest(source);

    fs.mkdirSync(rehearsal, { recursive: true });
    copyDatabaseSnapshot(source, target);
    if (hasActiveWal(source)) throw new Error("RELATIONAL_SOURCE_WAL_ACTIVE");
    const targetBefore = digest(target);
    if (targetBefore !== sourceDigest) throw new Error("RELATIONAL_SOURCE_SNAPSHOT_DIGEST_MISMATCH");
    cloneAndSwapSqliteDatabase({
      sourcePath: target,
      stagedPath: staged,
      backupPath: backup,
      prepareStaged: () => undefined,
    });
    backupDigest = digest(backup);
    if (backupDigest !== targetBefore) throw new Error("RELATIONAL_BACKUP_DIGEST_MISMATCH");
    restoreSqliteDatabase({ targetPath: target, backupPath: backup, failedPath: failed });
    restoredDigest = digest(target);
    if (restoredDigest !== targetBefore) throw new Error("RELATIONAL_RESTORE_DIGEST_MISMATCH");
    const restored = openRelationalDatabase(target, { readonlyPath: true });
    try { restoredHealth = assertStorageHealthy(restored); }
    finally { restored.close(); }
    return {
      ok: true,
      database_path: source,
      rehearsal_directory: rehearsal,
      source_digest: sourceDigest,
      backup_digest: backupDigest,
      restored_digest: restoredDigest,
      source_health: sourceHealth,
      restored_health: restoredHealth,
      failure: null,
    };
  } catch (error) {
    return {
      ok: false,
      database_path: source,
      rehearsal_directory: rehearsal,
      source_digest: sourceDigest,
      backup_digest: backupDigest,
      restored_digest: restoredDigest,
      source_health: sourceHealth,
      restored_health: restoredHealth,
      failure: error instanceof Error ? error.message : String(error),
    };
  } finally {
    fs.rmSync(rehearsal, { recursive: true, force: true });
  }
}

export function inspectRelationalBackupRestoreSource(databasePath: string): StorageHealth {
  const database = openRelationalDatabase(path.resolve(databasePath), { readonlyPath: true });
  try { return inspectStorageHealth(database); }
  finally { database.close(); }
}
