import type { Express } from "express";
import { appendConversationEvent } from "../conversation-event-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "../conversation-turn-lease-store.js";
import { getRequestAuthContext, hasPermission } from "../request-security.js";
import { recordRuntimeWorkerReviewDisposition } from "../runtime-worker-conversation-turn.js";
import { getRuntimeJobRecord } from "../runtime/runtime-job-store.js";
import { getSession, saveSessionFromAsyncProjection } from "../session-store.js";
import { getLatestTaskCheckpoint, getTaskCheckpoint } from "../task-checkpoint-store.js";
import type { SessionRecord, TaskCheckpointRecord } from "../types.js";
import { isPlainObject } from "../utils.js";

export function runtimeWorkerReviewAllowsResume(session: SessionRecord, checkpoint: TaskCheckpointRecord): boolean {
  const review = session.metadata?.runtime_worker_review_disposition;
  const worker = session.metadata?.runtime_worker_turn;
  if (checkpoint.status !== "waiting_human" || !isPlainObject(review) || !isPlainObject(worker) ||
    review.checkpoint_id !== checkpoint.checkpoint_id || review.checkpoint_version !== checkpoint.version ||
    worker.checkpoint_id !== checkpoint.checkpoint_id || review.job_id !== worker.job_id ||
    typeof worker.run_id !== "string" || typeof worker.job_id !== "string") return false;
  const job = getRuntimeJobRecord(worker.run_id, worker.job_id);
  return !!job && !["created", "dispatching", "accepted", "running", "waiting_human"].includes(job.status);
}

export function registerRuntimeWorkerReviewRoutes(app: Express, invalidateSessionWorkspace: (sessionId: string) => void): void {
  app.post("/api/sessions/:sessionId/checkpoints/:checkpointId/review", (req, res) => {
    const context = getRequestAuthContext();
    if (!context || !hasPermission("gate.resolve") ||
      !["user", "development"].includes(context.principal.principal_type)) {
      return res.status(403).json({ code: "runtime_worker_review_forbidden", message: "Worker side effects require an authorized human reviewer." });
    }
    const sessionId = String(req.params.sessionId);
    const checkpointId = String(req.params.checkpointId);
    const session = getSession(sessionId);
    const checkpoint = session && getTaskCheckpoint(sessionId, checkpointId, session.workspace_id);
    if (!session || !checkpoint || session.workspace_id !== context.selected_workspace.workspace_id) {
      return res.status(404).json({ code: "not_found", message: "Session or Task checkpoint not found." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.job_id !== "string" || !body.job_id.trim() || !Number.isSafeInteger(body.checkpoint_version) ||
      !Array.isArray(body.tool_call_ids) || body.tool_call_ids.some((id) => typeof id !== "string" || !id.trim()) ||
      !["continue", "stop"].includes(String(body.decision))) {
      return res.status(400).json({ code: "invalid_worker_review", message: "Review requires job_id, checkpoint_version, tool_call_ids and continue or stop." });
    }
    if (isConversationTurnLeaseActive(getConversationTurnLease(session.workspace_id, sessionId))) {
      return res.status(409).json({ code: "conversation_turn_in_progress", message: "Wait for the active Conversation turn before reviewing its effects." });
    }
    const toolCallIds = [...new Set(body.tool_call_ids as string[])].sort();
    const reviewedBy = context.principal.principal_id;
    const receipt = session.metadata?.runtime_worker_review_receipt;
    const replay = isPlainObject(receipt) && receipt.checkpoint_id === checkpointId &&
      receipt.checkpoint_version === body.checkpoint_version && receipt.job_id === body.job_id &&
      receipt.decision === body.decision && receipt.reviewed_by === reviewedBy &&
      JSON.stringify(receipt.tool_call_ids) === JSON.stringify(toolCallIds) &&
      receipt.result_version === checkpoint.version && getLatestTaskCheckpoint(sessionId)?.checkpoint_id === checkpointId;
    if (!replay && isPlainObject(receipt) && receipt.checkpoint_id === checkpointId &&
      receipt.checkpoint_version === body.checkpoint_version && receipt.job_id === body.job_id) {
      return res.status(409).json({ code: "runtime_worker_review_already_recorded", message: "This checkpoint review already has a recorded decision." });
    }
    try {
      const reviewed = replay ? checkpoint : recordRuntimeWorkerReviewDisposition({
        sessionId, checkpointId, jobId: body.job_id, checkpointVersion: body.checkpoint_version as number,
        toolCallIds, decision: body.decision as "continue" | "stop", reviewedBy,
      });
      const current = getSession(sessionId)!;
      current.metadata = { ...current.metadata, runtime_worker_review_receipt: {
        checkpoint_id: checkpointId, checkpoint_version: body.checkpoint_version, job_id: body.job_id,
        tool_call_ids: toolCallIds, decision: body.decision, reviewed_by: reviewedBy, result_version: reviewed.version,
      } };
      if (body.decision === "stop") current.status = "failed";
      saveSessionFromAsyncProjection(current, "runtime_worker_effects_reviewed");
      appendConversationEvent({ workspaceId: session.workspace_id, sessionId, type: "runtime_worker.effects_reviewed",
        idempotencyKey: `worker-review:${checkpointId}:${body.checkpoint_version}:${body.job_id}`,
        payload: { checkpoint_id: checkpointId, checkpoint_version: body.checkpoint_version, job_id: body.job_id,
          tool_call_ids: toolCallIds, decision: body.decision, reviewed_by: reviewedBy } });
      invalidateSessionWorkspace(sessionId);
      return res.json({ checkpoint: reviewed, decision: body.decision, idempotent_replay: replay,
        can_resume: runtimeWorkerReviewAllowsResume(current, reviewed) });
    } catch (error) {
      return res.status(409).json({ code: (error as { code?: string }).code || "runtime_worker_review_stale",
        message: error instanceof Error ? error.message : "Worker review no longer matches the checkpoint." });
    }
  });
}
