import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { assertRelationalRuntimeStartupGate, inspectRelationalRuntimeGate } from "../src/relational-runtime-gate.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "../src/relational/workflow/primary-store.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { saveNodeRuns, listNodeRuns } from "../src/node-run-store.js";
import { createRuntimeJobRecord, listRuntimeJobRecords, saveRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { listRuntimeWorkerRecords, saveRuntimeWorkerRecord } from "../src/runtime/runtime-worker-store.js";
import { listWorkerEvidence, saveWorkerEvidence } from "../src/runtime/worker-evidence-store.js";
import { listAllAgentDags } from "../src/agent-orchestration-store.js";
import { listAgentRuns } from "../src/agent-runtime-store.js";
import type { NodeRunRecord } from "../src/types.js";
import type { RuntimeWorkerJob, WorkerEvidence } from "../src/runtime-protocol.js";

test("workflow runtime primary seam serves NodeRun, RuntimeJob, RuntimeWorker, and WorkerEvidence after mirror removal", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-seam-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previous = { dataDir: process.env.MY_MATE_DATA_DIR, sqlitePath: process.env.MY_MATE_SQLITE_PATH, backend: process.env.MY_MATE_STORAGE_BACKEND, resolvedDataDir: DATA_DIR };
  const runId = "runtime-seam-run";
  const nodeRunId = "runtime-seam-node";
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    overrideDataDir(root);
    const sqliteBackend = createJsonStorageBackend("sqlite");
    setJsonStorageBackend(sqliteBackend);
    const timestamp = "2026-08-20T00:00:00.000Z";
    const nodeRun = { node_run_id: nodeRunId, run_id: runId, status: "ready", progress: { percent: 0, message: "Ready", updated_at: timestamp }, attempt: 1, started_at: null, finished_at: null } as NodeRunRecord;
    saveNodeRuns(runId, [nodeRun]);
    saveRuntimeWorkerRecord({ worker_id: "runtime-seam-worker", status: "connected", version: "1", capabilities: [], supported_harnesses: [], active_job_id: null, expected_at: null, registered_at: timestamp, last_heartbeat_at: timestamp, disconnected_at: null, released_at: null, metadata: { seam: true } });
    const job = { job_id: "runtime-seam-job", run_id: runId, node_run_id: nodeRunId, node_id: "runtime-seam-node-def", node_name: "Seam", node_type: "agent_task", attempt: 1, dispatch_sequence: 1, envelope: {}, harness: { agent_runtime: "local", runtime_agent_ref: null, harness_profile: null, allowed_skills: [], allowed_tools: [] }, provision: { required: false, target_kind: "local", execution_policy: "local", image: null, container_group: null, required_capabilities: [], env: {}, workspace: { workspace_id: "default", mode: "unknown", project_slug: null, project_local_repo: null, metadata: {} } }, trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: "test" }, created_at: timestamp } as unknown as RuntimeWorkerJob;
    saveRuntimeJobRecord(createRuntimeJobRecord({ job }));
    saveWorkerEvidence({ evidence_schema_version: 2, evidence_id: "runtime-seam-evidence", run_id: runId, node_run_id: nodeRunId, job_id: job.job_id, worker_id: "runtime-seam-worker", kind: "log", summary: "seam", source: { provider: null, model: null, native_event_id: "native-seam", synthetic: false }, trace: { trace_id: "trace", span_id: "span", parent_span_id: null, tool_call_id: null }, storage_uri: null, inline_payload: { ok: true }, redaction_status: "not_required", created_at: timestamp });
    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["workflow-runtime"], targetPhase: "shadow", updatedBy: "runtime-seam-test" });
    assert.equal(cutover.domains[0]?.parity.ok, true);
    const database = (await import("../src/db/sqlite-database.js")).openRelationalDatabase(databasePath);
    database.prepare("UPDATE domain_cutovers SET phase='relational_primary', primary_source='relational', watermark='runtime-seam' WHERE domain='workflow-runtime'").run();
    database.prepare(`INSERT INTO relational_runtime_workers(worker_id,status,capacity,last_heartbeat_at,metadata_json,created_at,updated_at)
      VALUES ('retained-worker','legacy',0,?,?,?,?)`).run(timestamp, JSON.stringify({ legacy_placeholder: true }), timestamp, timestamp);
    database.prepare(`INSERT INTO relational_agent_runs(agent_run_id,workspace_id,attempt,kind,status,metadata_json,created_at)
      VALUES ('retained-agent-run','default',1,'legacy-event','completed',?,?)`).run(JSON.stringify({ legacy_placeholder: true }), timestamp);
    assert.equal(isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }), true);
    database.prepare(`INSERT INTO relational_agent_runs(agent_run_id,workspace_id,attempt,kind,status,metadata_json,created_at)
      VALUES ('invalid-new-agent-run','default',1,'direct','queued',?,?)`).run(JSON.stringify({ agent_run_id: "invalid-new-agent-run", workspace_id: "default" }), timestamp);
    database.close();
    const invalidGate = inspectRelationalRuntimeGate();
    assert.equal(invalidGate.primary_compatible, false);
    assert.match(invalidGate.failure || "", /agent run envelope/u);
    assert.throws(() => assertRelationalRuntimeStartupGate(), /RELATIONAL_STARTUP_GATE_BLOCKED/u);
    const repairedDatabase = (await import("../src/db/sqlite-database.js")).openRelationalDatabase(databasePath);
    repairedDatabase.prepare("DELETE FROM relational_agent_runs WHERE agent_run_id='invalid-new-agent-run'").run();
    repairedDatabase.close();
    assert.equal(inspectRelationalRuntimeGate().primary_compatible, true);
    const storage = getJsonStorageBackend();
    for (const file of storage.listJsonFiles(path.join(root, "node-runs", runId))) storage.removeJson(file);
    for (const file of storage.listJsonFiles(path.join(root, "runtime-jobs", runId))) storage.removeJson(file);
    storage.removeJson(path.join(root, "runtime-workers", "runtime-seam-worker.json"));
    for (const file of storage.listJsonFiles(path.join(root, "worker-evidence", runId))) storage.removeJson(file);
    assert.equal(listNodeRuns(runId)[0]?.node_run_id, nodeRunId);
    assert.equal(listRuntimeJobRecords(runId)[0]?.job_id, job.job_id);
    assert.equal(listRuntimeWorkerRecords()[0]?.worker_id, "runtime-seam-worker");
    assert.equal(listRuntimeWorkerRecords().some((worker) => worker.worker_id === "retained-worker"), false);
    assert.equal(listAgentRuns("default").some((run) => run.agent_run_id === "retained-agent-run"), false);
    assert.deepEqual(listAllAgentDags(), []);
    assert.equal(listWorkerEvidence(runId)[0]?.evidence_id, "runtime-seam-evidence");
  } finally {
    if (previous.dataDir === undefined) delete process.env.MY_MATE_DATA_DIR; else process.env.MY_MATE_DATA_DIR = previous.dataDir;
    if (previous.sqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previous.sqlitePath;
    if (previous.backend === undefined) delete process.env.MY_MATE_STORAGE_BACKEND; else process.env.MY_MATE_STORAGE_BACKEND = previous.backend;
    overrideDataDir(previous.resolvedDataDir);
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workflow runtime primary assigns a new sequence when recovery creates a second job", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-sequence-"));
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  const previous = { dataDir: process.env.MY_MATE_DATA_DIR, sqlitePath: process.env.MY_MATE_SQLITE_PATH, backend: process.env.MY_MATE_STORAGE_BACKEND, resolvedDataDir: DATA_DIR };
  const runId = "runtime-sequence-run";
  const nodeRunId = "runtime-sequence-node";
  const timestamp = "2026-08-20T00:00:00.000Z";
  const makeJob = (jobId: string): RuntimeWorkerJob => ({
    job_id: jobId,
    run_id: runId,
    node_run_id: nodeRunId,
    node_id: "runtime-sequence-node-def",
    node_name: "Sequence",
    node_type: "agent_task",
    attempt: 1,
    dispatch_sequence: 1,
    envelope: {},
    harness: { agent_runtime: "local", runtime_agent_ref: null, harness_profile: null, allowed_skills: [], allowed_tools: [] },
    provision: { required: false, target_kind: "local", execution_policy: "local", image: null, container_group: null, required_capabilities: [], env: {}, workspace: { workspace_id: "default", mode: "unknown", project_slug: null, project_local_repo: null, metadata: {} } },
    trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: "test" },
    created_at: timestamp,
  } as unknown as RuntimeWorkerJob);
  try {
    process.env.MY_MATE_DATA_DIR = root;
    process.env.MY_MATE_SQLITE_PATH = databasePath;
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    overrideDataDir(root);
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    saveNodeRuns(runId, [{ node_run_id: nodeRunId, run_id: runId, status: "ready", progress: { percent: 0, message: "Ready", updated_at: timestamp }, attempt: 1, started_at: null, finished_at: null } as NodeRunRecord]);
    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["workflow-runtime"], targetPhase: "shadow", updatedBy: "runtime-sequence-test" });
    assert.equal(cutover.domains[0]?.parity.ok, true);
    const database = (await import("../src/db/sqlite-database.js")).openRelationalDatabase(databasePath);
    database.prepare("UPDATE domain_cutovers SET phase='relational_primary', primary_source='relational', watermark='runtime-sequence' WHERE domain='workflow-runtime'").run();
    database.close();
    saveRuntimeJobRecord(createRuntimeJobRecord({ job: makeJob("runtime-sequence-job-1"), status: "failed" }));
    const second = createRuntimeJobRecord({ job: makeJob("runtime-sequence-job-2"), status: "dispatching" });
    const savedSecond = saveRuntimeJobRecord(second);
    assert.equal(savedSecond.dispatch_sequence, 2);
    assert.equal(savedSecond.job.dispatch_sequence, 2);
    assert.deepEqual(listRuntimeJobRecords(runId).map((job) => [job.job_id, job.dispatch_sequence]), [
      ["runtime-sequence-job-1", 1],
      ["runtime-sequence-job-2", 2],
    ]);
  } finally {
    if (previous.dataDir === undefined) delete process.env.MY_MATE_DATA_DIR; else process.env.MY_MATE_DATA_DIR = previous.dataDir;
    if (previous.sqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH; else process.env.MY_MATE_SQLITE_PATH = previous.sqlitePath;
    if (previous.backend === undefined) delete process.env.MY_MATE_STORAGE_BACKEND; else process.env.MY_MATE_STORAGE_BACKEND = previous.backend;
    overrideDataDir(previous.resolvedDataDir);
    getJsonStorageBackend().dispose?.();
    setJsonStorageBackend(createJsonStorageBackend("file-json"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
