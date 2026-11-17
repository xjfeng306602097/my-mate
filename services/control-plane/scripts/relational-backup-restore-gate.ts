import path from "node:path";

import { DATA_DIR } from "../src/config.js";
import { runRelationalBackupRestoreGate } from "../src/relational-backup-restore-gate.js";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : null;
}

const databasePath = path.resolve(argument("--database") || process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
const rehearsalDirectory = path.resolve(argument("--rehearsal-dir") || path.join(DATA_DIR, "_storage", "relational-backup-restore-rehearsal"));
const result = runRelationalBackupRestoreGate({ databasePath, rehearsalDirectory });
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.ok) process.exitCode = 2;
