import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeWorkerManagerClient } from "../src/manager-client.js";
import {
  acknowledgeWorkerMessage,
  clearWorkerMessageSpool,
  listPendingWorkerMessages,
} from "../src/message-spool.js";
import type { WorkerEvidence, WorkerEvent } from "../src/types.js";
import { buildJob } from "./worker-runtime.test.js";

async function waitForWorkerSpoolDrained(spoolDir: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = fs.existsSync(spoolDir)
      ? fs.readdirSync(spoolDir).filter((entry) => entry.endsWith(".json"))
      : [];
    if (remaining.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const remaining = fs.existsSync(spoolDir)
    ? fs.readdirSync(spoolDir).filter((entry) => entry.endsWith(".json"))
    : [];
  assert.deepEqual(remaining, [], "Manager acknowledgements must release Worker spool records.");
}

test("runtime worker rejects finite-budget opaque harnesses before accepting the job", async () => {
  const client = new RuntimeWorkerManagerClient({
    managerUrl: "ws://127.0.0.1:1",
    workerId: "worker-budget-admission",
    token: "budget-token",
    exitOnRelease: false,
  });
  const job = buildJob();
  job.harness.agent_runtime = "kimi";
  job.harness.runtime_agent_ref = "kimi-flash";
  job.envelope = {
    ...(job.envelope as Record<string, unknown>),
    agent_runtime: "kimi",
    input_payload: { max_tool_rounds: 2, accumulated_tool_rounds: 0, node_config: {} },
  };
  job.provision.env = { MY_MATE_KIMI_COMMAND: process.execPath };
  const acknowledgements: Array<Record<string, unknown>> = [];
  const internal = client as unknown as {
    handleJob: (value: unknown) => Promise<void>;
    sendAck: (input: Record<string, unknown>) => void;
  };
  internal.sendAck = (input) => acknowledgements.push(input);

  await internal.handleJob(job);

  assert.deepEqual(acknowledgements, [{
    jobId: job.job_id,
    status: "rejected",
    reason: "Harness kimi cannot enforce a finite tool-round budget before tool execution.",
  }]);
});

test("runtime worker client queues protocol output while disconnected and flushes it after reconnect", async () => {
  const previousSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-spool-"));
  process.env.MY_MATE_WORKER_SPOOL_DIR = spoolDir;
  clearWorkerMessageSpool();
  const client = new RuntimeWorkerManagerClient({
    managerUrl: "ws://127.0.0.1:1",
    workerId: "worker-queue-test",
    token: "queue-token",
    exitOnRelease: false,
  });
  const internal = client as unknown as {
    socket: { readyState: number; send: (payload: string) => void } | null;
    outboundQueue: unknown[];
      sendEvent: (event: WorkerEvent) => Promise<void>;
      flushOutboundQueue: () => Promise<void>;
  };
  const event = {
    event_id: "queue-event-1",
    idempotency_key: "queue-event-1",
    sequence: 1,
    kind: "worker.progress",
    job_id: "queue-job",
    run_id: "queue-run",
    node_run_id: "queue-node",
    worker_id: "worker-queue-test",
    created_at: "2026-08-23T00:00:00.000Z",
    report: {},
  } as WorkerEvent;

  internal.socket = { readyState: 3, send: () => undefined };
  await internal.sendEvent(event);
  assert.equal(internal.outboundQueue.length, 1);

  const sent: Array<Record<string, unknown>> = [];
  internal.socket = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload) as Record<string, unknown>),
  };
  await internal.flushOutboundQueue();
  assert.deepEqual(sent.map((message) => message.kind), ["worker.event"]);
  assert.equal(internal.outboundQueue.length, 0);
  acknowledgeWorkerMessage(String(sent[0]?.message_id));
  clearWorkerMessageSpool();
  if (previousSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
  else process.env.MY_MATE_WORKER_SPOOL_DIR = previousSpoolDir;
  fs.rmSync(spoolDir, { recursive: true, force: true });
});

test("runtime worker client removes a durable spool record only after manager acknowledgement", async () => {
  const previousSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-ack-"));
  process.env.MY_MATE_WORKER_SPOOL_DIR = spoolDir;
  try {
    clearWorkerMessageSpool();
    const client = new RuntimeWorkerManagerClient({
      managerUrl: "ws://127.0.0.1:1",
      workerId: "worker-ack-test",
      token: "ack-token",
      exitOnRelease: false,
    });
    const internal = client as unknown as {
      sendEvent: (event: WorkerEvent) => Promise<void>;
      handleMessage: (data: string) => Promise<void>;
    };
    await internal.sendEvent({
      event_id: "ack-event-1",
      idempotency_key: "ack-event-1",
      sequence: 1,
      kind: "worker.progress",
      job_id: "ack-job",
      run_id: "ack-run",
      node_run_id: "ack-node",
      worker_id: "worker-ack-test",
      created_at: "2026-08-24T00:00:00.000Z",
      report: {},
    } as WorkerEvent);
    const pending = listPendingWorkerMessages("worker-ack-test");
    assert.equal(pending.length, 1);
    await internal.handleMessage(JSON.stringify({
      protocol: "my_mate_runtime_v1",
      message_id: "ack-response",
      sent_at: "2026-08-24T00:00:01.000Z",
      kind: "worker.message_ack",
      worker_id: "worker-ack-test",
      acknowledged_message_id: pending[0]?.message_id,
      original_kind: "worker.event",
      status: "durable",
      reason: null,
    }));
    assert.deepEqual(listPendingWorkerMessages("worker-ack-test"), []);
  } finally {
    clearWorkerMessageSpool();
    if (previousSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousSpoolDir;
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test("runtime worker client drops a Manager-quarantined poison message", async () => {
  const previousSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-quarantine-"));
  process.env.MY_MATE_WORKER_SPOOL_DIR = spoolDir;
  try {
    clearWorkerMessageSpool();
    const client = new RuntimeWorkerManagerClient({
      managerUrl: "ws://127.0.0.1:1",
      workerId: "worker-quarantine-test",
      token: "quarantine-token",
      exitOnRelease: false,
    });
    const internal = client as unknown as {
      sendEvent: (event: WorkerEvent) => Promise<void>;
      handleMessage: (data: string) => Promise<void>;
    };
    await internal.sendEvent({
      event_id: "quarantine-event-1",
      idempotency_key: "quarantine-event-1",
      sequence: 1,
      kind: "worker.progress",
      job_id: "quarantine-job",
      run_id: "quarantine-run",
      node_run_id: "quarantine-node",
      worker_id: "worker-quarantine-test",
      created_at: "2026-08-24T00:00:00.000Z",
      report: {},
    } as WorkerEvent);
    const pending = listPendingWorkerMessages("worker-quarantine-test");
    assert.equal(pending.length, 1);
    const messageId = (() => {
      const records = fs.readdirSync(spoolDir).filter((entry) => entry.endsWith(".json"));
      return (JSON.parse(fs.readFileSync(path.join(spoolDir, records[0]!), "utf8")) as { message_id: string }).message_id;
    })();
    await internal.handleMessage(JSON.stringify({
      protocol: "my_mate_runtime_v1",
      message_id: "quarantine-response",
      sent_at: "2026-08-24T00:00:01.000Z",
      kind: "worker.message_ack",
      worker_id: "worker-quarantine-test",
      acknowledged_message_id: messageId,
      original_kind: "worker.event",
      status: "rejected",
      reason: "spool_quarantined",
    }));
    assert.deepEqual(listPendingWorkerMessages("worker-quarantine-test"), []);
  } finally {
    clearWorkerMessageSpool();
    if (previousSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousSpoolDir;
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test("manager hub and runtime worker client complete the websocket job lifecycle", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-hub-"));
  const workerSpoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-client-spool-"));
  const previousDataDir = process.env.MY_MATE_DATA_DIR;
  const previousWorkerSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  process.env.MY_MATE_DATA_DIR = dataDir;
  process.env.MY_MATE_WORKER_SPOOL_DIR = workerSpoolDir;
  process.env.MY_MATE_STORAGE_BACKEND = "file-json";
  const config = await import(new URL(
    "../../control-plane/src/config.ts",
    import.meta.url,
  ).href);
  const previousConfigDataDir = config.DATA_DIR;
  config.overrideDataDir(dataDir);
  const storageBackend = await import(new URL(
    "../../control-plane/src/storage-backend.ts",
    import.meta.url,
  ).href);
  storageBackend.resetJsonStorageBackend();
  const hubModuleUrl = new URL(
    "../../control-plane/src/runtime-worker-hub.ts",
    import.meta.url,
  ).href;
  const hubModule = await import(hubModuleUrl);
  const hub = new hubModule.RuntimeWorkerHub();
  const server = http.createServer((_req, res) => res.end("ok"));
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const workerId = "worker-integration-001";
  const token = "worker-integration-token";
  hub.expectWorker({ workerId, token });
  const managerUrl = hubModule.runtimeWorkerWebSocketUrl(
    `http://127.0.0.1:${address.port}`,
    workerId,
  );
  const events: WorkerEvent[] = [];
  const evidence: WorkerEvidence[] = [];
  const observedMessages: string[] = [];
  let resolveCompleted: (() => void) | null = null;
  let resolveArtifactEvidence: (() => void) | null = null;
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve;
  });
  const artifactEvidence = new Promise<void>((resolve) => {
    resolveArtifactEvidence = resolve;
  });
  hub.setEventHandler(async (event: WorkerEvent) => {
    events.push(event);
    observedMessages.push(`event:${event.kind}`);
    if (event.kind === "worker.completed") {
      resolveCompleted?.();
    }
  });
  hub.setEvidenceHandler(async (item: WorkerEvidence) => {
    evidence.push(item);
    observedMessages.push(`evidence:${item.kind}`);
    if (item.kind === "artifact_ref") {
      resolveArtifactEvidence?.();
    }
  });
  const client = new RuntimeWorkerManagerClient({
    managerUrl,
    workerId,
    token,
    reconnectDelayMs: 50,
    exitOnRelease: false,
  });

  try {
    client.start();
    const worker = await hub.waitForWorker(workerId, 3000);
    assert.equal(worker.status, "connected");
    assert.equal(worker.version, "0.1.0");
    assert.deepEqual(worker.metadata.build, {
      version: "0.1.0",
      image_reference: null,
      revision: null,
      built_at: null,
      source: null,
    });
    assert.ok(worker.supported_harnesses.includes("local"));
    assert.equal(worker.capabilities.includes("control.resume"), false);
    assert.equal(worker.capabilities.includes("human-gate.native"), false);
    assert.deepEqual(worker.harness_capabilities?.local, {
      controls: ["resume", "cancel"],
      native_human_gate: true,
      tool_budget_admission: "pre_tool",
    });

    const job = buildJob();
    const ack = await hub.dispatchJob(workerId, job, 3000);
    assert.equal(ack.status, "accepted");
    await Promise.race([
      Promise.all([completed, artifactEvidence]),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Worker did not complete websocket job.")), 5000),
      ),
    ]);

    assert.deepEqual(
      events.map((event) => event.kind),
      ["worker.accepted", "worker.progress", "worker.handoff", "worker.completed"],
    );
    assert.ok(evidence.some((item) => item.kind === "prompt"));
    assert.ok(evidence.some((item) => item.kind === "handoff"));
    assert.ok(evidence.some((item) => item.kind === "artifact_ref"));
    assert.ok(evidence.every((item) => item.evidence_schema_version === 2));
    assert.deepEqual(evidence.map((item) => item.sequence), evidence.map((_item, index) => index + 1));
    assert.equal(evidence.find((item) => item.kind === "usage")?.usage?.availability, "unavailable");
    assert.ok(
      observedMessages.lastIndexOf("evidence:usage") < observedMessages.indexOf("event:worker.completed"),
      "all evidence must arrive before the terminal Worker event",
    );
    await waitForWorkerSpoolDrained(workerSpoolDir);

    hub.releaseWorker(workerId, "test_complete");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(hub.getSummary().connected_workers, 0);
  } finally {
    client.stop();
    hub.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (previousDataDir === undefined) {
      delete process.env.MY_MATE_DATA_DIR;
    } else {
      process.env.MY_MATE_DATA_DIR = previousDataDir;
    }
    if (previousWorkerSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousWorkerSpoolDir;
    if (previousStorageBackend === undefined) delete process.env.MY_MATE_STORAGE_BACKEND;
    else process.env.MY_MATE_STORAGE_BACKEND = previousStorageBackend;
    config.overrideDataDir(previousConfigDataDir);
    storageBackend.resetJsonStorageBackend();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    fs.rmSync(workerSpoolDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

for (const action of ["resume", "cancel"] as const) {
test(`runtime worker ${action === "resume" ? "resumes" : "cancels"} the same websocket job at a native human gate`, { timeout: 15_000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-gate-"));
  const workerSpoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-gate-client-spool-"));
  const previousDataDir = process.env.MY_MATE_DATA_DIR;
  const previousWorkerSpoolDir = process.env.MY_MATE_WORKER_SPOOL_DIR;
  const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND;
  process.env.MY_MATE_DATA_DIR = dataDir;
  process.env.MY_MATE_WORKER_SPOOL_DIR = workerSpoolDir;
  process.env.MY_MATE_STORAGE_BACKEND = "file-json";
  const config = await import(new URL(
    "../../control-plane/src/config.ts",
    import.meta.url,
  ).href);
  const previousConfigDataDir = config.DATA_DIR;
  config.overrideDataDir(dataDir);
  const storageBackend = await import(new URL(
    "../../control-plane/src/storage-backend.ts",
    import.meta.url,
  ).href);
  storageBackend.resetJsonStorageBackend();
  const hubModule = await import(new URL(
    "../../control-plane/src/runtime-worker-hub.ts",
    import.meta.url,
  ).href);
  const hub = new hubModule.RuntimeWorkerHub();
  const server = http.createServer((_req, res) => res.end("ok"));
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const workerId = "worker-native-gate-001";
  hub.expectWorker({ workerId, token: "gate-token" });
  const client = new RuntimeWorkerManagerClient({
    managerUrl: hubModule.runtimeWorkerWebSocketUrl(
      `http://127.0.0.1:${address.port}`,
      workerId,
    ),
    workerId,
    token: "gate-token",
    reconnectDelayMs: 50,
    exitOnRelease: false,
  });
  const events: WorkerEvent[] = [];
  let resume: (() => void) | null = null;
  let complete: (() => void) | null = null;
  const waiting = new Promise<void>((resolve) => { resume = resolve; });
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  hub.setEventHandler(async (event: WorkerEvent) => {
    events.push(event);
    if (event.kind === "worker.waiting_human") resume?.();
    if (event.kind === (action === "resume" ? "worker.completed" : "worker.cancelled")) complete?.();
  });

  try {
    client.start();
    await hub.waitForWorker(workerId, 3000);
    const job = buildJob();
    (job.envelope.input_payload as Record<string, unknown>).node_config = {
      deterministic_human_gate: {
        gate_id: "gate-native-001",
        kind: "human_input",
        summary: "Choose a release channel",
        input_schema: { type: "object", required: ["channel"] },
      },
    };
    const ack = await hub.dispatchJob(workerId, job, 3000);
    assert.equal(ack.status, "accepted");
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(events.some((event) => event.kind === "worker.completed"), false);
    assert.equal(events.some((event) => event.kind === "worker.handoff"), false);
    assert.equal(hub.sendControl({
      workerId,
      jobId: job.job_id,
      controlId: "control-native-001",
      action,
      gateId: "gate-native-001",
      payload: { channel: "stable" },
      reason: `test_${action}`,
    }), true);
    await Promise.race([
      completed,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`Native human gate did not ${action}.`)), 3000).unref(),
      ),
    ]);
    assert.deepEqual(events.map((event) => event.kind), [
      "worker.accepted",
      "worker.progress",
      "worker.waiting_human",
      ...(action === "resume" ? ["worker.handoff", "worker.completed"] : ["worker.cancelled"]),
    ]);
    assert.equal(events.every((event) => event.job_id === job.job_id), true);
    await waitForWorkerSpoolDrained(workerSpoolDir);
    assert.equal(hub.getSummary().busy_workers, 0, "terminal control must release the active Worker job");
  } finally {
    client.stop();
    hub.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (previousDataDir === undefined) delete process.env.MY_MATE_DATA_DIR;
    else process.env.MY_MATE_DATA_DIR = previousDataDir;
    if (previousWorkerSpoolDir === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR;
    else process.env.MY_MATE_WORKER_SPOOL_DIR = previousWorkerSpoolDir;
    if (previousStorageBackend === undefined) delete process.env.MY_MATE_STORAGE_BACKEND;
    else process.env.MY_MATE_STORAGE_BACKEND = previousStorageBackend;
    config.overrideDataDir(previousConfigDataDir);
    storageBackend.resetJsonStorageBackend();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    fs.rmSync(workerSpoolDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
}
