import { createHash } from "node:crypto";
import { applyRegisteredSchemaMigrations, type AppliedSchemaMigration, type RegisteredSchemaMigration } from "./migration-runner.js";
import type { RelationalDatabase } from "./sqlite-database.js";
import { applyConversationRelationalSchema, CONVERSATION_RELATIONAL_SCHEMA_DDL } from "../relational/conversation/schema.js";
import { applyMemoryRelationalSchema, MEMORY_RELATIONAL_SCHEMA_DDL } from "../relational/memory/schema.js";

/**
 * The registration runner requires a namespace (`domain:sequence`) so a domain
 * cannot accidentally claim a global core migration number. These correspond to
 * the plan's 0002-conversation and 0005-memory slots respectively.
 */
export const CONVERSATION_SCHEMA_MIGRATION_ID = "conversation:0002";
export const MEMORY_SCHEMA_MIGRATION_ID = "memory:0005";

function canonicalSql(statements: readonly string[]): string {
  return statements.map((statement) => statement.trim()).filter(Boolean).join("\n;\n");
}

function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export const CONVERSATION_CANONICAL_SCHEMA_SQL = canonicalSql(CONVERSATION_RELATIONAL_SCHEMA_DDL);
export const MEMORY_CANONICAL_SCHEMA_SQL = canonicalSql(MEMORY_RELATIONAL_SCHEMA_DDL);

export const CONVERSATION_SCHEMA_REGISTRATION: RegisteredSchemaMigration = {
  id: CONVERSATION_SCHEMA_MIGRATION_ID,
  canonicalSql: CONVERSATION_CANONICAL_SCHEMA_SQL,
  checksum: checksum(CONVERSATION_CANONICAL_SCHEMA_SQL),
  apply: (database) => applyConversationRelationalSchema(database.database),
};

export const MEMORY_SCHEMA_REGISTRATION: RegisteredSchemaMigration = {
  id: MEMORY_SCHEMA_MIGRATION_ID,
  canonicalSql: MEMORY_CANONICAL_SCHEMA_SQL,
  checksum: checksum(MEMORY_CANONICAL_SCHEMA_SQL),
  apply: (database) => applyMemoryRelationalSchema(database.database),
};

export function registerConversationAndMemorySchemaMigrations(): readonly RegisteredSchemaMigration[] {
  return [CONVERSATION_SCHEMA_REGISTRATION, MEMORY_SCHEMA_REGISTRATION];
}

export function applyConversationAndMemorySchemaMigrations(
  database: RelationalDatabase,
  options: { readonly appVersion?: string | null; readonly now?: () => Date } = {},
): AppliedSchemaMigration[] {
  return applyRegisteredSchemaMigrations(database, registerConversationAndMemorySchemaMigrations(), options);
}
