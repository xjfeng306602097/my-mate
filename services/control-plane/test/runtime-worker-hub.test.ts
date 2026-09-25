import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import WebSocket, { type RawData } from "ws";
import {
  RuntimeWorkerHub,
  matchesEvidenceDispatchIdentity,
  matchesEventDispatchIdentity,
} from "../src/runtime-worker-hub.js";
import {
  createRuntimeMessageBase,
  type RuntimeWorkerJob,
  type WorkerEvidence,
  type WorkerEvent,
} from "../src/runtime-protocol.js";
import {
  getRuntimeWorkerRecord,
  saveRuntimeWorkerRecord,
} from "../src/runtime/runtime-worker-store.js";
import { saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { saveWorkerLeaseRecord } from "../src/runtime/worker-lease-store.js";
import { recordRuntimeEventDecision } from "../src/runtime/runtime-event-cursor-store.js";
import {
  getRuntimeWorkerSpoolRecord,
  listPendingRuntimeWorkerSpool,
  saveRuntimeWorkerSpoolRecord,
} from "../src/runtime/worker-message-spool-store.js";
import { deriveRuntimeWorkerToken } from "../src/runtime-worker-auth.js";
import { resetTestRoot } from "./helpers.js";
import { createSession } from "../src/session-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";

function buildPersistedWorkerJob(): RuntimeWorkerJob {
  return {
    job_id: "run-reconnect:node-reconnect:attempt-1:dispatch-1",
    run_id: "run-reconnect",
    node_run_id: "node-reconnect",
    node_id: "node_reconnect",
    node_name: "Reconnect Node",
    node_type: "agent_task",
    attempt: 1,
    dispatch_sequence: 1,
    envelope: {} as never,
    harness: {
      agent_runtime: "local",
      runtime_agent_ref: null,
      harness_profile: null,
      provider_connection: undefined,
      allowed_skills: [],
      allowed_tools: [],
    },
    provision: {
      required: true,
      target_kind: "docker-worker",
      execution_policy: {
        risk_level: "low",
        workspace_access: "none",
        requires_change_approval: false,
        requested_target_kind: "docker-worker",
        resolved_target_kind: "docker-worker",
        reasons: [],
      },
      image: null,
      container_group: null,
      required_capabilities: [],
      env: {},
      workspace: {
        workspace_id: "workspace-reconnect",
        mode: "unknown",
        project_slug: null,
        project_local_repo: null,
        context: null,
        path_scope: null,
        metadata: {},
      },
    },
    trace_context: {
      run_id: "run-reconnect",
      node_run_id: "node-reconnect",
      requested_by: "test",
    },
    created_at: "2026-08-24T00:00:00.000Z",
  };
}

function waitForSocketMessage(
  socket: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("Timed out waiting for Runtime Worker Hub message."));
    }, timeoutMs);
    const onMessage = (data: RawData) => {
      let message: unknown;
      try {
        message = JSON.parse(data.toString("utf-8")) as unknown;
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const record = message as Record<string, unknown>;
      if (!predicate(record)) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(record);
    };
    socket.on("message", onMessage);
  });
}

test("RuntimeWorkerHub resets persisted live connection states on attach", async () => {
  resetTestRoot();
  saveRuntimeWorkerRecord({
    worker_id: "worker-before-restart",
    status: "busy",
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    active_job_id: "job-before-restart",
    expected_at: null,
    registered_at: "2026-07-10T00:00:00.000Z",
    last_heartbeat_at: "2026-07-10T00:00:00.000Z",
    disconnected_at: null,
    released_at: null,
    metadata: {},
  });
  const hub = new RuntimeWorkerHub();
  const server = http.createServer();
  hub.attach(server);

  try {
    const worker = getRuntimeWorkerRecord("worker-before-restart");
    assert.equal(worker?.status, "disconnected");
    assert.equal(worker?.active_job_id, null);
    assert.ok(worker?.disconnected_at);
  } finally {
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("RuntimeWorkerHub restores a persisted dispatch before accepting reconnect replays", async () => {
  resetTestRoot();
  const workerId = "worker-reconnect-001";
  const token = deriveRuntimeWorkerToken(workerId);
  const job = buildPersistedWorkerJob();
  const conversation = createSession({ title: "Worker recovery", workspace_id: "workspace-reconnect" });
  job.node_type = "conversation_turn";
  job.envelope = {
    ...job.envelope,
    workspace_id: conversation.workspace_id!,
    input_payload: { conversation_session_id: conversation.session_id },
  };
  const leaseId = "lease:run-reconnect";
  const timestamp = "2026-08-24T00:00:00.000Z";

  saveRuntimeWorkerRecord({
    worker_id: workerId,
    status: "busy",
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    harness_capabilities: {},
    active_job_id: job.job_id,
    expected_at: null,
    registered_at: timestamp,
    last_heartbeat_at: timestamp,
    disconnected_at: null,
    released_at: null,
    metadata: {
      lease_id: leaseId,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
    },
  });
  saveRuntimeJobRecord({
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    attempt: job.attempt,
    dispatch_sequence: job.dispatch_sequence,
    status: "running",
    worker_id: workerId,
    lease_id: leaseId,
    target_kind: "docker-worker",
    agent_runtime: "local",
    runtime_agent_ref: null,
    created_at: timestamp,
    accepted_at: timestamp,
    finished_at: null,
    last_event_id: null,
    last_error: null,
    compatibility: {
      adapter_kind: "docker-runtime-worker",
      dispatch_id: `worker:${workerId}:${job.job_id}`,
      provider_refs: {},
    },
    job,
  });
  saveWorkerLeaseRecord({
    lease_id: leaseId,
    worker_id: workerId,
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: null,
    execution_ref: null,
    acquired_at: timestamp,
    last_heartbeat_at: timestamp,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });

  const cursorEvent = {
    event_id: `${job.job_id}:evt:4`,
    idempotency_key: `${job.job_id}:evt:4`,
    sequence: 4,
    kind: "worker.progress",
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    worker_id: workerId,
    created_at: timestamp,
    report: {},
  } as WorkerEvent;
  recordRuntimeEventDecision(cursorEvent, { apply: true, reason: "new_event" });

  const server = http.createServer();
  const hub1 = new RuntimeWorkerHub();
  hub1.attach(server);
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `ws://127.0.0.1:${address.port}/ws/runtime-workers/${encodeURIComponent(workerId)}`;

  const register = {
    ...createRuntimeMessageBase(),
    kind: "worker.register" as const,
    worker_id: workerId,
    token,
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    harness_capabilities: {},
    metadata: {},
  };
  const open = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      socket.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.off("open", onOpen);
      reject(error);
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
  });

  const socket1 = new WebSocket(url);
  const registered1 = waitForSocketMessage(socket1, (message) => message.kind === "worker.registered");
  const dispatch1 = waitForSocketMessage(socket1, (message) => message.kind === "job.dispatch");
  await open(socket1);
  socket1.send(JSON.stringify(register));
  await registered1;
  const firstDispatch = await dispatch1;
  assert.equal((firstDispatch.job as Record<string, unknown>).job_id, job.job_id);
  assert.equal(getRuntimeWorkerRecord(workerId)?.active_job_id, job.job_id);
  const socket1Closed = new Promise<void>((resolve) => socket1.once("close", () => resolve()));
  socket1.close();
  await socket1Closed;
  hub1.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

  const hub2 = new RuntimeWorkerHub();
  const events: WorkerEvent[] = [];
  const hub2Messages: Record<string, unknown>[] = [];
  let terminalSpoolWasAcknowledgedBeforeCleanup = false;
  hub2.setEventHandler(async (event) => {
    events.push(event);
  });
  hub2.setTerminalEventHandler(async (event) => {
    if (event.event_id === `${job.job_id}:evt:8`) {
      terminalSpoolWasAcknowledgedBeforeCleanup = Boolean(
        getRuntimeWorkerSpoolRecord("reconnect-event-8")?.acknowledged_at,
      );
    }
  });
  hub2.setEvidenceHandler(async () => undefined);
  const server2 = http.createServer();
  hub2.attach(server2);
  await new Promise<void>((resolve, reject) => {
    server2.listen(0, "127.0.0.1", () => resolve());
    server2.once("error", reject);
  });
  const address2 = server2.address();
  assert.ok(address2 && typeof address2 !== "string");

  const socket2 = new WebSocket(`ws://127.0.0.1:${address2.port}/ws/runtime-workers/${encodeURIComponent(workerId)}`);
  socket2.on("message", (data: RawData) => {
    try {
      hub2Messages.push(JSON.parse(data.toString("utf-8")) as Record<string, unknown>);
    } catch {
      // The assertion below only inspects valid protocol JSON.
    }
  });
  const registered2 = waitForSocketMessage(socket2, (message) => message.kind === "worker.registered");
  const dispatch2 = waitForSocketMessage(socket2, (message) => message.kind === "job.dispatch");
  await open(socket2);
  socket2.send(JSON.stringify({ ...register, message_id: "reconnect-register-2" }));
  await registered2;
  const secondDispatch = await dispatch2;
  assert.equal((secondDispatch.job as Record<string, unknown>).job_id, job.job_id);
  assert.equal(getRuntimeWorkerRecord(workerId)?.active_job_id, job.job_id);

  const replayEvent = {
    ...cursorEvent,
    event_id: `${job.job_id}:evt:5`,
    idempotency_key: `${job.job_id}:evt:5`,
    sequence: 5,
    created_at: "2026-08-24T00:00:05.000Z",
  };
  const replayAck = waitForSocketMessage(
    socket2,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-event-5",
  );
  socket2.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-event-5",
    kind: "worker.event",
    worker_id: workerId,
    event: replayEvent,
  }));
  await replayAck;
  assert.deepEqual(events.map((event) => event.sequence), [5]);
  assert.equal(hub2Messages.some((message) => message.kind === "protocol.error"), false);

  const replayEvidence = (sequence: number) => ({
    evidence_id: `reconnect-evidence-${sequence}`,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    job_id: job.job_id,
    worker_id: workerId,
    sequence,
    kind: "prompt" as const,
    summary: `evidence ${sequence}`,
    storage_uri: null,
    inline_payload: {},
    redaction_status: "not_required" as const,
    created_at: `2026-08-24T00:00:0${sequence}.000Z`,
  }) as WorkerEvidence;
  const gapEvent = {
    ...replayEvent,
    event_id: `${job.job_id}:evt:7`,
    idempotency_key: `${job.job_id}:evt:7`,
    sequence: 7,
    created_at: "2026-08-24T00:00:07.000Z",
  };
  const gapError = waitForSocketMessage(
    socket2,
    (message) => message.kind === "protocol.error" && message.code === "event_sequence_gap",
  );
  const socket2Closed = new Promise<void>((resolve) => socket2.once("close", () => resolve()));
  socket2.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-event-7",
    kind: "worker.event",
    worker_id: workerId,
    event: gapEvent,
  }));
  await gapError;
  await socket2Closed;
  assert.deepEqual(events.map((event) => event.sequence), [5]);
  assert.equal(
    listPendingRuntimeWorkerSpool(workerId).some((pending) => pending.message_id === "reconnect-event-7"),
    true,
  );

  const socket3 = new WebSocket(`ws://127.0.0.1:${address2.port}/ws/runtime-workers/${encodeURIComponent(workerId)}`);
  const registered3 = waitForSocketMessage(socket3, (message) => message.kind === "worker.registered");
  await open(socket3);
  socket3.send(JSON.stringify({ ...register, message_id: "reconnect-register-3" }));
  await registered3;
  const evidenceGapError = waitForSocketMessage(
    socket3,
    (message) => message.kind === "protocol.error" && message.code === "evidence_sequence_gap",
  );
  const evidenceSocket3Closed = new Promise<void>((resolve) => socket3.once("close", () => resolve()));
  socket3.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-evidence-message-2",
    kind: "worker.evidence",
    worker_id: workerId,
    evidence: replayEvidence(2),
  }));
  await evidenceGapError;
  await evidenceSocket3Closed;
  assert.equal(
    listPendingRuntimeWorkerSpool(workerId).some((pending) => pending.message_id === "reconnect-evidence-message-2"),
    true,
  );

  const socket4 = new WebSocket(`ws://127.0.0.1:${address2.port}/ws/runtime-workers/${encodeURIComponent(workerId)}`);
  const registered4 = waitForSocketMessage(socket4, (message) => message.kind === "worker.registered");
  await open(socket4);
  socket4.send(JSON.stringify({ ...register, message_id: "reconnect-register-4" }));
  await registered4;
  const evidenceOneAck = waitForSocketMessage(
    socket4,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-evidence-message-1",
  );
  socket4.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-evidence-message-1",
    kind: "worker.evidence",
    worker_id: workerId,
    evidence: replayEvidence(1),
  }));
  await evidenceOneAck;
  const evidenceTwoAck = waitForSocketMessage(
    socket4,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-evidence-message-2",
  );
  socket4.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-evidence-message-2",
    kind: "worker.evidence",
    worker_id: workerId,
    evidence: replayEvidence(2),
  }));
  await evidenceTwoAck;
  // The previous manager and all transient turn listeners are gone. The new
  // Hub still commits both evidence items before acknowledging their replay.
  const projected = listConversationEvents({ workspaceId: conversation.workspace_id!, sessionId: conversation.session_id });
  assert.equal(projected.length, 2);
  assert.deepEqual(projected.map((event) => (event.payload.source as { evidence_id: string }).evidence_id), ["reconnect-evidence-1", "reconnect-evidence-2"]);
  const missingEvent = {
    ...replayEvent,
    event_id: `${job.job_id}:evt:6`,
    idempotency_key: `${job.job_id}:evt:6`,
    sequence: 6,
    created_at: "2026-08-24T00:00:06.000Z",
  };
  const missingAck = waitForSocketMessage(
    socket4,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-event-6",
  );
  socket4.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-event-6",
    kind: "worker.event",
    worker_id: workerId,
    event: missingEvent,
  }));
  await missingAck;
  const recoveredGapAck = waitForSocketMessage(
    socket4,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-event-7",
  );
  socket4.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-event-7",
    kind: "worker.event",
    worker_id: workerId,
    event: gapEvent,
  }));
  await recoveredGapAck;
  assert.deepEqual(events.map((event) => event.sequence), [5, 6, 7]);

  const terminalEvent = {
    ...replayEvent,
    event_id: `${job.job_id}:evt:8`,
    idempotency_key: `${job.job_id}:evt:8`,
    sequence: 8,
    kind: "worker.completed" as const,
    created_at: "2026-08-24T00:00:08.000Z",
  };
  const terminalAck = waitForSocketMessage(
    socket4,
    (message) => message.kind === "worker.message_ack" && message.acknowledged_message_id === "reconnect-event-8",
  );
  socket4.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    message_id: "reconnect-event-8",
    kind: "worker.event",
    worker_id: workerId,
    event: terminalEvent,
  }));
  await terminalAck;
  assert.equal(terminalSpoolWasAcknowledgedBeforeCleanup, true);

  socket4.close();
  await new Promise<void>((resolve) => socket4.once("close", () => resolve()));
  hub2.close();
  await new Promise<void>((resolve, reject) => {
    server2.close((error) => (error ? reject(error) : resolve()));
  });
});

test("RuntimeWorkerHub keeps a terminal pending spool replay-only across lease recovery", () => {
  resetTestRoot();
  const workerId = "worker-terminal-replay-001";
  const job = buildPersistedWorkerJob();
  const leaseId = "lease:terminal-replay";
  const timestamp = "2026-08-24T00:00:00.000Z";
  const event = {
    event_id: `${job.job_id}:evt:9`,
    idempotency_key: `${job.job_id}:evt:9`,
    sequence: 9,
    kind: "worker.completed",
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    worker_id: workerId,
    created_at: timestamp,
    report: {},
  } as WorkerEvent;
  const workerRecord = saveRuntimeWorkerRecord({
    worker_id: workerId,
    status: "disconnected",
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    harness_capabilities: {},
    active_job_id: job.job_id,
    expected_at: null,
    registered_at: timestamp,
    last_heartbeat_at: timestamp,
    disconnected_at: timestamp,
    released_at: null,
    metadata: {
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
    },
  });
  saveRuntimeJobRecord({
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    attempt: job.attempt,
    dispatch_sequence: job.dispatch_sequence,
    status: "running",
    worker_id: workerId,
    lease_id: leaseId,
    target_kind: "docker-worker",
    agent_runtime: "local",
    runtime_agent_ref: null,
    created_at: timestamp,
    accepted_at: timestamp,
    finished_at: null,
    last_event_id: null,
    last_error: null,
    compatibility: {
      adapter_kind: "docker-runtime-worker",
      dispatch_id: `worker:${workerId}:${job.job_id}`,
      provider_refs: {},
    },
    job,
  });
  saveWorkerLeaseRecord({
    lease_id: leaseId,
    worker_id: workerId,
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: null,
    execution_ref: null,
    acquired_at: timestamp,
    last_heartbeat_at: timestamp,
    expires_at: null,
    released_at: null,
    release_reason: null,
    status: "active",
    last_error: null,
    metadata: {},
  });
  saveRuntimeWorkerSpoolRecord({
    schema_version: 1,
    message_id: "terminal-replay-message-1",
    worker_id: workerId,
    kind: "worker.event",
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    sequence: event.sequence,
    payload: event,
    created_at: timestamp,
    attempts: 1,
    acknowledged_at: null,
    replayed_at: null,
  });

  const hub = new RuntimeWorkerHub();
  const recovered = (hub as unknown as {
    recoverPersistedWorkerDispatch: (record: typeof workerRecord) => {
      job: RuntimeWorkerJob | null;
      dispatchOnRegister: boolean;
    };
  }).recoverPersistedWorkerDispatch(workerRecord);
  assert.equal(recovered.job?.job_id, job.job_id);
  assert.equal(recovered.dispatchOnRegister, false);

  saveWorkerLeaseRecord({
    lease_id: leaseId,
    worker_id: workerId,
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    container_id: null,
    execution_ref: null,
    acquired_at: timestamp,
    last_heartbeat_at: timestamp,
    expires_at: null,
    released_at: timestamp,
    release_reason: "terminal_replay",
    status: "released",
    last_error: null,
    metadata: {},
  });
  const released = (hub as unknown as {
    recoverPersistedWorkerDispatch: (record: typeof workerRecord) => {
      job: RuntimeWorkerJob | null;
      dispatchOnRegister: boolean;
    };
  }).recoverPersistedWorkerDispatch(workerRecord);
  assert.equal(released.job?.job_id, job.job_id);
  assert.equal(released.dispatchOnRegister, false);
  hub.close();
});

test("RuntimeWorkerHub does not redispatch after an event handler failure with a pending spool", async () => {
  resetTestRoot();
  const workerId = "worker-handler-failure-replay";
  const token = deriveRuntimeWorkerToken(workerId);
  const job = buildPersistedWorkerJob();
  const server = http.createServer();
  const hub = new RuntimeWorkerHub();
  hub.setEventHandler(async () => {
    throw new Error("simulated event handler failure");
  });
  hub.attach(server);
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `ws://127.0.0.1:${address.port}/ws/runtime-workers/${encodeURIComponent(workerId)}`;
  const register = {
    ...createRuntimeMessageBase(),
    kind: "worker.register" as const,
    worker_id: workerId,
    token,
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    harness_capabilities: {},
    metadata: {},
  };
  const open = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      socket.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.off("open", onOpen);
      reject(error);
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
  });

  const socket = new WebSocket(url);
  const registered = waitForSocketMessage(socket, (message) => message.kind === "worker.registered");
  await open(socket);
  socket.send(JSON.stringify(register));
  await registered;

  const dispatch = hub.dispatchJob(workerId, job, 1000);
  const dispatchMessage = await waitForSocketMessage(socket, (message) => message.kind === "job.dispatch");
  assert.equal((dispatchMessage.job as Record<string, unknown>).job_id, job.job_id);
  socket.send(JSON.stringify({
    ...createRuntimeMessageBase(),
    kind: "job.ack" as const,
    worker_id: workerId,
    job_id: job.job_id,
    status: "accepted" as const,
    reason: null,
  }));
  await dispatch;

  const event = {
    ...createRuntimeMessageBase(),
    message_id: "handler-failure-event-1",
    kind: "worker.event" as const,
    worker_id: workerId,
    event: {
      event_id: "handler-failure-event-1",
      idempotency_key: "handler-failure-event-1",
      sequence: 1,
      kind: "worker.progress" as const,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      worker_id: workerId,
      created_at: new Date().toISOString(),
      report: {},
    },
  };
  const protocolError = waitForSocketMessage(
    socket,
    (message) => message.kind === "protocol.error" && message.code === "event_handler_failed",
  );
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.send(JSON.stringify(event));
  await protocolError;
  await closed;
  assert.equal(
    listPendingRuntimeWorkerSpool(workerId).some((record) => record.message_id === event.message_id),
    true,
  );

  const reconnect = new WebSocket(url);
  const reconnectMessages: Record<string, unknown>[] = [];
  reconnect.on("message", (data: RawData) => {
    try {
      reconnectMessages.push(JSON.parse(data.toString("utf-8")) as Record<string, unknown>);
    } catch {
      // Ignore malformed test data; protocol messages are asserted below.
    }
  });
  const registeredAgain = waitForSocketMessage(reconnect, (message) => message.kind === "worker.registered");
  await open(reconnect);
  reconnect.send(JSON.stringify({ ...register, message_id: "handler-failure-register-2" }));
  await registeredAgain;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(reconnectMessages.some((message) => message.kind === "job.dispatch"), false);

  reconnect.close();
  await new Promise<void>((resolve) => reconnect.once("close", () => resolve()));
  hub.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("RuntimeWorkerHub marks heartbeat-expired workers stale and invokes cleanup", async () => {
  resetTestRoot();
  saveRuntimeWorkerRecord({
    worker_id: "worker-stale",
    status: "connected",
    version: "0.1.0",
    capabilities: [],
    supported_harnesses: ["local"],
    active_job_id: null,
    expected_at: null,
    registered_at: "2026-07-10T00:00:00.000Z",
    last_heartbeat_at: "2026-07-10T00:00:00.000Z",
    disconnected_at: null,
    released_at: null,
    metadata: {},
  });
  const cleaned: string[] = [];
  const hub = new RuntimeWorkerHub();
  hub.setStaleHandler(async (worker) => {
    cleaned.push(worker.worker_id);
  });

  const stale = hub.sweepStaleWorkers(Date.parse("2026-07-10T00:01:00.000Z"));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(stale, ["worker-stale"]);
  assert.deepEqual(cleaned, ["worker-stale"]);
  assert.equal(getRuntimeWorkerRecord("worker-stale")?.status, "stale");
  hub.close();
});

test("RuntimeWorkerHub binds evidence identity to the active dispatch", () => {
  const activeJob = {
    job_id: "job-identity",
    run_id: "run-identity",
    node_run_id: "node-identity",
  } as RuntimeWorkerJob;
  const evidence = {
    evidence_id: "evidence-identity",
    job_id: activeJob.job_id,
    run_id: activeJob.run_id,
    node_run_id: activeJob.node_run_id,
    worker_id: "worker-identity",
  } as WorkerEvidence;

  assert.equal(matchesEvidenceDispatchIdentity({
    connectionWorkerId: "worker-identity",
    messageWorkerId: "worker-identity",
    activeJob,
    evidence,
  }), true);
  assert.equal(matchesEvidenceDispatchIdentity({
    connectionWorkerId: "worker-identity",
    messageWorkerId: "worker-identity",
    activeJob,
    evidence: { ...evidence, run_id: "spoofed-run" },
  }), false);
  assert.equal(matchesEvidenceDispatchIdentity({
    connectionWorkerId: "worker-identity",
    messageWorkerId: "spoofed-worker",
    activeJob,
    evidence,
  }), false);
});

test("RuntimeWorkerHub binds event identity to the active dispatch", () => {
  const activeJob = {
    job_id: "job-event-identity",
    run_id: "run-event-identity",
    node_run_id: "node-event-identity",
  } as RuntimeWorkerJob;
  const event = {
    event_id: "event-identity",
    idempotency_key: "event-identity",
    sequence: 1,
    kind: "worker.progress",
    job_id: activeJob.job_id,
    run_id: activeJob.run_id,
    node_run_id: activeJob.node_run_id,
    worker_id: "worker-event-identity",
    created_at: "2026-08-23T00:00:00.000Z",
    report: {} as never,
  } as WorkerEvent;

  assert.equal(matchesEventDispatchIdentity({
    connectionWorkerId: "worker-event-identity",
    messageWorkerId: "worker-event-identity",
    activeJob,
    event,
  }), true);
  assert.equal(matchesEventDispatchIdentity({
    connectionWorkerId: "worker-event-identity",
    messageWorkerId: "worker-event-identity",
    activeJob,
    event: { ...event, node_run_id: "spoofed-node" },
  }), false);
  assert.equal(matchesEventDispatchIdentity({
    connectionWorkerId: "worker-event-identity",
    messageWorkerId: "spoofed-worker",
    activeJob,
    event,
  }), false);
});
