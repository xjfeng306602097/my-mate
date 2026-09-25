import { createHash } from "node:crypto";
import { appendConversationEvent, type ConversationEventRecord } from "./conversation-event-store.js";
import type { RuntimeWorkerJob, WorkerEvidence } from "./runtime-protocol.js";
import { getSession } from "./session-store.js";
import { normalizeWorkerEvidence } from "./runtime/worker-evidence-normalizer.js";
import { summarizeReasoningProgress } from "./reasoning-progress.js";

export type RuntimeWorkerConversationChannel = "text" | "reasoning" | "evidence";

export interface RuntimeWorkerConversationProjection {
  event: ConversationEventRecord;
  channel: RuntimeWorkerConversationChannel;
  evidence: WorkerEvidence;
  projection_tuple: readonly [string, string, string, string];
}

/** Resolve the destination from the manager's durable dispatch, never the Worker payload. */
export function projectRuntimeWorkerJobEvidenceToConversation(
  job: RuntimeWorkerJob,
  evidence: WorkerEvidence,
): RuntimeWorkerConversationProjection | null {
  if (job.node_type !== "conversation_turn") return null;
  const sessionId = job.envelope.input_payload?.conversation_session_id;
  const session = typeof sessionId === "string" ? getSession(sessionId) : null;
  if (!session || session.workspace_id !== job.envelope.workspace_id ||
    evidence.job_id !== job.job_id || evidence.run_id !== job.run_id || evidence.node_run_id !== job.node_run_id) {
    throw Object.assign(new Error("Runtime Worker conversation evidence does not match its assigned Session."), {
      code: "runtime_worker_conversation_identity_mismatch",
    });
  }
  return projectRuntimeWorkerEvidenceToConversation({
    workspaceId: session.workspace_id,
    sessionId: session.session_id,
    evidence,
    orchestrationEventId: typeof session.metadata.orchestration_event_id === "string"
      ? session.metadata.orchestration_event_id
      : null,
  });
}

function textPayload(evidence: WorkerEvidence): string {
  const payload = evidence.inline_payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const text = (payload as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  return evidence.summary;
}

function channelFor(evidence: WorkerEvidence): RuntimeWorkerConversationChannel {
  if (evidence.kind === "model_text") return "text";
  if (evidence.kind === "thinking") return "reasoning";
  return "evidence";
}

/**
 * The native provider event is the durable replay identity when present.
 * Legacy/synthetic emitters use their evidence id instead.  The kind remains
 * part of the tuple so one native event can legally yield distinct channels.
 */
function projectionTuple(sessionId: string, evidence: WorkerEvidence): readonly [string, string, string, string] {
  const sourceIdentity = evidence.source?.native_event_id
    ? `native:${evidence.source.provider || "unknown"}:${evidence.source.native_event_id}`
    : `evidence:${evidence.evidence_id}`;
  return [sessionId, evidence.job_id, evidence.kind, sourceIdentity];
}

function idempotencyKey(tuple: readonly string[]): string {
  return `runtime-worker-conversation:${createHash("sha256").update(JSON.stringify(tuple)).digest("hex")}`;
}

/**
 * Commits a Worker evidence item to the Conversation event log. `appendConversationEvent`
 * notifies SSE subscribers only after this write completes; callers must await this
 * method before acknowledging the Worker spool record.
 */
export function projectRuntimeWorkerEvidenceToConversation(input: {
  workspaceId: string;
  sessionId: string;
  evidence: WorkerEvidence;
  orchestrationEventId?: string | null;
}): RuntimeWorkerConversationProjection {
  const evidence = normalizeWorkerEvidence(input.evidence);
  const channel = channelFor(evidence);
  const tuple = projectionTuple(input.sessionId, evidence);
  const source = {
    kind: "runtime_worker",
    worker_id: evidence.worker_id,
    job_id: evidence.job_id,
    run_id: evidence.run_id,
    node_run_id: evidence.node_run_id,
    evidence_id: evidence.evidence_id,
    native_event_id: evidence.source?.native_event_id || null,
  };
  const delivery = {
    transport: "worker_evidence",
    projection: "conversation_event",
    durability: "committed",
  };
  const common = {
    session_id: input.sessionId,
    request_id: evidence.job_id,
    channel,
    source,
    delivery,
    worker_evidence: {
      kind: evidence.kind,
      summary: evidence.summary,
      sequence: evidence.sequence || null,
      trace: evidence.trace || null,
      redaction_status: evidence.redaction_status,
      inline_payload: evidence.inline_payload,
      storage_uri: evidence.storage_uri,
      created_at: evidence.created_at,
    },
  };
  const reasoningProgress = channel === "reasoning"
    ? summarizeReasoningProgress(textPayload(evidence))
    : null;
  const projectedWorkerEvidence = channel === "reasoning"
    ? {
        ...common,
        worker_evidence: {
          ...common.worker_evidence,
          summary: reasoningProgress || "Thinking progress updated.",
          inline_payload: reasoningProgress ? { progress: reasoningProgress } : null,
        },
      }
    : common;
  const payload = channel === "text"
    ? { ...common, type: "conversation.delta", delta: textPayload(evidence) }
    : channel === "reasoning"
      ? { ...projectedWorkerEvidence, type: "conversation.reasoning", progress: reasoningProgress || "Thinking progress updated." }
      : { ...common, type: "conversation.evidence" };
  const event = appendConversationEvent({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    type: payload.type,
    payload,
    orchestrationEventId: input.orchestrationEventId || null,
    idempotencyKey: idempotencyKey(tuple),
  });
  return { event, channel, evidence, projection_tuple: tuple };
}
