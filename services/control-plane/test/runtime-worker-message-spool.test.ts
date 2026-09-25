import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import {
  acknowledgeRuntimeWorkerSpoolRecord,
  clearAcknowledgedRuntimeWorkerSpool,
  getRuntimeWorkerSpoolRecord,
  listPendingRuntimeWorkerSpool,
  listQuarantinedRuntimeWorkerSpool,
  recordRuntimeWorkerSpoolAttempt,
  recordRuntimeWorkerSpoolFailure,
  saveRuntimeWorkerSpoolRecord,
} from "../src/runtime/worker-message-spool-store.js";

function record(overrides: Record<string, unknown> = {}): import("../src/runtime/worker-message-spool-store.js").RuntimeWorkerSpoolRecord {
  return {
    schema_version: 1 as const,
    message_id: "worker-message-1",
    worker_id: "worker-1",
    kind: "worker.event" as const,
    job_id: "job-1",
    run_id: "run-1",
    node_run_id: "node-1",
    sequence: 1,
    payload: {
      event_id: "event-1",
      idempotency_key: "event-1",
      sequence: 1,
      kind: "worker.progress" as const,
      job_id: "job-1",
      run_id: "run-1",
      node_run_id: "node-1",
      worker_id: "worker-1",
      created_at: "2026-08-24T00:00:00.000Z",
      report: {},
    } as never,
    created_at: "2026-08-24T00:00:00.000Z",
    attempts: 0,
    acknowledged_at: null,
    replayed_at: null,
    ...overrides,
  };
}

test("runtime worker spool survives reads, is idempotent, and acknowledges durably", () => {
  resetTestRoot();
  const saved = saveRuntimeWorkerSpoolRecord(record());
  assert.equal(saved.message_id, "worker-message-1");
  assert.deepEqual(listPendingRuntimeWorkerSpool("worker-1").map((item) => item.message_id), [
    "worker-message-1",
  ]);
  assert.equal(saveRuntimeWorkerSpoolRecord(record()).message_id, "worker-message-1");

  const acknowledged = acknowledgeRuntimeWorkerSpoolRecord("worker-message-1", {
    acknowledgedAt: "2026-08-24T00:00:01.000Z",
  });
  assert.equal(acknowledged?.acknowledged_at, "2026-08-24T00:00:01.000Z");
  assert.deepEqual(listPendingRuntimeWorkerSpool("worker-1"), []);
  assert.equal(getRuntimeWorkerSpoolRecord("worker-message-1")?.acknowledged_at, "2026-08-24T00:00:01.000Z");
});

test("runtime worker spool cleanup removes old acknowledged records but keeps pending records", () => {
  resetTestRoot();
  saveRuntimeWorkerSpoolRecord(record({ message_id: "pending-message" }));
  saveRuntimeWorkerSpoolRecord(record({
    message_id: "acknowledged-message",
    acknowledged_at: "2026-08-22T00:00:00.000Z",
  }));
  assert.equal(clearAcknowledgedRuntimeWorkerSpool(), 1);
  assert.ok(getRuntimeWorkerSpoolRecord("pending-message"));
  assert.equal(getRuntimeWorkerSpoolRecord("acknowledged-message"), null);
});

test("runtime worker spool orders messages by sequence within a durable stream", () => {
  resetTestRoot();
  const base = record({
    message_id: "worker-message-2",
    sequence: 2,
    created_at: "2026-08-24T00:00:00.000Z",
    payload: {
      event_id: "event-2",
      idempotency_key: "event-2",
      sequence: 2,
      kind: "worker.progress" as const,
      job_id: "job-1",
      run_id: "run-1",
      node_run_id: "node-1",
      worker_id: "worker-1",
      created_at: "2026-08-24T00:00:00.000Z",
      report: {},
    } as never,
  });
  saveRuntimeWorkerSpoolRecord(base);
  saveRuntimeWorkerSpoolRecord({
    ...base,
    message_id: "worker-message-1",
    sequence: 1,
    payload: { ...base.payload, event_id: "event-1", idempotency_key: "event-1", sequence: 1 } as never,
  });
  assert.deepEqual(listPendingRuntimeWorkerSpool("worker-1").map((item) => item.sequence), [1, 2]);
});

test("runtime worker spool quarantines a poison message after bounded handler failures", () => {
  resetTestRoot();
  saveRuntimeWorkerSpoolRecord(record({ message_id: "poison-message" }));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    recordRuntimeWorkerSpoolAttempt("poison-message");
    recordRuntimeWorkerSpoolFailure("poison-message", new Error(`handler failure ${attempt + 1}`));
  }
  const quarantined = listQuarantinedRuntimeWorkerSpool("worker-1");
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0]?.status, "quarantined");
  assert.equal(quarantined[0]?.attempts, 5);
  assert.equal(quarantined[0]?.last_error, "handler failure 5");
  assert.deepEqual(listPendingRuntimeWorkerSpool("worker-1"), []);
});

test("runtime worker spool quarantines a sequence gap after bounded replay attempts", () => {
  resetTestRoot();
  saveRuntimeWorkerSpoolRecord(record({ message_id: "gap-message", sequence: 4 }));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = recordRuntimeWorkerSpoolAttempt("gap-message", { replayed: true });
    assert.ok(current);
    if (attempt < 4) assert.equal(current.status, "pending");
  }
  const quarantined = listQuarantinedRuntimeWorkerSpool("worker-1");
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0]?.attempts, 5);
  assert.match(quarantined[0]?.last_error || "", /sequence gap/);
  assert.deepEqual(listPendingRuntimeWorkerSpool("worker-1"), []);
});
