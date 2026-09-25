import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import { deriveRuntimeWorkerToken } from "../src/runtime-worker-auth.js";
import {
  createRuntimeJobRecord,
  getRuntimeJobRecord,
  saveRuntimeJobRecord,
} from "../src/runtime/runtime-job-store.js";
import { recordRuntimeEventDecision } from "../src/runtime/runtime-event-cursor-store.js";
import { saveRuntimeWorkerRecord } from "../src/runtime/runtime-worker-store.js";
import { saveWorkerLeaseRecord } from "../src/runtime/worker-lease-store.js";
import type { RuntimeWorkerJob, WorkerEvent } from "../src/runtime-protocol.js";

const phase = process.argv[2] || "serve";
const port = Number(process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_PORT || 4321);
const workerId = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_WORKER_ID || "worker-process-restart";
const runId = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_RUN_ID || "run-process-restart";
const nodeRunId = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_NODE_RUN_ID || "node-process-restart";
const jobId = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_JOB_ID || `${runId}:${nodeRunId}:attempt-1:dispatch-1`;
const leaseId = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_LEASE_ID || `lease:${jobId}`;
const statePath = process.env.MY_MATE_RUNTIME_PROCESS_SMOKE_STATE || "";
const timestamp = "2026-08-25T00:00:00.000Z";

function buildJob(): RuntimeWorkerJob {
  return {
    job_id: jobId,
    run_id: runId,
    node_run_id: nodeRunId,
    node_id: "node_process_restart",
    node_name: "Process restart recovery",
    node_type: "agent_task",
    attempt: 1,
    dispatch_sequence: 1,
    envelope: {
      run_id: runId,
      node_run_id: nodeRunId,
      template_id: "runtime-worker-process-restart",
      template_version: 1,
      workspace_id: "workspace-process-restart",
      requested_by: "process-restart-smoke",
      intent: "Verify Worker survives Control Plane restart",
      node_id: "node_process_restart",
      node_name: "Process restart recovery",
      node_type: "agent_task",
      agent_profile: "process-restart-smoke",
      runtime_agent_ref: null,
      agent_runtime: "local",
      harness_profile: null,
      allowed_skills: [],
      allowed_tools: [],
      registry_provenance: {
        agent_profile_requested: "process-restart-smoke",
        agent_profile_resolved: "process-restart-smoke",
        agent_profile_status: "active",
        agent_profile_source: "smoke",
        runtime_agent_ref_source: "smoke",
        skill_bindings: [],
        tool_bindings: [],
      },
      timeout_seconds: 900,
      parallelism_budget: 1,
      retry_policy: { max_attempts: 1, attempt: 1 },
      input_payload: {
        node_config: {
          deterministic_human_gate: {
            gate_id: "gate-process-restart",
            kind: "human_input",
            summary: "Resume after Control Plane restart",
            input_schema: { type: "object", required: ["resume"] },
          },
        },
      },
      output_contract: {},
      trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: "process-restart-smoke" },
    },
    harness: {
      agent_runtime: "local",
      runtime_agent_ref: null,
      harness_profile: null,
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
        reasons: ["Cross-process restart smoke fixture."],
      },
      image: null,
      container_group: null,
      required_capabilities: [],
      env: {},
      workspace: {
        workspace_id: "workspace-process-restart",
        mode: "unknown",
        project_slug: null,
        project_local_repo: null,
        context: null,
        path_scope: null,
        metadata: {},
      },
    },
    trace_context: { run_id: runId, node_run_id: nodeRunId, requested_by: "process-restart-smoke" },
    created_at: timestamp,
  } as RuntimeWorkerJob;
}

function writeState(patch: Record<string, unknown>): void {
  if (!statePath) return;
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
  } catch {
    // First state write.
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, "utf8");
}

function seed(): void {
  const job = buildJob();
  saveRuntimeWorkerRecord({
    worker_id: workerId,
    status: "disconnected",
    version: "0.1.0",
    capabilities: ["workspace", "evidence", "control.resume", "human-gate.native"],
    supported_harnesses: ["local"],
    harness_capabilities: { local: { controls: ["resume", "cancel"], native_human_gate: true } },
    active_job_id: job.job_id,
    expected_at: null,
    registered_at: timestamp,
    last_heartbeat_at: timestamp,
    disconnected_at: timestamp,
    released_at: null,
    metadata: { job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id },
  });
  saveRuntimeJobRecord({
    ...createRuntimeJobRecord({ job, status: "running" }),
    worker_id: workerId,
    lease_id: leaseId,
    compatibility: { adapter_kind: "docker-runtime-worker", dispatch_id: `worker:${workerId}:${job.job_id}`, provider_refs: {} },
  });
  saveWorkerLeaseRecord({
    lease_id: leaseId,
    worker_id: workerId,
    job_id: job.job_id,
    target_kind: "docker-worker",
    run_id: runId,
    node_run_id: nodeRunId,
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
  writeState({ seeded: true, worker_id: workerId, job_id: job.job_id, token: deriveRuntimeWorkerToken(workerId) });
}

async function serve(): Promise<void> {
  const hub = new RuntimeWorkerHub();
  hub.expectWorker({ workerId, token: deriveRuntimeWorkerToken(workerId) });
  let events: string[] = [];
  try {
    const prior = JSON.parse(fs.readFileSync(statePath, "utf8")) as { events?: unknown };
    if (Array.isArray(prior.events)) {
      events = prior.events.filter((event): event is string => typeof event === "string");
    }
  } catch {
    // The first Hub starts from an empty event history.
  }
  hub.setEventHandler(async (event: WorkerEvent) => {
    const decision = recordRuntimeEventDecision(event, { apply: true, reason: "new_event" });
    events.push(event.kind);
    const job = getRuntimeJobRecord(runId, jobId);
    if (job) {
      if (event.kind === "worker.waiting_human") job.status = "waiting_human";
      if (event.kind === "worker.completed") {
        job.status = "completed";
        job.finished_at = event.created_at;
      }
      job.last_event_id = event.event_id;
      saveRuntimeJobRecord(job);
    }
    writeState({ events, last_sequence: decision.last_sequence, status: event.kind === "worker.completed" ? "completed" : event.kind === "worker.waiting_human" ? "waiting" : "running" });
  });

  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  });
  hub.attach(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  writeState({ listening: true, phase });

  if (phase === "second") {
    const worker = await hub.waitForWorker(workerId, 15_000);
    writeState({ worker_status: worker.status, worker_active_job_id: worker.active_job_id });
    const resumed = hub.sendControl({
      workerId,
      jobId,
      controlId: `control-process-restart-${Date.now()}`,
      action: "resume",
      gateId: "gate-process-restart",
      payload: { resume: true },
      reason: "control_plane_process_restart_smoke",
    });
    writeState({ resumed, worker_status: worker.status });
  }

  const shutdown = () => {
    hub.close();
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (phase === "seed") seed();
else await serve();
