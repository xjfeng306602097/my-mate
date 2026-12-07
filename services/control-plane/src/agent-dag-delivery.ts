import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SESSION_LIFECYCLE, isTerminalStatus } from "@my-mate/shared-types/domain-lifecycle";
import { quorumAbsorbedNodeIds } from "./agent-dag-quorum-policy.js";
import { agentDagDeliveryAssessment } from "./agent-dag-aggregation.js";
import { getConversationAction } from "./conversation-action-store.js";
import { getDagProposal } from "./dag-proposal-store.js";
import { acknowledgeAgentDagCoordination, pendingAgentDagCoordinationEvents } from "./agent-dag-coordination.js";
import { getAgentDag, listAgentDags, listAgentDagGates, listAgentResults } from "./agent-orchestration-store.js";
import { listWorkflowAgentRuns } from "./agent-runtime-store.js";
import { listApprovals } from "./approval-store.js";
import { finalizeConversationCodingTransaction, getConversationCodingTransaction } from "./conversation-coding-workspace.js";
import { listConversationInbox, settleConversationInbox } from "./conversation-inbox-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, isConversationTurnLeaseActive, releaseConversationTurnLease, renewConversationTurnLease, resolveConversationTurnLeaseTtlMs, type ConversationTurnLease } from "./conversation-turn-lease-store.js";
import { findLatestSessionMessage } from "./session-message-store.js";
import { getSession, saveSessionFromAsyncProjection } from "./session-store.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, taskCheckpointContextSummary, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord, SessionMessageRecord, SessionRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { rootSessionFor } from "./web-source-store.js";
import { collectWorkflowDags } from "./workflow-run-projection.js";
import { inspectSandboxWorkspace, listRuntimeWorkspaceChangeSetsForSession } from "./runtime/workspace-change-set.js";
import { auditPersistedWorkflowLifecycle } from "./workflow-lifecycle-audit.js";

export function agentDagCompletionBarrier(
  dag: AgentDagRecord,
  prefetched: {
    dags?: AgentDagRecord[];
    agentRuns?: AgentRunRecord[];
    gates?: AgentDagGateRecord[];
    allChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSetsForSession>;
  } = {},
) {
  if (!["completed", "failed", "cancelled"].includes(dag.status)) return [];
  const ownedDags = prefetched.dags || collectWorkflowDags(dag, listAgentDags(dag.workspace_id));
  const ownedRuns = prefetched.agentRuns || ownedDags.flatMap((candidate) => listWorkflowAgentRuns(dag.workspace_id, candidate.dag_id));
  const audit = auditPersistedWorkflowLifecycle(dag, {
    dags: ownedDags,
    agentRuns: ownedRuns,
    gates: prefetched.gates,
    allChangeSets: prefetched.allChangeSets,
  });
  const terminalNodeIds = new Set(ownedDags
    .flatMap((candidate) => candidate.nodes)
    .filter((node) => ["completed", "failed", "cancelled", "skipped"].includes(node.status))
    .map((node) => node.node_id));
  const stalePausedRuns = new Set(ownedRuns
    .filter((run) => run.status === "waiting_human" && run.error_code === "agent_dag_paused" &&
      !!run.node_run_id && terminalNodeIds.has(run.node_run_id))
    .map((run) => run.agent_run_id));
  const nodeRuns = new Set(ownedRuns
    .filter((run) => run.node_run_id).map((run) => run.agent_run_id));
  return audit.issues.filter((issue) =>
    issue.code === "terminal_active_lease" || issue.code === "terminal_nonterminal_child_dag" ||
    issue.code === "terminal_workspace_apply_in_progress" ||
    issue.code === "terminal_active_attempt" && nodeRuns.has(issue.source_id) && !stalePausedRuns.has(issue.source_id) ||
    issue.code === "terminal_nonterminal_node" && dag.status === "completed");
}

export function isAgentDagDeliveryRun(dag: AgentDagRecord, run: AgentRunRecord): boolean {
  return !run.node_run_id && run.session_id === dag.session_id &&
    run.metadata.agent_dag_id === dag.dag_id && run.metadata.orchestration_phase === "reduce";
}

function deliveryRequestId(dag: AgentDagRecord): string {
  return `dag-delivery:${dag.dag_id}:${dag.state_revision}`;
}

export function agentDagAggregationProjection(
  workspaceId: string,
  dag: AgentDagRecord,
  prefetched: {
    latestSummary?: SessionMessageRecord | null;
    agentRuns?: AgentRunRecord[];
    ownedDags?: AgentDagRecord[];
    ownedAgentRuns?: AgentRunRecord[];
    ownedGates?: AgentDagGateRecord[];
    allChangeSets?: ReturnType<typeof listRuntimeWorkspaceChangeSetsForSession>;
    parentSession?: SessionRecord | null;
    ownedLeaseId?: string;
  } = {},
) {
  const parentSession = prefetched.parentSession === undefined
    ? getSession(dag.session_id)
    : prefetched.parentSession;
  const latestSummary = prefetched.latestSummary === undefined
    ? findLatestSessionMessage(
        dag.session_id,
        (message) =>
          message.content?.orchestration_summary === true &&
          message.content?.agent_dag_id === dag.dag_id
      )
    : prefetched.latestSummary;
  const summaryContract = latestSummary && isPlainObject(latestSummary.content.completion_contract)
    ? latestSummary.content.completion_contract
    : null;
  const summarySkills = latestSummary && Array.isArray(latestSummary.content.active_skills)
    ? latestSummary.content.active_skills
    : [];
  const validStoredSummary = !!latestSummary &&
    summaryContract?.status === "satisfied" &&
    summarySkills.length === 0 &&
    (latestSummary.content.agent_dag_state_revision === dag.state_revision ||
      latestSummary.content.agent_dag_state_revision === undefined &&
      parentSession?.metadata?.latest_agent_dag_aggregation_state_revision === dag.state_revision) &&
    latestSummary.content.agent_dag_status === dag.status;
  const summaryText = latestSummary
    ? String(latestSummary.content?.text || latestSummary.content?.summary || "").trim()
    : "";
  const runs = (prefetched.agentRuns || listWorkflowAgentRuns(workspaceId, dag.dag_id)).filter(run => isAgentDagDeliveryRun(dag, run));
  const latestRun = runs.find(run => (run.metadata.delivery_state_revision === undefined || run.metadata.delivery_state_revision === dag.state_revision) &&
    (run.metadata.delivery_dag_status === undefined || run.metadata.delivery_dag_status === dag.status)) || null;
  const markedCompleted = parentSession?.metadata?.latest_aggregated_agent_dag_id === dag.dag_id &&
    parentSession?.metadata?.latest_agent_dag_aggregation_dag_status === dag.status &&
    parentSession?.metadata?.latest_agent_dag_aggregation_state_revision === dag.state_revision;
  const barrier = agentDagCompletionBarrier(dag, {
    dags: prefetched.ownedDags,
    agentRuns: prefetched.ownedAgentRuns,
    gates: prefetched.ownedGates,
    allChangeSets: prefetched.allChangeSets,
  });
  const completed = validStoredSummary && barrier.length === 0;
  const invalidStoredSummary = markedCompleted && !validStoredSummary;
  const terminal = ["completed", "failed", "cancelled"].includes(dag.status);
  const lease = terminal && !completed ? getConversationTurnLease(workspaceId, dag.session_id) : null;
  const busy = lease && lease.lease_id !== prefetched.ownedLeaseId && isConversationTurnLeaseActive(lease);
  const delivering = busy && lease?.request_id === deliveryRequestId(dag);
  const status = completed
    ? "completed"
    : barrier.length > 0 || busy
      ? "running"
    : latestRun?.status === "failed" || invalidStoredSummary
        ? "failed"
        : "not_started";
  return {
    status,
    completion_barrier: barrier,
    terminal,
    can_retry: terminal && status !== "completed" && status !== "running",
    attempt_count: runs.length,
    latest_run_id: latestRun?.agent_run_id || null,
    error_code: barrier.length ? "agent_dag_completion_pending" : delivering ? "agent_dag_aggregation_running" : busy ? "agent_dag_delivery_waiting_for_turn"
      : latestRun?.error_code || (invalidStoredSummary ? "agent_dag_aggregation_invalid" : null),
    error_message: barrier.length ? barrier.map((issue) => issue.summary).join(" ")
      : delivering ? "The Main Agent final summary is already running."
      : busy ? "Final delivery is waiting for the current conversation turn to finish."
      : latestRun?.error_message || (invalidStoredSummary
      ? "The stored Main Agent summary did not satisfy the aggregation contract and must be regenerated."
      : null),
    completed_at: completed ? latestRun?.finished_at || parentSession?.updated_at || null : null,
    summary: validStoredSummary && summaryText ? summaryText : null,
    summary_message_id: validStoredSummary ? latestSummary?.message_id || null : null,
    delivery: validStoredSummary ? latestSummary?.content?.agent_dag_delivery || null : null,
    coordination: (() => {
      const parentId = parentSession ? rootSessionFor(parentSession) : dag.session_id;
      const entries = listConversationInbox(workspaceId, parentId).filter((entry) =>
        entry.request_id.startsWith("dag-coordination:") && JSON.parse(entry.command.content!).dag_id === dag.dag_id);
      const recovery = entries.find((entry) => entry.status === "recovery_required");
      return { status: recovery ? "recovery_required" : entries.some((entry) => entry.status === "dispatching") ? "running"
        : pendingAgentDagCoordinationEvents(parentId, dag.dag_id).length ? "pending" : "idle",
        reason: recovery?.last_error || null };
    })(),
  };
}

export function agentDagAcceptanceGate(dag: AgentDagRecord): { allowed: boolean; reason: string | null } {
  if (dag.status !== "completed") {
    return { allowed: false, reason: `Agent DAG is ${dag.status}; all required work must succeed before changes can be applied.` };
  }
  const workflowDags = collectWorkflowDags(dag, listAgentDags(dag.workspace_id));
  if (workflowDags.some((candidate) => candidate.status !== "completed" ||
      listAgentDagGates(dag.workspace_id, candidate.dag_id).some((gate) => gate.status === "pending"))) {
    return { allowed: false, reason: "The workflow still has unfinished work or a pending Human Gate." };
  }
  const agentNodeKinds = new Set(["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"]);
  const absorbed = quorumAbsorbedNodeIds(dag);
  const requiredNodes = dag.nodes.filter((node) => node.status !== "skipped" && agentNodeKinds.has(node.kind) && !absorbed.has(node.node_id));
  const incompleteNode = requiredNodes.find((node) => node.status !== "completed");
  if (incompleteNode) {
    return { allowed: false, reason: `Step ${incompleteNode.name} did not succeed (${incompleteNode.status}).` };
  }
  for (const node of requiredNodes) {
    const latestResult = listAgentResults(node.task_id).at(-1) || null;
    if (!latestResult || latestResult.status !== "completed" || latestResult.verification.status !== "verified") {
      return { allowed: false, reason: `Step ${node.name} has not passed acceptance verification.` };
    }
  }
  if (dag.policy.require_reviewer) {
    const reviewerAccepted = requiredNodes.some((node) =>
      node.role === "reviewer" && node.metadata.review_verdict === "accepted"
    );
    if (!reviewerAccepted) return { allowed: false, reason: "The required Reviewer has not accepted the result." };
  }
  return { allowed: true, reason: null };
}

export function agentDagDeliveryPendingDecision(dag: AgentDagRecord, parent: SessionRecord): string | null {
  const dags = collectWorkflowDags(dag, listAgentDags(dag.workspace_id));
  if (dags.some((candidate) => !["completed", "failed", "cancelled"].includes(candidate.status) ||
    listAgentDagGates(dag.workspace_id, candidate.dag_id).some((gate) => gate.status === "pending"))) {
    return "Resolve the pending workflow Gate or unfinished task.";
  }
  if (listRuntimeWorkspaceChangeSetsForSession(parent.session_id).some((change) => change.status === "pending")) {
    return "Review and apply or reject the Workspace Change Set.";
  }
  if (listApprovals().some((approval) => approval.session_id === parent.session_id && approval.status === "pending")) {
    return "Resolve the pending approval.";
  }
  const coding = getConversationCodingTransaction(parent.session_id);
  if (coding && coding.status !== "closed") {
    const preview = coding.status === "active" ? inspectSandboxWorkspace(coding.sandbox_root) : null;
    const baselineExists = getJsonStorageBackend().exists(path.join(path.dirname(coding.sandbox_root), "baseline.json")) && fs.existsSync(coding.sandbox_root);
    if (coding.status !== "active" || !baselineExists || preview?.blocked_reason || preview?.changes.length) return "Review the sandbox changes before publication.";
  }
  return null;
}

export function createAgentDagDelivery(hooks: {
  publishDurableSessionMessage: (message: SessionMessageRecord) => void;
  invalidateSessionWorkspace: (sessionId: string) => void;
  syncSessionWorkingState: (sessionId: string, session: SessionRecord) => void;
  reconcileAgentDagCoordination: (workspaceId: string, dagId: string) => Promise<void>;
  publishAgentDagOutcome: (workspaceId: string, dagId: string, lease: ConversationTurnLease, signal: AbortSignal) => Promise<SessionMessageRecord | null>;
}) {
  const deliveries = new Map<string, Promise<SessionMessageRecord | null>>();
  function synthesizeAgentDagOutcome(workspaceId: string, dagId: string): Promise<SessionMessageRecord | null> {
    const key = `${workspaceId}:${dagId}`;
    const existing = deliveries.get(key);
    if (existing) return existing;
    // Include reconciliation in the shared attempt: a supervisor and a caller
    // arriving together must observe the same failure, not silently retry it.
    const delivery = Promise.resolve().then(() => deliverAgentDagOutcome(workspaceId, dagId))
      .finally(() => { if (deliveries.get(key) === delivery) deliveries.delete(key); });
    deliveries.set(key, delivery);
    return delivery;
  }
  async function deliverAgentDagOutcome(workspaceId: string, dagId: string): Promise<SessionMessageRecord | null> {
    const current = getAgentDag(workspaceId, dagId);
    if (!current || agentDagCompletionBarrier(current).length) return null;
    await hooks.reconcileAgentDagCoordination(workspaceId, dagId);
    finalizeAgentDagChanges(workspaceId, dagId);
    const dag = getAgentDag(workspaceId, dagId);
    if (!dag || !["completed", "failed", "cancelled"].includes(dag.status)) return null;
    const lease = acquireConversationTurnLease({ workspaceId, sessionId: dag.session_id,
      ownerId: `agent-dag-delivery:${process.pid}:${randomUUID()}`, requestId: deliveryRequestId(dag) });
    if (!lease) return null;
    const controller = new AbortController();
    const ttlMs = resolveConversationTurnLeaseTtlMs();
    let activeLease = lease;
    const heartbeat = setInterval(() => {
      const renewed = renewConversationTurnLease(activeLease, ttlMs);
      if (!renewed || renewed.cancel_requested_at) controller.abort(new Error("DAG delivery lease was interrupted."));
      if (renewed) activeLease = renewed;
    }, Math.max(1_000, Math.floor(ttlMs / 3)));
    heartbeat.unref?.();
    const cancellation = setInterval(() => {
      const currentLease = getConversationTurnLease(workspaceId, dag.session_id);
      if (!isConversationTurnLeaseActive(currentLease) || currentLease?.lease_id !== lease.lease_id || currentLease?.cancel_requested_at) {
        controller.abort(new Error("DAG delivery lease was interrupted."));
      }
    }, 500);
    cancellation.unref?.();
    try { return await hooks.publishAgentDagOutcome(workspaceId, dagId, lease, controller.signal); }
    finally { clearInterval(heartbeat); clearInterval(cancellation); releaseConversationTurnLease(lease); }
  }

  function projectAgentDagDelivery(dag: AgentDagRecord, message: SessionMessageRecord, deliveryLeaseId: string): void {
    if (agentDagCompletionBarrier(dag).length) return;
    const projected = runJsonStorageTransaction(() => {
    const parent = getSession(dag.session_id);
    if (!parent || parent.metadata?.latest_agent_dag_id !== dag.dag_id) return false;
    const latestCheckpoint = getLatestTaskCheckpoint(parent.session_id, parent.workspace_id);
    const sourceMessageId = dag.source_message_id || findLatestSessionMessage(parent.session_id,
      (candidate) => candidate.role === "user" && candidate.created_at <= dag.created_at)?.message_id;
    if (latestCheckpoint && latestCheckpoint.source_user_message_id !== sourceMessageId && latestCheckpoint.status !== "completed") {
      // A manual planning continuation retains its original user-message id.
      // Its successful proposal receipt proves ownership without allowing an
      // unrelated newer turn to be completed by this asynchronous delivery.
      const proposal = parent.confirmed_proposal_id ? getDagProposal(parent.session_id, parent.confirmed_proposal_id) : null;
      const ownsApproval = latestCheckpoint.status === "waiting_human" && latestCheckpoint.reason === "waiting_approval" &&
        proposal?.status === "confirmed" && proposal.compiled_agent_dag_id === dag.dag_id &&
        latestCheckpoint.provider_state?.action_ids.some(actionId => {
          const action = getConversationAction(parent.session_id, actionId);
          return action?.workspace_id === dag.workspace_id && action.status === "succeeded" && action.tool_name === "dag_propose" &&
            isPlainObject(action.result?.proposal) && action.result.proposal.proposal_id === proposal.proposal_id;
        });
      if (!ownsApproval) return false;
    }
    const results = new Map(dag.nodes.flatMap((node) => {
      const result = listAgentResults(node.task_id).at(-1);
      return result ? [[node.task_id, result] as const] : [];
    }));
    const delivery = agentDagDeliveryAssessment(dag, results);
    const acceptance = agentDagAcceptanceGate(dag);
    const pendingDecision = agentDagDeliveryPendingDecision(dag, parent);
    const lease = getConversationTurnLease(dag.workspace_id, parent.session_id);
    const activeOtherTurn = isConversationTurnLeaseActive(lease) && lease?.lease_id !== deliveryLeaseId;
    const delivered = delivery.status === "full" || delivery.status === "partial";
    if (!activeOtherTurn && !isTerminalStatus(SESSION_LIFECYCLE, parent.status)) {
      parent.status = dag.status === "completed"
        ? delivered && !pendingDecision ? "completed" : "waiting_human"
        : dag.status === "cancelled" ? "cancelled" : "failed";
    }
    parent.current_plan_summary = String(message.content.text || "").slice(0, 2_000);
    parent.metadata = { ...(parent.metadata || {}), latest_aggregated_agent_dag_id: dag.dag_id,
      latest_agent_dag_aggregation_dag_status: dag.status, latest_agent_dag_aggregation_state_revision: dag.state_revision,
      latest_agent_dag_aggregation_status: "completed", latest_agent_dag_aggregation_error: null,
      agent_dag_delivery: { ...delivery, dag_id: dag.dag_id, state_revision: dag.state_revision, message_id: message.message_id },
      latest_agent_dag_acceptance_status: delivery.status === "partial" ? "partial" : acceptance.allowed ? "succeeded" : "blocked",
      latest_agent_dag_acceptance_reason: acceptance.reason,
      pending_decision: activeOtherTurn ? parent.metadata?.pending_decision || null
        : pendingDecision || (delivered ? null : acceptance.reason),
      latest_orchestrator_intent: "agent_dag_aggregated" };
    const recovery = parent.metadata.agent_dag_coordination_recovery;
    if (delivered && isPlainObject(recovery) && recovery.dag_id === dag.dag_id) delete parent.metadata.agent_dag_coordination_recovery;
    parent.updated_at = nowIso();
    if (!activeOtherTurn) hooks.syncSessionWorkingState(parent.session_id, parent);
    saveSessionFromAsyncProjection(parent, "agent_dag_delivery_projected");
    if (parent.status === "completed" && !activeOtherTurn) {
      const latest = latestCheckpoint;
      if (latest && latest.status !== "completed") {
        const checkpoint = beginTaskCheckpoint({ session: parent, sourceUserMessageId: latest.source_user_message_id });
        const completionContract = { status: "satisfied" as const, reason: "The accepted DAG delivery was published.",
          successful_action_ids: [], failed_action_ids: [], auto_resume_eligible: false };
        checkpoint.provider_state = checkpoint.provider_state || {
          finish_reason: null, continuation_rounds: 0, continuation_limit_reached: false,
          context_compacted: false, compaction_count: 0, in_loop_compaction_count: 0, context_snapshot_id: null,
          context_pressure_peak_tokens: 0, active_context_tokens: null, pruned_tool_result_count: 0,
          repeated_tool_call_limit_reached: false, tool_rounds: 0, tool_round_limit_reached: false,
          action_ids: [], completion_contract: completionContract,
        };
        transitionTaskCheckpoint(checkpoint, { status: "completed", reason: "turn_completed", nextAction: null,
          detail: delivery.status === "partial" ? "The explicitly accepted partial result was delivered; full verification and Apply remain unavailable."
            : "The verified Agent DAG result was delivered.", sourceAssistantMessageId: message.message_id,
          progressSummary: parent.current_plan_summary, contextSummary: taskCheckpointContextSummary(parent),
          completionContract });
      }
    }
    acknowledgeAgentDagCoordination(pendingAgentDagCoordinationEvents(parent.session_id, dag.dag_id), dag.workspace_id, message.message_id);
    for (const entry of listConversationInbox(dag.workspace_id, parent.session_id).filter((item) => item.request_id.startsWith("dag-coordination:"))) {
      const payload = JSON.parse(entry.command.content!) as { dag_id: string };
      if (payload.dag_id === dag.dag_id) settleConversationInbox(entry, "completed");
    }
    return true;
    });
    if (!projected) return;
    hooks.publishDurableSessionMessage(message);
    hooks.invalidateSessionWorkspace(dag.session_id);
  }

  function finalizeAgentDagChanges(workspaceId: string, dagId: string): void {
      const finishedDag = getAgentDag(workspaceId, dagId);
      if (!finishedDag || finishedDag.status !== "completed") return;
      const event = { workspaceId, dagId, sessionId: finishedDag.session_id, status: finishedDag.status };
      const parentSession = getSession(event.sessionId);
      if (typeof parentSession?.metadata.latest_agent_dag_id === "string" &&
          parentSession.metadata.latest_agent_dag_id !== dagId) return;
      if (!parentSession) return;      if (event.status !== "completed") return;
      const acceptance = finishedDag ? agentDagAcceptanceGate(finishedDag) : { allowed: false, reason: "Agent DAG result is unavailable." };
      if (!acceptance.allowed) {
        if (!isTerminalStatus(SESSION_LIFECYCLE, parentSession.status) &&
            !isConversationTurnLeaseActive(getConversationTurnLease(workspaceId, parentSession.session_id))) parentSession.status = "waiting_human";
        parentSession.metadata = {
          ...(parentSession.metadata || {}),
          pending_decision: acceptance.reason,
          latest_orchestrator_intent: "agent_dag_acceptance_blocked",
          latest_agent_dag_acceptance_status: "blocked",
          latest_agent_dag_acceptance_reason: acceptance.reason,
        };
        parentSession.updated_at = nowIso();
        saveSessionFromAsyncProjection(parentSession, "agent_dag_acceptance_blocked");
        return;
      }
      const codingChangeSet = finalizeConversationCodingTransaction(parentSession);
      if (!codingChangeSet) return;
      parentSession.metadata = {
        ...(parentSession.metadata || {}),
        latest_workspace_change_set_id: codingChangeSet.change_set_id,
        latest_coding_transaction_id: codingChangeSet.node_run_id,
        workspace_change_set_source: "agent_dag",
        workspace_change_set_agent_dag_id: event.dagId,
        latest_agent_dag_acceptance_status: "succeeded",
      };
      parentSession.updated_at = nowIso();
      saveSessionFromAsyncProjection(parentSession, "agent_dag_changeset_finalized");
  }

  return { synthesizeAgentDagOutcome, projectAgentDagDelivery, finalizeAgentDagChanges };
}
