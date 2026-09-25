import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SqliteStatement {
  run(...parameters: unknown[]): unknown;
  get(...parameters: unknown[]): unknown;
  all(...parameters: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface SqliteDatabaseOptions {
  readonlyPath?: boolean;
  busyTimeoutMs?: number;
}

/**
 * A deliberately small adapter around node:sqlite.  Repositories receive this
 * instead of DatabaseSync so domain migration code can be unit tested without
 * an ORM or an application-global storage singleton.
 */
export class RelationalDatabase {
  private transactionDepth = 0;
  private closed = false;
  readonly database: SqliteDatabase;
  readonly path: string;

  constructor(databasePath: string, options: SqliteDatabaseOptions = {}) {
    this.path = path.resolve(databasePath);
    if (!options.readonlyPath) fs.mkdirSync(path.dirname(this.path), { recursive: true });
    // `readonlyPath` is a safety boundary, not merely a hint to skip WAL
    // configuration.  In particular, migration inspection must not be able
    // to create or modify a database when the caller requested read-only
    // access.
    this.database = new DatabaseSync(this.path, { readOnly: Boolean(options.readonlyPath) }) as unknown as SqliteDatabase;
    this.configure(options);
  }

  private configure(options: SqliteDatabaseOptions): void {
    // Every connection needs its own foreign-key setting.  The remaining
    // pragmas match the existing SQLite storage backend's durability contract.
    this.database.exec("PRAGMA foreign_keys = ON;");
    this.database.exec("PRAGMA trusted_schema = OFF;");
    this.database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5_000))};`);
    if (!options.readonlyPath) {
      this.database.exec("PRAGMA journal_mode = WAL;");
      this.database.exec("PRAGMA synchronous = FULL;");
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    this.database.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    this.assertOpen();
    return this.database.prepare(sql);
  }

  /** Execute atomically, using savepoints for composed repository operations. */
  transaction<T>(callback: () => T): T {
    this.assertOpen();
    const depth = this.transactionDepth;
    const savepoint = `relational_tx_${depth + 1}`;
    this.transactionDepth += 1;
    this.database.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    try {
      const result = callback();
      this.database.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.database.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${savepoint}`);
        if (depth !== 0) this.database.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Keep the original application error. A failed rollback makes the
        // connection unusable to callers, but does not conceal root cause.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.transactionDepth !== 0) throw new Error("Cannot close relational SQLite database during a transaction.");
    this.database.close();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Relational SQLite database is closed.");
  }
}

export function openRelationalDatabase(databasePath: string, options?: SqliteDatabaseOptions): RelationalDatabase {
  return new RelationalDatabase(databasePath, options);
}
