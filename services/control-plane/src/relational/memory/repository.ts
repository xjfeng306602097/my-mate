import { applyMemoryRelationalSchema, type MemorySqliteDatabase } from "./schema.js";

type Value = string | number | null;
type Row = Record<string, unknown>;
const object = (value: unknown): Row | null => value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;

export interface MemoryRelationalRepository {
  readonly database: MemorySqliteDatabase;
  insertMemory(input: Record<string, Value>): void;
  insertVersion(input: Record<string, Value>): void;
  insertSource(input: Record<string, Value>): void;
  insertCandidate(input: Record<string, Value>): void;
  insertReview(input: Record<string, Value>): void;
  linkReviewCandidate(reviewId: string, candidateId: string): void;
  linkReviewCommit(reviewId: string, memoryId: string): void;
  insertAccess(input: Record<string, Value>): void;
  insertSnapshot(input: Record<string, Value>): void;
  insertSnapshotItem(input: Record<string, Value>): void;
  insertContext(input: Record<string, Value>): void;
  insertContextItem(input: Record<string, Value>): void;
  insertFeedback(input: Record<string, Value>): void;
  find(table: string, keyColumn: string, key: string): Row | null;
  withTransaction<T>(operation: () => T): T;
}

function insert(database: MemorySqliteDatabase, table: string, input: Record<string, Value>): void {
  const entries = Object.entries(input);
  const columns = entries.map(([key]) => key).join(", ");
  const placeholders = entries.map(() => "?").join(", ");
  database.prepare(`INSERT OR IGNORE INTO ${table} (${columns}) VALUES (${placeholders})`).run(...entries.map(([, value]) => value));
}

function transaction<T>(database: MemorySqliteDatabase, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  }
}

/** Lightweight prepared-SQL adapter; it does not own JSON stores or domain policy. */
export function createMemoryRelationalRepository(database: MemorySqliteDatabase): MemoryRelationalRepository {
  applyMemoryRelationalSchema(database);
  const repository: MemoryRelationalRepository = {
    database,
    insertMemory: (input) => insert(database, "memories", input),
    insertVersion: (input) => insert(database, "memory_versions", input),
    insertSource: (input) => insert(database, "memory_sources", input),
    insertCandidate: (input) => insert(database, "memory_candidates", input),
    insertReview: (input) => insert(database, "memory_reviews", input),
    linkReviewCandidate: (reviewId, candidateId) => insert(database, "memory_review_candidates", { review_id: reviewId, candidate_id: candidateId }),
    linkReviewCommit: (reviewId, memoryId) => insert(database, "memory_review_commits", { review_id: reviewId, memory_id: memoryId }),
    insertAccess: (input) => insert(database, "memory_access_events", input),
    insertSnapshot: (input) => insert(database, "memory_snapshots", input),
    insertSnapshotItem: (input) => insert(database, "memory_snapshot_items", input),
    insertContext: (input) => insert(database, "memory_turn_contexts", input),
    insertContextItem: (input) => insert(database, "memory_turn_context_items", input),
    insertFeedback: (input) => insert(database, "memory_feedback", input),
    find: (table, keyColumn, key) => object(database.prepare(`SELECT * FROM ${table} WHERE ${keyColumn} = ?`).get(key)),
    withTransaction: (operation) => transaction(database, operation),
  };
  return repository;
}
