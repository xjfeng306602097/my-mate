import assert from "node:assert/strict";
import test from "node:test";
import {
  nextTaskAfterBulkArchive,
  resolveTaskBulkArchiveOperation,
  selectedActiveTaskIds,
  taskBulkArchiveAvailability,
  taskBulkArchiveSelectionKey,
  toggleTaskMultiSelection,
} from "../src/task-multi-selection-model.js";

test("Ctrl-style task selection toggles independent task ids", () => {
  assert.deepEqual(toggleTaskMultiSelection([], "task-a"), ["task-a"]);
  assert.deepEqual(toggleTaskMultiSelection(["task-a"], "task-b"), ["task-a", "task-b"]);
  assert.deepEqual(toggleTaskMultiSelection(["task-a", "task-b"], "task-a"), ["task-b"]);
});

test("bulk archive selection excludes archived and hidden tasks", () => {
  const missions = [
    { session_id: "task-a", archived: false, hidden: false },
    { session_id: "task-b", archived: true, hidden: false },
    { session_id: "task-c", archived: false, hidden: true },
    { session_id: "task-d", archived: false, hidden: false },
  ];
  assert.deepEqual(selectedActiveTaskIds(["task-d", "task-b", "task-a"], missions), ["task-a", "task-d"]);
});

test("bulk archive moves an archived current task to the nearest remaining task", () => {
  const missions = ["task-a", "task-b", "task-c", "task-d"].map((session_id) => ({ session_id }));
  assert.equal(nextTaskAfterBulkArchive(missions, ["task-b", "task-c"], "task-b"), "task-d");
  assert.equal(nextTaskAfterBulkArchive(missions, ["task-c", "task-d"], "task-d"), "task-b");
  assert.equal(nextTaskAfterBulkArchive(missions, ["task-a", "task-b", "task-c", "task-d"], "task-c"), null);
});

test("bulk archive retry keeps one stable idempotency key for the same selection", () => {
  let sequence = 0;
  const createKey = () => `request-${++sequence}`;
  const first = resolveTaskBulkArchiveOperation(null, ["task-b", "task-a", "task-b"], createKey);
  const retry = resolveTaskBulkArchiveOperation(first, ["task-a", "task-b"], createKey);
  const changed = resolveTaskBulkArchiveOperation(first, ["task-c"], createKey);
  assert.equal(taskBulkArchiveSelectionKey(["task-b", "task-a", "task-b"]), "task-a\ntask-b");
  assert.equal(retry.idempotencyKey, first.idempotencyKey);
  assert.notEqual(changed.idempotencyKey, first.idempotencyKey);
});

test("bulk archive is disabled while disconnected or reconnecting", () => {
  assert.deepEqual(taskBulkArchiveAvailability({ selectedCount: 3, archiving: false, connectionStatus: "disconnected", checking: false }), {
    disabled: true,
    disconnected: true,
    reconnecting: false,
  });
  assert.equal(taskBulkArchiveAvailability({ selectedCount: 3, archiving: false, connectionStatus: "connected", checking: false }).disabled, false);
  assert.equal(taskBulkArchiveAvailability({ selectedCount: 3, archiving: true, connectionStatus: "connected", checking: false }).disabled, true);
});
