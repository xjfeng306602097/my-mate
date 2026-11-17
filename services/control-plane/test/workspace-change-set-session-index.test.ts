import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, RUNTIME_WORKSPACE_CHANGE_SETS_DIR } from "../src/config.js";
import {
  listRuntimeWorkspaceChangeSetsForSession,
  stageWorkspaceArtifactChange,
  type RuntimeWorkspaceChangeSet,
} from "../src/runtime/workspace-change-set.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import { captureStorageQueryMetricsSync } from "../src/storage-query-metrics.js";
import { resetTestRoot } from "./helpers.js";

function fixtureChangeSet(index: number, sessionId: string): RuntimeWorkspaceChangeSet {
  return {
    schema_version: 1,
    change_set_id: `change-set-${String(index).padStart(4, "0")}`,
    run_id: `run-${index}`,
    node_run_id: `node-${index}`,
    job_id: `job-${index}`,
    origin: "runtime",
    session_id: sessionId,
    workspace_binding_id: null,
    source_root: DATA_DIR,
    sandbox_root: DATA_DIR,
    status: "applied",
    changes: [],
    blocked_reason: null,
    created_at: new Date(Date.UTC(2026, 7, 16, 0, 0, index)).toISOString(),
    resolved_at: new Date(Date.UTC(2026, 7, 16, 0, 0, index + 1)).toISOString(),
    resolved_by: "test",
    resolution_comment: null,
  };
}

test("Session Change Set index scans globally once and then reads only the selected Session", () => {
  resetTestRoot();
  const storage = getJsonStorageBackend();
  storage.transaction!(() => {
    for (let index = 0; index < 200; index += 1) {
      const record = fixtureChangeSet(index, index < 20 ? "session-target" : "session-unrelated");
      storage.writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${record.change_set_id}.json`), record);
    }
  });

  const cold = captureStorageQueryMetricsSync(() =>
    listRuntimeWorkspaceChangeSetsForSession("session-target"),
  );
  const warm = captureStorageQueryMetricsSync(() =>
    listRuntimeWorkspaceChangeSetsForSession("session-target"),
  );

  assert.equal(cold.result.length, 20);
  assert.equal(cold.metrics.full_list_count, 1);
  assert.equal(cold.metrics.directory_entries_examined, 200);
  assert.equal(cold.metrics.json_records_read, 200);
  assert.equal(warm.result.length, 20);
  assert.equal(warm.metrics.full_list_count, 0);
  assert.equal(warm.metrics.directory_entries_examined, 0);
  assert.equal(warm.metrics.json_records_read, 20);
});

test("Session Change Set index tracks records saved after its cold build", () => {
  resetTestRoot();
  const storage = getJsonStorageBackend();
  const initial = fixtureChangeSet(1, "session-incremental");
  storage.writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${initial.change_set_id}.json`), initial);
  assert.equal(listRuntimeWorkspaceChangeSetsForSession("session-incremental").length, 1);

  const sourceRoot = path.join(DATA_DIR, "session-index-source");
  fs.mkdirSync(sourceRoot, { recursive: true });
  const created = stageWorkspaceArtifactChange({
    sessionId: "session-incremental",
    workspaceBindingId: null,
    sourceRoot,
    relativePath: "generated.txt",
    content: Buffer.from("indexed change", "utf8"),
    batchId: "session-index-batch",
  });

  assert.equal(created.status, "pending");
  assert.deepEqual(
    listRuntimeWorkspaceChangeSetsForSession("session-incremental", "pending").map((item) => item.change_set_id),
    [created.change_set_id],
  );
  assert.equal(listRuntimeWorkspaceChangeSetsForSession("session-incremental").length, 2);
});
