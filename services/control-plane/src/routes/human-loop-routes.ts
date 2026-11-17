import type { Express } from "express";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";
import { getSession } from "../session-store.js";
import { getAgentDag, getAgentDagGate, getAgentTask, listAgentDags } from "../agent-orchestration-store.js";
import { getAgentRun } from "../agent-runtime-store.js";
import { getConversationAction, listConversationActions, saveConversationAction } from "../conversation-action-store.js";
import { acquireConversationTurnLease, releaseConversationTurnLease } from "../conversation-turn-lease-store.js";
import { humanQuestionAnswerable, publicHumanQuestion, recordHumanReply } from "../human-input.js";
import { enqueueHumanReview, pendingHumanReviews, processHumanReview, publicHumanReview } from "../human-review-service.js";
import { pendingHumanLoopSessions, settleHumanLoop } from "../human-loop-outbox.js";
import { humanInputContinuation } from "../human-input.js";
import { getLatestTaskCheckpoint } from "../task-checkpoint-store.js";

export function registerHumanLoopRoutes(app: Express, options: {
  fetchImpl?: typeof fetch;
  recover: (sessionId: string) => Promise<unknown>;
  runDag: (input: { workspaceId: string; dagId: string }) => Promise<unknown>;
}): void {
  const processing = new Set<string>();
  const pendingReview = (item: ReturnType<typeof listConversationActions>[number]) => item.human_review_job && (
    ["queued", "running"].includes(item.human_review_job.state) ||
    item.human_review_job.state === "waiting" && item.human_review_job.intent === "continue" && !!item.human_review_job.decision && item.human_review_job.decision.decision !== "clarify" ||
    item.human_review_job.state === "applied" && !item.human_review_job.resume_dispatched);
  const recover = async () => {
    for (const entry of pendingHumanLoopSessions()) {
      if (processing.has(entry.session_id)) continue;
      processing.add(entry.session_id);
      try {
        for (const action of listConversationActions(entry.session_id).filter(pendingReview)) await processHumanReview(action, options);
        const session = getSession(entry.session_id);
        const queued = listConversationActions(entry.session_id).filter(action => action.human_input?.state === "queued");
        const checkpoint = session ? getLatestTaskCheckpoint(session.session_id, entry.workspace_id) : null;
        const dag = typeof session?.metadata.agent_dag_id === "string" ? getAgentDag(entry.workspace_id, session.metadata.agent_dag_id) : null;
        const task = typeof session?.metadata.agent_task_id === "string" ? getAgentTask(entry.workspace_id, session.metadata.agent_task_id) : null;
        const run = task?.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id) : null;
        const stale = !session || session.archived || queued.some(action => checkpoint && (
          ["completed", "failed", "superseded"].includes(checkpoint.status) ||
          !action.human_continuation?.source_message_ids.includes(checkpoint.source_user_message_id))) ||
          session.metadata.subagent === true && (!dag || ["completed", "failed", "cancelled"].includes(dag.status) || run?.session_id !== session.session_id);
        if (stale) {
          for (const action of queued) {
            action.human_input!.state = "superseded";
            action.human_input!.error = "The original Agent turn was superseded or stopped. The answer remains recorded and was not executed.";
            saveConversationAction(action);
          }
        } else {
          const continuation = humanInputContinuation(session);
          if (continuation) await options.recover(entry.session_id);
          else if (!listConversationActions(entry.session_id).some(pendingReview)) settleHumanLoop(entry.workspace_id, entry.session_id, entry.revision);
        }
        if (!listConversationActions(entry.session_id).some(action => pendingReview(action) || action.human_input?.state === "queued")) settleHumanLoop(entry.workspace_id, entry.session_id, entry.revision);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        for (const action of listConversationActions(entry.session_id).filter(item => item.human_input?.state === "queued")) {
          if (action.human_input!.error === detail) continue;
          action.human_input!.error = detail;
          if ((error as { code?: string })?.code === "human_input_route_changed") action.human_input!.state = "deferred";
          saveConversationAction(action);
        }
        if (!listConversationActions(entry.session_id).some(action => pendingReview(action) || action.human_input?.state === "queued")) settleHumanLoop(entry.workspace_id, entry.session_id, entry.revision);
      } finally { processing.delete(entry.session_id); }
    }
  };
  app.locals.recoverHumanLoop = recover;

  const ownedSessions = (sessionId: string, workspaceId: string, dags = listAgentDags(workspaceId, sessionId)): string[] => [sessionId, ...dags
    .flatMap(dag => dag.nodes.map(node => getAgentTask(workspaceId, node.task_id)?.assigned_agent_run_id))
    .flatMap(runId => { const run = runId ? getAgentRun(runId) : null; return run?.session_id ? [run.session_id] : []; })];

  app.get("/api/sessions/:sessionId/human-interactions", (req, res) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const sessionId = String(req.params.sessionId);
    const session = getSession(sessionId);
    if (!session || session.workspace_id !== workspaceId) return res.status(404).json({ code: "session_not_found" });
    // Offer only questions the respond route below would accept; an answered
    // one (queued) stays visible while its continuation is processed.
    // This route is polled by every open Task. Listing the workspace's DAGs
    // parses all of them, so do it once for both the questions and reviews.
    const dags = listAgentDags(workspaceId, sessionId);
    const questions = [...new Set(ownedSessions(sessionId, workspaceId, dags))].flatMap(ownerId => {
      const checkpoint = getLatestTaskCheckpoint(ownerId, workspaceId);
      return listConversationActions(ownerId)
        .filter(action => action.human_input && (action.human_input.state === "queued" ||
          ["waiting", "deferred"].includes(action.human_input.state) && humanQuestionAnswerable(action.action_id, checkpoint)))
        .map(publicHumanQuestion);
    });
    return res.json({ requests: [...questions, ...pendingHumanReviews(workspaceId, sessionId, dags).map(({ dag, gate }) => publicHumanReview(dag, gate))] });
  });

  app.post("/api/sessions/:sessionId/human-interactions/:requestId/respond", (req, res) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const sessionId = String(req.params.sessionId);
    const requestId = String(req.params.requestId);
    const session = getSession(sessionId);
    if (!session || session.workspace_id !== workspaceId || session.archived) return res.status(404).json({ code: "session_not_found" });
    const input = req.body;
    if (!input || !["discuss", "continue", "defer"].includes(input.intent) || typeof input.text !== "string" ||
      !Number.isInteger(input.expected_revision) || typeof input.idempotency_key !== "string") return res.status(400).json({ code: "human_input_invalid" });
    const gate = getAgentDagGate(workspaceId, requestId);
    const dag = gate ? getAgentDag(workspaceId, gate.dag_id) : null;
    const ownerId = gate && dag?.session_id === sessionId ? sessionId : ownedSessions(sessionId, workspaceId)
      .find(candidate => getConversationAction(candidate, requestId)?.human_input);
    if (!ownerId) return res.status(404).json({ code: "human_input_not_found" });
    const lease = acquireConversationTurnLease({ workspaceId, sessionId: ownerId, requestId: `human-reply:${input.idempotency_key}` });
    if (!lease) return res.status(409).json({ code: "human_input_busy", message: "This Agent is processing another turn. Your input has not been submitted; try again shortly." });
    try {
      if (gate && dag) {
        const context = getRequestAuthContext();
        if (!context) throw new Error("A trusted request context is required.");
        const action = enqueueHumanReview(dag, gate, input, context);
        return res.json({ state: action.human_review_job!.state, request: publicHumanReview(dag, gate) });
      }
      const owner = getSession(ownerId)!;
      const question = getConversationAction(ownerId, requestId);
      const checkpoint = getLatestTaskCheckpoint(ownerId, workspaceId);
      if (question?.human_input?.response?.idempotency_key !== input.idempotency_key && !humanQuestionAnswerable(requestId, checkpoint)) {
        return res.status(409).json({ code: "human_input_stale", message: "The conversation has moved on since this question was asked, so this answer was not sent. Reply in the chat instead." });
      }
      if (owner.metadata.subagent === true) {
        const childDag = typeof owner.metadata.agent_dag_id === "string" ? getAgentDag(workspaceId, owner.metadata.agent_dag_id) : null;
        const task = typeof owner.metadata.agent_task_id === "string" ? getAgentTask(workspaceId, owner.metadata.agent_task_id) : null;
        const run = task?.assigned_agent_run_id ? getAgentRun(task.assigned_agent_run_id) : null;
        if (!childDag || ["cancelled", "completed", "failed"].includes(childDag.status) || run?.session_id !== ownerId) {
          return res.status(409).json({ code: "human_input_stale", message: "The original worker was superseded or stopped." });
        }
      }
      const answered = recordHumanReply(ownerId, requestId, input);
      return res.json({ state: answered.human_input!.state, request: publicHumanQuestion(answered) });
    } catch (error) {
      return res.status(409).json({ code: (error as { code?: string }).code || "human_input_failed", message: error instanceof Error ? error.message : String(error) });
    } finally {
      releaseConversationTurnLease(lease);
      setImmediate(() => { void recover().catch(error => console.error("Human Loop continuation deferred:", error)); });
    }
  });
}
