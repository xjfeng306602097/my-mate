import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./config.js";
import { openRelationalDatabase } from "./db/sqlite-database.js";

function withOutbox<T>(operation: (database: ReturnType<typeof openRelationalDatabase>) => T): T {
  const database = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage/control-plane.sqlite3"));
  try {
    database.exec("CREATE TABLE IF NOT EXISTS human_loop_outbox (workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, updated_at TEXT NOT NULL, revision TEXT NOT NULL DEFAULT '', PRIMARY KEY(workspace_id,session_id)) STRICT");
    const hasRevision = () => database.prepare("PRAGMA table_info(human_loop_outbox)").all().some(column => (column as { name: string }).name === "revision");
    if (!hasRevision()) database.transaction(() => {
      if (!hasRevision()) database.exec("ALTER TABLE human_loop_outbox ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
    });
    return operation(database);
  } finally { database.close(); }
}

export function scheduleHumanLoop(workspaceId: string, sessionId: string): void {
  // A fresh token survives delete/reinsert races; a per-row counter would
  // restart after deletion and let a much older batch acknowledge new work.
  withOutbox(database => database.prepare("INSERT INTO human_loop_outbox(workspace_id,session_id,updated_at,revision) VALUES(?,?,?,?) ON CONFLICT(workspace_id,session_id) DO UPDATE SET updated_at=excluded.updated_at,revision=excluded.revision")
    .run(workspaceId, sessionId, new Date().toISOString(), randomUUID()));
}

export function pendingHumanLoopSessions(): Array<{ workspace_id: string; session_id: string; revision: string }> {
  return withOutbox(database => database.prepare("SELECT workspace_id,session_id,revision FROM human_loop_outbox ORDER BY updated_at LIMIT 100").all() as Array<{ workspace_id: string; session_id: string; revision: string }>);
}

export function settleHumanLoop(workspaceId: string, sessionId: string, revision: string): void {
  withOutbox(database => database.prepare("DELETE FROM human_loop_outbox WHERE workspace_id=? AND session_id=? AND revision=?").run(workspaceId, sessionId, revision));
}
