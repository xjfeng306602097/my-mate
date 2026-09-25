import path from "node:path";
import { RUNTIME_JOBS_DIR } from "../config.js";
import { getJsonStorageBackend } from "../storage-backend.js";
import { markObservabilityRunDirty } from "../observability-index-dirty.js";
import type { RuntimeDispatchResult } from "../runtime-dispatcher.js";
import type {
  RuntimeAgentRuntime,
  RuntimeWorkerJob,
  WorkerTargetKind,
} from "../runtime-protocol.js";
import { ensureDir, writeJsonAtomic } from "../utils.js";
import {
  listPrimaryRuntimeJobs,
  readPrimaryRuntimeJob,
  writePrimaryRuntimeJob,
} from "../relational/workflow/primary-store.js";

export type RuntimeJobStatus =
  | "created"
  | "queued"
  | "dispatching"
  | "accepted"
  | "deferred"
  | "rejected"
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export interface RuntimeJobRecord {
  job_id: string;
  run_id: string;
  node_run_id: string;
  attempt: number;
  dispatch_sequence: number;
  status: RuntimeJobStatus;
  worker_id: string | null;
  lease_id: string | null;
  target_kind: WorkerTargetKind;
  agent_runtime: RuntimeAgentRuntime;
  runtime_agent_ref: string | null;
  created_at: string;
  accepted_at: string | null;
  finished_at: string | null;
  last_event_id: string | null;
  last_error: string | null;
  execution_kind?: "standard" | "retry" | "failure_replay";
  replay_id?: string | null;
  source_job_id?: string | null;
  identity_digest?: string | null;
  compatibility: {
    adapter_kind: string | null;
    dispatch_id: string | null;
    provider_refs: Record<string, string | null>;
  };
  job: RuntimeWorkerJob;
}

function runRuntimeJobsDir(runId: string): string {
  return path.join(RUNTIME_JOBS_DIR, encodeURIComponent(runId));
}

function legacyRunRuntimeJobsDir(runId: string): string {
  return path.join(RUNTIME_JOBS_DIR, runId);
}

function runtimeJobPath(runId: string, jobId: string): string {
  return path.join(runRuntimeJobsDir(runId), `${encodeURIComponent(jobId)}.json`);
}

function legacyRuntimeJobPath(runId: string, jobId: string): string {
  return path.join(legacyRunRuntimeJobsDir(runId), `${encodeURIComponent(jobId)}.json`);
}

function normalizeRuntimeJobRecord(value: RuntimeJobRecord): RuntimeJobRecord {
  const compatibility = value.compatibility as RuntimeJobRecord["compatibility"] & {
    openclaw_task_id?: string | null;
    openclaw_session_id?: string | null;
  };
  const providerRefs = {
    ...(compatibility?.provider_refs || {}),
  };
  if (compatibility?.openclaw_task_id && providerRefs.task_id === undefined) {
    providerRefs.task_id = compatibility.openclaw_task_id;
  }
  if (compatibility?.openclaw_session_id && providerRefs.session_id === undefined) {
    providerRefs.session_id = compatibility.openclaw_session_id;
  }
  return {
    ...value,
    compatibility: {
      adapter_kind: compatibility?.adapter_kind ?? null,
      dispatch_id: compatibility?.dispatch_id ?? null,
      provider_refs: providerRefs,
    },
  };
}

export function createRuntimeJobRecord(input: {
  job: RuntimeWorkerJob;
  status?: RuntimeJobStatus;
  lastEventId?: string | null;
}): RuntimeJobRecord {
  return {
    job_id: input.job.job_id,
    run_id: input.job.run_id,
    node_run_id: input.job.node_run_id,
    attempt: input.job.attempt,
    dispatch_sequence: input.job.dispatch_sequence,
    status: input.status || "created",
    worker_id: null,
    lease_id: null,
    target_kind: input.job.provision.target_kind,
    agent_runtime: input.job.harness.agent_runtime,
    runtime_agent_ref: input.job.harness.runtime_agent_ref,
    created_at: input.job.created_at,
    accepted_at: null,
    finished_at: null,
    last_event_id: input.lastEventId ?? null,
    last_error: null,
    execution_kind: "standard",
    replay_id: null,
    source_job_id: null,
    identity_digest: null,
    compatibility: {
      adapter_kind: null,
      dispatch_id: null,
      provider_refs: {},
    },
    job: input.job,
  };
}

export function saveRuntimeJobRecord(record: RuntimeJobRecord): RuntimeJobRecord {
  const normalized = normalizeRuntimeJobRecord(record);
  ensureDir(runRuntimeJobsDir(record.run_id));
  const primaryWrite = writePrimaryRuntimeJob(normalized);
  if (primaryWrite !== undefined && !primaryWrite) throw new Error("Workflow relational primary RuntimeJob write was not applied.");
  writeJsonAtomic(runtimeJobPath(normalized.run_id, normalized.job_id), normalized);
  markObservabilityRunDirty(normalized.run_id);
  return normalized;
}

export function getRuntimeJobRecord(
  runId: string,
  jobId: string,
): RuntimeJobRecord | null {
  const primary = readPrimaryRuntimeJob(runId, jobId);
  if (primary !== undefined) return primary ? normalizeRuntimeJobRecord(primary) : null;
  const storage = getJsonStorageBackend();
  const filePath = runtimeJobPath(runId, jobId);
  if (storage.exists(filePath)) return normalizeRuntimeJobRecord(storage.readJson<RuntimeJobRecord>(filePath));
  const legacyPath = legacyRuntimeJobPath(runId, jobId);
  return storage.exists(legacyPath) ? normalizeRuntimeJobRecord(storage.readJson<RuntimeJobRecord>(legacyPath)) : null;
}

export function listRuntimeJobRecords(runId: string): RuntimeJobRecord[] {
  const primary = listPrimaryRuntimeJobs(runId);
  if (primary !== undefined) {
    return primary.map(normalizeRuntimeJobRecord).sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at.localeCompare(b.created_at);
      return a.dispatch_sequence - b.dispatch_sequence;
    });
  }
  const storage = getJsonStorageBackend();
  const records = new Map<string, RuntimeJobRecord>();
  for (const file of storage.listJsonFiles(legacyRunRuntimeJobsDir(runId))) {
    const record = normalizeRuntimeJobRecord(storage.readJson<RuntimeJobRecord>(file));
    records.set(record.job_id, record);
  }
  for (const file of storage.listJsonFiles(runRuntimeJobsDir(runId))) {
    const record = normalizeRuntimeJobRecord(storage.readJson<RuntimeJobRecord>(file));
    records.set(record.job_id, record);
  }
  const values = [...records.values()];
  values.sort((a, b) => {
    if (a.created_at !== b.created_at) {
      return a.created_at.localeCompare(b.created_at);
    }
    return a.dispatch_sequence - b.dispatch_sequence;
  });
  return values;
}

export function listRuntimeJobRecordsForNode(
  runId: string,
  nodeRunId: string,
): RuntimeJobRecord[] {
  return listRuntimeJobRecords(runId).filter((record) => record.node_run_id === nodeRunId);
}

export function nextRuntimeDispatchSequence(runId: string, nodeRunId: string): number {
  const existing = listRuntimeJobRecordsForNode(runId, nodeRunId);
  const maxSequence = existing.reduce(
    (max, record) => Math.max(max, record.dispatch_sequence),
    0,
  );
  return maxSequence + 1;
}

export function findLatestRuntimeJobRecordForNode(
  runId: string,
  nodeRunId: string,
): RuntimeJobRecord | null {
  const records = listRuntimeJobRecordsForNode(runId, nodeRunId);
  return records.at(-1) || null;
}

export function applyRuntimeDispatchResultToJobRecord(
  record: RuntimeJobRecord,
  result: RuntimeDispatchResult,
): RuntimeJobRecord {
  // A Worker can finish before the dispatcher's ACK continuation resumes. In
  // that case the terminal event has already advanced this record to a
  // terminal status; never downgrade it back to `accepted` when the delayed
  // dispatch result is applied.
  if (!["completed", "failed", "cancelled"].includes(record.status)) {
    record.status = result.status;
  }
  record.worker_id = result.worker_id;
  record.lease_id = result.lease_id;
  record.target_kind = result.target_kind;
  record.accepted_at = result.accepted_at || record.accepted_at;
  record.compatibility = {
    adapter_kind: result.compatibility.adapter_kind,
    dispatch_id: result.compatibility.raw_ref.dispatch_id,
    provider_refs: { ...(result.compatibility.raw_ref.provider_refs || {}) },
  };
  return saveRuntimeJobRecord(record);
}
