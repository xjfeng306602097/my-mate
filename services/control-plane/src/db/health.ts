import { randomUUID } from "node:crypto";
import type { RelationalDatabase } from "./sqlite-database.js";

export interface StorageHealth {
  integrityStatus: "ok" | "failed";
  integrityDetail: string | null;
  foreignKeyViolations: Array<Record<string, unknown>>;
  pageCount: number;
  pageSize: number;
  freelistCount: number;
  walLogPages: number | null;
  walCheckpointedPages: number | null;
}

function value(row: unknown, key: string): unknown {
  return row && typeof row === "object" && !Array.isArray(row) ? (row as Record<string, unknown>)[key] : undefined;
}

function numberValue(row: unknown, key: string): number {
  const candidate = Number(value(row, key));
  return Number.isFinite(candidate) && candidate >= 0 ? candidate : 0;
}

export function inspectStorageHealth(database: RelationalDatabase): StorageHealth {
  const integrityRows = database.prepare("PRAGMA integrity_check").all();
  const detail = integrityRows.map((row) => String(value(row, "integrity_check") ?? "")).filter(Boolean);
  const foreignKeyViolations = database.prepare("PRAGMA foreign_key_check").all()
    .map((row) => row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : { value: row });
  const checkpoint = database.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
  return {
    integrityStatus: detail.length === 1 && detail[0] === "ok" ? "ok" : "failed",
    integrityDetail: detail.length === 1 && detail[0] === "ok" ? null : detail.join("\n") || "No integrity_check result returned.",
    foreignKeyViolations,
    pageCount: numberValue(database.prepare("PRAGMA page_count").get(), "page_count"),
    pageSize: numberValue(database.prepare("PRAGMA page_size").get(), "page_size"),
    freelistCount: numberValue(database.prepare("PRAGMA freelist_count").get(), "freelist_count"),
    walLogPages: checkpoint ? numberValue(checkpoint, "log") : null,
    walCheckpointedPages: checkpoint ? numberValue(checkpoint, "checkpointed") : null,
  };
}

export function assertStorageHealthy(database: RelationalDatabase): StorageHealth {
  const health = inspectStorageHealth(database);
  if (health.integrityStatus !== "ok") throw new Error(`SQLite integrity_check failed: ${health.integrityDetail}`);
  if (health.foreignKeyViolations.length) throw new Error(`SQLite foreign_key_check found ${health.foreignKeyViolations.length} violation(s).`);
  return health;
}

export function sampleStorageHealth(database: RelationalDatabase, input: { migrationStatus?: string; now?: () => Date; sampleId?: string } = {}): StorageHealth {
  const health = inspectStorageHealth(database);
  const sampledAt = (input.now || (() => new Date()))().toISOString();
  database.prepare(`
    INSERT INTO storage_health_samples(
      sample_id, sampled_at, integrity_status, integrity_detail, foreign_key_violations,
      page_count, page_size, freelist_count, wal_log_pages, wal_checkpointed_pages,
      migration_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.sampleId || randomUUID(), sampledAt, health.integrityStatus, health.integrityDetail,
    health.foreignKeyViolations.length, health.pageCount, health.pageSize, health.freelistCount,
    health.walLogPages, health.walCheckpointedPages, input.migrationStatus || "unknown", sampledAt,
  );
  return health;
}
