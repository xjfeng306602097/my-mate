import path from "node:path";

import type { RelationalDatabase } from "../../db/sqlite-database.js";

let scopedDatabase: RelationalDatabase | null = null;
let afterCommitCallbacks: Array<() => void> | null = null;

export function activeWorkflowRuntimeTransactionDatabase(databasePath?: string): RelationalDatabase | null {
  if (!scopedDatabase) return null;
  return !databasePath || scopedDatabase.path === path.resolve(databasePath) ? scopedDatabase : null;
}

export function withWorkflowRuntimeTransactionScope<T>(database: RelationalDatabase, callback: () => T): { value: T; afterCommit: Array<() => void> } {
  if (scopedDatabase) throw new Error("WORKFLOW_RUNTIME_TRANSACTION_SCOPE_NESTED");
  scopedDatabase = database;
  afterCommitCallbacks = [];
  try {
    return { value: callback(), afterCommit: afterCommitCallbacks };
  } finally {
    scopedDatabase = null;
    afterCommitCallbacks = null;
  }
}

export function afterWorkflowRuntimeTransactionCommit(callback: () => void): void {
  if (!afterCommitCallbacks) {
    callback();
    return;
  }
  afterCommitCallbacks.push(callback);
}
