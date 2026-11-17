import {
  createJsonStorageBackend,
  migratePhysicalFileJsonToSqlite,
  readFileJsonMigrationManifest,
  resolveJsonStorageBackendSelection,
  rollbackFileJsonMigration,
} from "./storage-backend.js";

function usage(): never {
  throw new Error([
    "Usage:",
    "  npm run storage:migration:status",
    "  npm run storage:migrate",
    "  npm run storage:rollback",
  ].join("\n"));
}

const command = process.argv[2];
if (!command || !["status", "migrate", "rollback"].includes(command)) usage();

if (command === "status") {
  process.stdout.write(`${JSON.stringify({
    selection: resolveJsonStorageBackendSelection(),
    migration: readFileJsonMigrationManifest(),
  }, null, 2)}\n`);
} else {
  // The CLI owns the migration boundary. Avoid constructor-triggered auto
  // migration so migrate/rollback executes exactly once and reports its own
  // terminal manifest.
  const previousAutoMigrate = process.env.MY_MATE_STORAGE_AUTO_MIGRATE;
  delete process.env.MY_MATE_STORAGE_AUTO_MIGRATE;
  try {
    const storage = createJsonStorageBackend("sqlite");
    const manifest = command === "migrate"
      ? migratePhysicalFileJsonToSqlite({ storage })
      : rollbackFileJsonMigration({ storage });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  } finally {
    if (previousAutoMigrate === undefined) delete process.env.MY_MATE_STORAGE_AUTO_MIGRATE;
    else process.env.MY_MATE_STORAGE_AUTO_MIGRATE = previousAutoMigrate;
  }
}
