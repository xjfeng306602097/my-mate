import { getHarness } from "./harness/factory.js";
import { activeRuntimeWorkerEvidenceTrace, recordRuntimeWorkerTraceOutcome, withRuntimeWorkerTrace } from "./lifecycle-tracing.js";
import { buildWorkerEvidenceV2 } from "./evidence-normalizer.js";
import {
  runtimeEventIdempotencyKey,
  type ExecutionArtifactRecord,
  type HarnessResult,
  type HarnessEvidenceEvent,
  type NormalizedExecutionReport,
  type RuntimeWorkerJob,
  type WorkerEvidence,
  type WorkerEvent,
  type RuntimeWorkerToolExecutor,
} from "./types.js";
import { materializeWorkspaceContext } from "./workspace-context.js";
import {
  collectArtifactOutputs,
  prepareArtifactOutputDirectory,
} from "./artifact-collector.js";
import {
  commitScopedWorkspace,
  disposeScopedWorkspace,
  prepareScopedWorkspace,
} from "./scoped-workspace.js";

function nowIso(): string {
  return new Date().toISOString();
}

function eventKindFromReportStatus(
  status: NormalizedExecutionReport["status"],
):
  | "worker.accepted"
  | "worker.progress"
  | "worker.waiting_human"
  | "worker.completed"
  | "worker.failed"
  | "worker.cancelled" {
  if (status === "accepted") {
    return "worker.accepted";
  }
  if (status === "running") {
    return "worker.progress";
  }
  if (status === "waiting_human") {
    return "worker.waiting_human";
  }
  if (status === "failed") {
    return "worker.failed";
  }
  if (status === "cancelled") {
    return "worker.cancelled";
  }
  return "worker.completed";
}

export interface RuntimeWorkerRunResult {
  events: WorkerEvent[];
  evidence: WorkerEvidence[];
}

const FAILURE_ROUTING_PORTS = new Set(["failure", "failed", "error", "rejected"]);

export function buildRuntimeWorkerEvents(
  job: RuntimeWorkerJob,
  workerId: string,
  result: HarnessResult,
): WorkerEvent[] {
  const timeline: Array<
    | { kind: "report"; report: NormalizedExecutionReport }
    | { kind: "handoff"; handoff: NonNullable<typeof result.handoffs>[number] }
  > = [];
  const successHandoffs = (result.handoffs || []).filter(
    (handoff) => !FAILURE_ROUTING_PORTS.has(handoff.port.trim().toLowerCase()),
  );
  const failureHandoffs = (result.handoffs || []).filter(
    (handoff) => FAILURE_ROUTING_PORTS.has(handoff.port.trim().toLowerCase()),
  );
  let successHandoffsAdded = false;
  let failureHandoffsAdded = false;
  for (const report of result.reports) {
    // A handoff makes downstream nodes eligible, so it is only valid once this
    // job is about to report successful completion.
    if (!successHandoffsAdded && report.status === "completed") {
      for (const handoff of successHandoffs) {
        timeline.push({ kind: "handoff", handoff });
      }
      successHandoffsAdded = true;
    }
    if (!failureHandoffsAdded && report.status === "failed") {
      for (const handoff of failureHandoffs) {
        timeline.push({ kind: "handoff", handoff });
      }
      failureHandoffsAdded = true;
    }
    timeline.push({ kind: "report", report });
  }
  return timeline.map((item, index) => {
    const sequence = index + 1;
    const common = (kind: WorkerEvent["kind"], createdAt: string) => ({
      event_id: `${job.job_id}:evt:${sequence}`,
      idempotency_key: runtimeEventIdempotencyKey({
        runId: job.run_id,
        nodeRunId: job.node_run_id,
        jobId: job.job_id,
        sequence,
        kind,
      }),
      sequence,
      kind,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      worker_id: workerId,
      created_at: createdAt,
    });
    if (item.kind === "handoff") {
      const kind = "worker.handoff" as const;
      return {
        ...common(kind, item.handoff.created_at || nowIso()),
        kind,
        handoff: item.handoff,
      } satisfies WorkerEvent;
    }
    const kind = eventKindFromReportStatus(item.report.status);
    return {
      ...common(kind, item.report.created_at || nowIso()),
      kind,
      report: item.report,
    } satisfies WorkerEvent;
  });
}

export async function runRuntimeWorkerJob(
  job: RuntimeWorkerJob,
  options?: {
    workerId?: string;
    signal?: AbortSignal;
    emitEvidence?: (evidence: WorkerEvidence) => Promise<void> | void;
    executeTool?: RuntimeWorkerToolExecutor;
  },
): Promise<RuntimeWorkerRunResult> {
  return withRuntimeWorkerTrace(job, () => executeRuntimeWorkerJob(job, options));
}

async function executeRuntimeWorkerJob(
  job: RuntimeWorkerJob,
  options: Parameters<typeof runRuntimeWorkerJob>[1],
): Promise<RuntimeWorkerRunResult> {
  const workerId = options?.workerId || "runtime-worker-local";
  const scopedWorkspace = prepareScopedWorkspace(job);
  prepareArtifactOutputDirectory(job);
  const materializedContext = materializeWorkspaceContext(job);
  const harness = getHarness(job);
  const signal = options?.signal || new AbortController().signal;
  const evidence: WorkerEvidence[] = [];
  let evidenceSequence = 0;
  const emitEvidence = async (event: HarnessEvidenceEvent): Promise<void> => {
    const record = buildWorkerEvidenceV2({
      job,
      workerId,
      sequence: ++evidenceSequence,
      event: { ...event, trace: { ...activeRuntimeWorkerEvidenceTrace(), ...event.trace } },
    });
    evidence.push(record);
    await options?.emitEvidence?.(record);
  };
  const envelope = job.envelope as Record<string, unknown>;
  await emitEvidence({
    kind: "prompt",
    summary: typeof envelope.intent === "string" ? envelope.intent : `Execute ${job.node_name}`,
    source: {
      provider: job.harness.agent_runtime,
      model: null,
      native_event_id: null,
      synthetic: true,
    },
    inline_payload: {
      node_name: job.node_name,
      agent_runtime: job.harness.agent_runtime,
      runtime_agent_ref: job.harness.runtime_agent_ref,
      allowed_skills: job.harness.allowed_skills,
      allowed_tools: job.harness.allowed_tools,
      workspace_context: materializedContext
        ? {
            manifest_path: materializedContext.relative_manifest_path,
            file_count: materializedContext.file_count,
            total_size_bytes: materializedContext.total_size_bytes,
            manifest_sha256: materializedContext.manifest_sha256,
          }
        : null,
    },
  });
  let result: HarnessResult;
  let deliverables: ExecutionArtifactRecord[];
  try {
    result = await harness.execute(job, emitEvidence, signal, options?.executeTool ? { executeTool: options.executeTool } : undefined);
    recordRuntimeWorkerTraceOutcome(result.reports.at(-1));
    deliverables = collectArtifactOutputs(job);
    if (scopedWorkspace) commitScopedWorkspace(job, scopedWorkspace);
  } catch (error) {
    if (scopedWorkspace && /\b(?:EACCES|EPERM)\b|operation not permitted|permission denied/iu.test(error instanceof Error ? error.message : String(error))) {
      throw Object.assign(new Error("Runtime Worker file access was denied by the Agent Workspace scope."), {
        code: "workspace_scope_denied",
        cause: error,
      });
    }
    throw error;
  } finally {
    if (scopedWorkspace) disposeScopedWorkspace(job, scopedWorkspace);
  }
  if (deliverables.length) {
    for (const report of result.reports) {
      if (report.status === "completed") report.artifacts = deliverables;
    }
    for (const handoff of result.handoffs || []) {
      const content = handoff.content && typeof handoff.content === "object" && !Array.isArray(handoff.content)
        ? handoff.content as Record<string, unknown>
        : { summary: handoff.content };
      handoff.content = { ...content, artifacts: deliverables };
      handoff.content_ref = deliverables[0]?.storage_uri || null;
    }
  }
  return {
    events: buildRuntimeWorkerEvents(job, workerId, result),
    evidence,
  };
}
