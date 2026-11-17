import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "../config.js";
import { openRelationalDatabase } from "../db/sqlite-database.js";

const CONVERSATION_ROOTS = new Set([
  "sessions", "session-messages", "conversation-actions", "conversation-events",
  "session-attachments", "session-interventions", "task-checkpoints", "task-workspaces",
  "session-bulk-operations", "conversation-coding-workspaces", "workspace-services",
]);

/** True only after the durable coordinator has explicitly retired the
 * conversation compatibility projection. This intentionally reads the
 * durable phase for every mutation: a cached `relational_primary` answer can
 * otherwise race a committed cutover in this or another process. */
export function isConversationCompatibilityWriteDisabled(): boolean {
  const databasePath = path.resolve(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
  if (!fs.existsSync(databasePath)) return false;
  try {
    const database = openRelationalDatabase(databasePath, { readonlyPath: true });
    try {
      const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='domain_cutovers'").get();
      if (!table) return false;
      const row = database.prepare("SELECT phase, primary_source FROM domain_cutovers WHERE domain='conversation'").get() as { phase?: unknown; primary_source?: unknown } | undefined;
      return row?.primary_source === "relational" && (row.phase === "relational_only" || row.phase === "compatibility_removed");
    } finally { database.close(); }
  } catch (error) {
    // Once a SQLite authority exists, inability to inspect its phase must not
    // silently resume an obsolete compatibility projection or report a write
    // that was discarded. Callers must surface this storage failure.
    throw new Error(`CONVERSATION_COMPATIBILITY_PHASE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function isConversationCompatibilityPath(filePath: string): boolean {
  const relative = path.relative(path.resolve(DATA_DIR), path.resolve(filePath)).split(path.sep).join("/");
  const root = relative.split("/", 1)[0] || "";
  return !relative.startsWith("../") && CONVERSATION_ROOTS.has(root);
}

export function shouldSuppressCompatibilityMutation(filePath: string): boolean {
  return isConversationCompatibilityPath(filePath) && isConversationCompatibilityWriteDisabled();
}
