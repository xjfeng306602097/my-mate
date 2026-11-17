import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acknowledgeWorkerMessage,
  clearWorkerMessageSpool,
  listPendingWorkerMessages,
  persistWorkerMessage,
} from "../src/message-spool.js";
import type { WorkerEventMessage } from "@my-mate/shared-types/runtime-protocol";

test("worker message spool persists durable output and removes it only after acknowledgement", () => {
  const previousSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-spool-test-"));
  process.env.MY_MATE_WORKER_SPOOL_DIR = spoolDir;
  try {
    clearWorkerMessageSpool();
    const message = {
      protocol: "runtime.v1",
      message_id: "durable-message-1",
      sent_at: "2026-08-24T00:00:00.000Z",
      kind: "worker.event",
      worker_id: "worker-1",
      event: {
        event_id: "event-1",
        idempotency_key: "event-1",
        sequence: 1,
        kind: "worker.progress",
        job_id: "job-1",
        run_id: "run-1",
        node_run_id: "node-1",
        worker_id: "worker-1",
        created_at: "2026-08-24T00:00:00.000Z",
        report: {},
      },
    } as unknown as WorkerEventMessage;
    persistWorkerMessage(message);
    assert.equal(listPendingWorkerMessages("worker-1").length, 1);
    persistWorkerMessage(message);
    assert.equal(listPendingWorkerMessages("worker-1").length, 1);
    acknowledgeWorkerMessage(message.message_id);
    assert.deepEqual(listPendingWorkerMessages("worker-1"), []);
  } finally {
    clearWorkerMessageSpool();
    if (previousSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousSpoolDir;
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test("worker message spool orders messages by sequence within a durable stream", () => {
  const previousSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-spool-order-"));
  process.env.MY_MATE_WORKER_SPOOL_DIR = spoolDir;
  try {
    clearWorkerMessageSpool();
    const buildMessage = (sequence: number, sentAt: string): WorkerEventMessage => ({
      protocol: "runtime.v1",
      message_id: `ordered-message-${sequence}`,
      sent_at: sentAt,
      kind: "worker.event",
      worker_id: "worker-order",
      event: {
        event_id: `ordered-event-${sequence}`,
        idempotency_key: `ordered-event-${sequence}`,
        sequence,
        kind: "worker.progress",
        job_id: "job-order",
        run_id: "run-order",
        node_run_id: "node-order",
        worker_id: "worker-order",
        created_at: sentAt,
        report: {},
      },
    } as unknown as WorkerEventMessage);
    persistWorkerMessage(buildMessage(2, "2026-08-24T00:00:00.000Z"));
    persistWorkerMessage(buildMessage(1, "2026-08-24T00:00:00.000Z"));
    assert.deepEqual(
      listPendingWorkerMessages("worker-order").map((message) => (message as WorkerEventMessage).event.sequence),
      [1, 2],
    );
  } finally {
    clearWorkerMessageSpool();
    if (previousSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousSpoolDir;
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});
