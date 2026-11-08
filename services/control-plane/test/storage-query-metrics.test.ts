import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { DATA_DIR } from "../src/config.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend } from "../src/storage-backend.js";
import {
  captureStorageQueryMetrics,
  captureStorageQueryMetricsSync,
} from "../src/storage-query-metrics.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

function recordName(index: number): string {
  return `${String(index).padStart(4, "0")}.json`;
}

test("file-json paged queries report the full physical directory scan", () => {
  resetTestRoot();
  const backend = createJsonStorageBackend("file-json");
  const directory = path.join(DATA_DIR, "storage-query-file-page");
  for (let index = 0; index < 100; index += 1) {
    backend.writeJson(path.join(directory, recordName(index)), { index });
  }

  const observed = captureStorageQueryMetricsSync(() =>
    backend.listJsonFilesPage(directory, { descending: true, limit: 5 }),
  );

  assert.deepEqual(observed.result.map((file) => path.basename(file)), [
    "0099.json",
    "0098.json",
    "0097.json",
    "0096.json",
    "0095.json",
  ]);
  assert.equal(observed.metrics.backend_kind, "file-json");
  assert.equal(observed.metrics.paged_list_count, 1);
  assert.equal(observed.metrics.paths_returned, 5);
  assert.equal(observed.metrics.directory_entries_examined, 100);
  assert.equal(observed.metrics.index_rows_returned, 0);
});

test("node SQLite descending cursor advances instead of repeating the first page", () => {
  resetTestRoot();
  const script = `
    import path from "node:path";
    import { createJsonStorageBackend } from "./src/storage-backend.ts";
    import { captureStorageQueryMetricsSync } from "./src/storage-query-metrics.ts";
    const root = process.env.MY_MATE_DATA_DIR;
    const backend = createJsonStorageBackend("sqlite");
    const directory = path.join(root, "storage-query-sqlite-page");
    backend.transaction(() => {
      for (let index = 0; index < 20; index += 1) {
        backend.writeJson(path.join(directory, String(index).padStart(4, "0") + ".json"), { index });
      }
    });
    const first = backend.listJsonFilesPage(directory, { descending: true, limit: 5 });
    const observed = captureStorageQueryMetricsSync(() => backend.listJsonFilesPage(directory, {
      afterName: path.basename(first.at(-1)),
      descending: true,
      limit: 5,
    }));
    process.stdout.write(JSON.stringify({
      first: first.map((file) => path.basename(file)),
      second: observed.result.map((file) => path.basename(file)),
      metrics: observed.metrics,
    }));
  `;
  const child = spawnSync(process.execPath, [
    "--experimental-sqlite",
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    script,
  ], {
    cwd: path.resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "node",
      MY_MATE_SQLITE_PATH: path.join(DATA_DIR, "_storage", "query-metrics.sqlite3"),
    },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const observed = JSON.parse(child.stdout) as {
    first: string[];
    second: string[];
    metrics: { backend_kind: string; paged_list_count: number; index_rows_returned: number; directory_entries_examined: number };
  };

  assert.deepEqual(observed.first, ["0019.json", "0018.json", "0017.json", "0016.json", "0015.json"]);
  assert.deepEqual(observed.second, ["0014.json", "0013.json", "0012.json", "0011.json", "0010.json"]);
  assert.equal(observed.metrics.backend_kind, "sqlite");
  assert.equal(observed.metrics.paged_list_count, 1);
  assert.equal(observed.metrics.index_rows_returned, 5);
  assert.equal(observed.metrics.directory_entries_examined, 0);
});

test("storage query metric scopes remain isolated across concurrent requests", async () => {
  resetTestRoot();
  const backend = createJsonStorageBackend("file-json");
  const smallDirectory = path.join(DATA_DIR, "storage-query-concurrent-small");
  const largeDirectory = path.join(DATA_DIR, "storage-query-concurrent-large");
  for (let index = 0; index < 3; index += 1) {
    backend.writeJson(path.join(smallDirectory, recordName(index)), { index });
  }
  for (let index = 0; index < 7; index += 1) {
    backend.writeJson(path.join(largeDirectory, recordName(index)), { index });
  }

  const [small, large] = await Promise.all([
    captureStorageQueryMetrics(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return backend.listJsonFilesPage(smallDirectory, { limit: 1 });
    }),
    captureStorageQueryMetrics(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return backend.listJsonFilesPage(largeDirectory, { limit: 2 });
    }),
  ]);

  assert.equal(small.metrics.directory_entries_examined, 3);
  assert.equal(small.metrics.paths_returned, 1);
  assert.equal(large.metrics.directory_entries_examined, 7);
  assert.equal(large.metrics.paths_returned, 2);
});

test("hot query responses expose storage timing, scan volume, and payload bytes", async () => {
  resetTestRoot();
  const session = createSession({ title: "Storage query response metrics", created_by: "test" });
  for (let index = 0; index < 12; index += 1) {
    createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: { text: `message ${index}` },
    });
  }
  const server = await startTestServer();
  try {
    const response = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=5`);
    assert.equal(response.status, 200);
    const timing = response.headers.get("server-timing") || "";
    const metrics = response.headers.get("x-my-mate-storage-query") || "";
    const fields = Object.fromEntries(metrics.split(";").map((field) => field.split("=", 2)));
    assert.match(timing, /storage;dur=\d+(?:\.\d+)?/u);
    assert.match(metrics, /backend=file-json/u);
    assert.ok(Number(fields.full_lists) >= 1);
    assert.ok(Number(fields.directory_entries) >= 12);
    assert.ok(Number(fields.records) >= 6);
    assert.match(metrics, /payload_bytes=\d+/u);
  } finally {
    await server.close();
  }
});
