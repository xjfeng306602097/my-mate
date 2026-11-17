import { applyConversationRelationalSchema } from "./conversation/schema.js";
import { installArtifactGovernanceSchema } from "./artifact-governance/schema.js";
import { applyMemoryRelationalSchema } from "./memory/schema.js";
import { ensureRegistrySchema } from "./registry/schema.js";
import { installWorkflowRuntimeSchema } from "./workflow/schema.js";

/**
 * Installs every currently implemented relational domain in shadow mode.
 *
 * This is intentionally an opt-in preparation API: it creates tables and
 * constraints but does not register a domain cutover, read from the new
 * tables, or change any existing JSON/KV store. Production callers should
 * invoke it only inside the clone-and-swap/backfill maintenance boundary.
 */
interface ShadowSqlStatement {
  run(...parameters: readonly unknown[]): unknown;
  get(...parameters: readonly unknown[]): unknown;
  all(...parameters: readonly unknown[]): readonly unknown[];
}

interface ShadowSqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): ShadowSqlStatement;
}

export function installAllRelationalShadowSchemas(database: ShadowSqlDatabase): void {
  database.exec("PRAGMA foreign_keys = ON");
  applyConversationRelationalSchema(database);
  installWorkflowRuntimeSchema(database);
  ensureRegistrySchema(database);
  applyMemoryRelationalSchema(database);
  installArtifactGovernanceSchema(database);
}
