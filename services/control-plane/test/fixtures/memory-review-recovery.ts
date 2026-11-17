import path from "node:path";
import { DATA_DIR } from "../../src/config.js";
import { recoverBackgroundMemoryReviews } from "../../src/memory-review-queue.js";
import { getJsonStorageBackend } from "../../src/storage-backend.js";

// A fresh process has no timers, AbortControllers, or request AsyncLocalStorage.
const storage = getJsonStorageBackend();
for (const file of storage.listJsonFiles(path.join(DATA_DIR, "memory-review-queue"))) {
  const job = storage.readJson<{ due_at: number }>(file);
  job.due_at = 0;
  storage.writeJson(file, job);
}
await recoverBackgroundMemoryReviews();
