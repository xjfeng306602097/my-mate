

import { pendingConversationApprovals, pendingReconciliationApprovals } from "../conversation-action-presentation.js";

import { listApprovals } from "../approval-store.js";

import { listArtifacts } from "../artifact-store.js";

import { listRunEvents } from "../event-store.js";

import { listHumanInputs } from "../human-input-store.js";

import { listNodeRuns } from "../node-run-store.js";

import { projectTaskActivityEvents } from "../workflow-run-projection.js";

import { getActiveWorkspaceId } from "../request-security.js";

import { getSession, listSessions } from "../session-store.js";
import { getRun } from "../run-store.js";

import { getRunPlan } from "../run-plan-store.js";

import { listAgentDagEvents } from "../agent-dag-event-store.js";

import { getAgentDagRetryPlan, listAgentDags, listAgentTasks } from "../agent-orchestration-store.js";

import type { ApprovalRecord, AgentDagRecord, EventRecord, MobileInboxItem, MobileRunDetail, MobileRunFollowUp, MobileRunSummary, MobileWorkflowDetail, MobileWorkflowTaskItem, MobileWorkflowSummary, MobileWorkflowControlAction, HumanInputRecord, WorkflowRunSummary } from "../types.js";
import { isPlainObject } from "../utils.js";
import { type MissionWorkspaceProjection } from "../mission-workspace.js";

import { synchronizeAndMaterializeMission, type MissionMaterializerSource } from "../mission-materializer.js";

import { workflowRunListSummaries, workflowRunFacts } from "./workflow-run-projection.js";
import { buildMissionListItem } from "./session-summary.js";

export function buildMaterializedMissionProjection(
  input: MissionMaterializerSource,
): MissionWorkspaceProjection {
  return synchronizeAndMaterializeMission(input).projection;
}

export function eventSummary(event: EventRecord): string | null {
  const message = event.payload.message;
  if (typeof message === "string" && message.trim()) {
    return message;
  }
  const error = event.payload.error;
  if (isPlainObject(error) && typeof error.message === "string" && error.message.trim()) {
    return error.message;
  }
  const currentSummary = event.payload.current_summary;
  if (typeof currentSummary === "string" && currentSummary.trim()) {
    return currentSummary;
  }
  return null;
}

export function resolveMobileNextActions(input: MobileRunDetail): string[] {
  const actions = new Set<string>();
  if (input.pending_approvals.length > 0) {
    actions.add("approve");
    actions.add("reject");
  }
  if (input.pending_human_inputs.length > 0) {
    actions.add("submit_human_input");
  }
  if (input.run.status === "running") {
    actions.add("pause");
    actions.add("cancel");
  }
  if (input.run.status === "paused") {
    actions.add("resume");
    actions.add("cancel");
  }
  if (input.run.status === "failed") {
    actions.add("retry_failed_node");
  }
  return [...actions];
}

export function getActiveMobileTask(detail: MobileRunDetail): MobileRunSummary["active_task"] {
  return (
    detail.tasks.find((task) => ["ready", "running", "waiting_human"].includes(task.status)) ||
    null
  );
}

export function buildMobileRunSummary(
  runId: string,
  pendingApprovalsByRun = new Map<string, ApprovalRecord[]>(),
  pendingHumanInputsByRun = new Map<string, HumanInputRecord[]>(),
): MobileRunSummary | null {
  const run = getRun(runId);
  const plan = getRunPlan(runId);
  if (!run || !plan) return null;
  const nodeRuns = listNodeRuns(runId);
  const nodeRunById = new Map(nodeRuns.map((nodeRun) => [nodeRun.node_run_id, nodeRun]));
  const activeNode = plan.compiled_nodes.find((node) => {
    const status = nodeRunById.get(node.node_run_id)?.status || node.status;
    return ["ready", "running", "waiting_human"].includes(status);
  });
  const pendingApprovals = pendingApprovalsByRun.get(runId) || [];
  const pendingHumanInputs = pendingHumanInputsByRun.get(runId) || [];
  const nextActions = new Set<string>();
  if (pendingApprovals.length) { nextActions.add("approve"); nextActions.add("reject"); }
  if (pendingHumanInputs.length) nextActions.add("submit_human_input");
  if (run.status === "running") { nextActions.add("pause"); nextActions.add("cancel"); }
  if (run.status === "paused") { nextActions.add("resume"); nextActions.add("cancel"); }
  if (run.status === "failed") nextActions.add("retry_failed_node");
  return {
    run_id: run.run_id,
    template_id: run.template_id,
    template_version: run.template_version,
    proposal_id: run.proposal_id,
    status: run.status,
    intent: run.intent,
    current_summary: run.current_summary,
    updated_at: run.updated_at,
    active_task: activeNode ? {
      node_run_id: activeNode.node_run_id,
      node_id: activeNode.node_id,
      name: activeNode.name,
      type: activeNode.type,
      status: nodeRunById.get(activeNode.node_run_id)?.status || activeNode.status,
      progress: nodeRunById.get(activeNode.node_run_id)?.progress || { percent: 0, message: "Node state unavailable", updated_at: run.updated_at },
      attempt: nodeRunById.get(activeNode.node_run_id)?.attempt ?? activeNode.retry_policy.attempt,
      started_at: nodeRunById.get(activeNode.node_run_id)?.started_at ?? null,
      finished_at: nodeRunById.get(activeNode.node_run_id)?.finished_at ?? null,
      agent_id: activeNode.agent_id ?? activeNode.agent_binding_snapshot?.agent_id ?? null,
      runtime_agent_ref: activeNode.runtime_agent_ref ?? null,
      execution_ref: activeNode.execution_ref,
    } : null,
    pending_approval_count: pendingApprovals.length,
    pending_human_input_count: pendingHumanInputs.length,
    artifact_count: listArtifacts(runId).length,
    next_actions: [...nextActions],
  };
}

export function buildMobileWorkflowSummaries(): MobileWorkflowSummary[] {
  const summaries: MobileWorkflowSummary[] = [];
  for (const root of listMobileWorkflowRoots()) {
    const sessionDags = listAgentDags(root.workspace_id, root.session_id);
    const run = workflowRunListSummaries([root], sessionDags)[0];
    if (!run) continue;
    summaries.push(mobileWorkflowSummary(run, root, getAgentDagRetryPlan(root.workspace_id, root.dag_id).retryable));
  }
  return summaries
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || right.workflow_run_id.localeCompare(left.workflow_run_id))
    .slice(0, 20);
}

export function listMobileWorkflowRoots(workspaceId = getActiveWorkspaceId() || "default"): AgentDagRecord[] {
  const roots: AgentDagRecord[] = [];
  for (const session of listSessions()) {
    const sessionWorkspaceId = session.workspace_id || "default";
    if (sessionWorkspaceId !== workspaceId) continue;
    roots.push(...listAgentDags(sessionWorkspaceId, session.session_id).filter((dag) => !dag.parent_dag_id));
  }
  return roots.sort((left, right) =>
    right.updated_at.localeCompare(left.updated_at) || right.dag_id.localeCompare(left.dag_id),
  );
}

export function mobileWorkflowControlActions(
  run: WorkflowRunSummary,
  rootDag: AgentDagRecord,
  retryable: boolean,
): MobileWorkflowControlAction[] {
  if (run.status === "completed" || run.status === "cancelled") return [];
  if (rootDag.status === "paused") return ["resume", "cancel"];
  if (rootDag.status === "running") return ["pause", "cancel"];
  if (run.status === "failed") return retryable ? ["retry"] : [];
  if (run.status === "waiting_human") return retryable ? ["retry", "cancel"] : ["cancel"];
  return ["run", "cancel"];
}

export function mobileWorkflowSummary(
  run: WorkflowRunSummary,
  rootDag: AgentDagRecord,
  retryable = false,
): MobileWorkflowSummary {
  return {
    workflow_run_id: run.workflow_run_id,
    session_id: run.session_id,
    title: run.title,
    objective: run.objective,
    status: run.status,
    active: run.active,
    updated_at: run.updated_at,
    progress: run.progress,
    next_action: run.next_action,
    current_blocker: run.current_blocker,
    wait_state: run.wait_state,
    artifact_count: run.output_summary.artifact_count,
    available_actions: mobileWorkflowControlActions(run, rootDag, retryable),
  };
}

export function buildMobileWorkflowDetail(
  workflowRunId: string,
  workspaceId = getActiveWorkspaceId() || "default",
): MobileWorkflowDetail | null {
  const root = listMobileWorkflowRoots(workspaceId).find((dag) => dag.dag_id === workflowRunId);
  if (!root) return null;
  const sessionDags = listAgentDags(root.workspace_id, root.session_id);
  const facts = workflowRunFacts(root, sessionDags);
  const taskById = new Map(facts.dags.flatMap((dag) => listAgentTasks(root.workspace_id, dag.dag_id)).map((task) => [task.task_id, task]));
  const tasks: MobileWorkflowTaskItem[] = facts.summary.node_summaries.map((node) => {
    const task = taskById.get(node.task_id);
    const percent = node.status === "completed" || node.status === "skipped" || node.status === "failed" || node.status === "cancelled"
      ? 100
      : node.status === "running" ? 50 : 0;
    return {
      workflow_run_id: node.workflow_run_id,
      dag_id: node.dag_id,
      node_id: node.logical_node_id,
      task_id: node.task_id,
      name: node.name || task?.title || node.logical_node_id,
      kind: node.kind,
      status: node.status,
      progress: {
        percent,
        message: node.current_blocker || (node.status === "completed" ? "Completed" : node.status.replaceAll("_", " ")),
        updated_at: node.updated_at,
      },
      attempt: Math.max(1, node.attempt_count),
      current_blocker: node.current_blocker,
      agent_name: node.agent_name,
      updated_at: node.updated_at,
    };
  });
  const dagEvents = facts.dags.flatMap((dag) => listAgentDagEvents({
    workspaceId: root.workspace_id,
    dagId: dag.dag_id,
    limit: 500,
  }));
  const timeline = projectTaskActivityEvents({
    rootDag: root,
    dags: facts.dags,
    dagEvents,
    agentRuns: facts.agentRuns,
    gates: facts.gates,
    changeSets: facts.changeSets,
  });
  const artifacts = [...new Map(
    facts.results.flatMap((result) => result.artifact_refs).map((artifact) => [artifact.artifact_id, artifact]),
  ).values()];
  const nextActions = new Set<string>();
  if (facts.summary.wait_state?.actionable && facts.summary.wait_state.next_action) {
    nextActions.add(facts.summary.wait_state.next_action);
  }
  if (facts.summary.next_action) nextActions.add(facts.summary.next_action);
  return {
    workflow: {
      ...mobileWorkflowSummary(facts.summary, root, facts.retryPlan.retryable),
    },
    tasks,
    gates: facts.gates,
    timeline,
    artifacts,
    next_actions: [...nextActions],
    wait_state: facts.summary.wait_state,
  };
}

export function buildMobileInboxItems(workspaceId = getActiveWorkspaceId() || "default"): MobileInboxItem[] {
  const workflowItems: MobileInboxItem[] = [];
  for (const root of listMobileWorkflowRoots(workspaceId)) {
    const detail = buildMobileWorkflowDetail(root.dag_id, workspaceId);
    if (!detail) continue;
    for (const gate of detail.gates.filter((item) => item.status === "pending")) {
      const task = detail.tasks.find((item) => item.node_id === gate.node_id) || null;
      workflowItems.push({
        kind: gate.gate_type === "input" ? "human_input" : "approval",
        request_id: gate.gate_id,
        run_id: null,
        workflow_run_id: detail.workflow.workflow_run_id,
        gate_id: gate.gate_id,
        // Canonical Workflow gates use logical node IDs, not legacy Run
        // node_run IDs. Keep this compatibility field null to avoid clients
        // constructing a legacy `/runs/:runId` node link from it.
        node_run_id: null,
        run_status: detail.workflow.status,
        intent: detail.workflow.objective,
        summary: gate.prompt,
        requested_at: gate.created_at,
        task,
        input_schema: gate.gate_type === "input" ? gate.input_schema : null,
        next_actions: gate.gate_type === "input" ? ["submit_human_input"] : ["approve", "reject"],
        category: gate.category || null,
        source: "workflow_gate",
        session_id: root.session_id,
        action_id: null,
        desktop_required: false,
        actionable: true,
        blocked_reason: null,
      });
    }
  }
  const canonicalGateIds = new Set(workflowItems.map((item) => item.gate_id).filter((gateId): gateId is string => !!gateId));
  const approvalItems: MobileInboxItem[] = listApprovals("pending").flatMap((approval) => {
    if (approval.gate_id && canonicalGateIds.has(approval.gate_id)) return [];
    const detail = buildMobileRunDetail(approval.run_id);
    if (!detail) {
      return [];
    }
    if (detail.run.workspace_id !== workspaceId) return [];

    return [
      {
        kind: "approval",
        request_id: approval.approval_id,
        run_id: approval.run_id,
        workflow_run_id: null,
        gate_id: approval.gate_id || null,
        node_run_id: approval.node_run_id,
        run_status: detail.run.status,
        intent: detail.run.intent,
        summary: approval.summary,
        requested_at: approval.requested_at,
        task:
          detail.tasks.find((task) => task.node_run_id === approval.node_run_id) ||
          getActiveMobileTask(detail),
        input_schema: null,
        next_actions: ["approve", "reject"],
        source: "legacy_run",
        session_id: null,
        action_id: null,
        desktop_required: false,
        actionable: true,
        blocked_reason: null,
      },
    ];
  });

  const humanInputItems: MobileInboxItem[] = listHumanInputs("pending").flatMap((input) => {
    if (input.gate_id && canonicalGateIds.has(input.gate_id)) return [];
    const detail = buildMobileRunDetail(input.run_id);
    if (!detail) {
      return [];
    }
    if (detail.run.workspace_id !== workspaceId) return [];

    return [
      {
        kind: "human_input",
        request_id: input.input_request_id,
        run_id: input.run_id,
        workflow_run_id: null,
        gate_id: input.gate_id || null,
        node_run_id: input.node_run_id,
        run_status: detail.run.status,
        intent: detail.run.intent,
        summary: input.summary,
        requested_at: input.requested_at,
        task:
          detail.tasks.find((task) => task.node_run_id === input.node_run_id) ||
          getActiveMobileTask(detail),
        input_schema: input.input_schema,
        next_actions: ["submit_human_input"],
        source: "legacy_run",
        session_id: null,
        action_id: null,
        desktop_required: false,
        actionable: true,
        blocked_reason: null,
      },
    ];
  });

  const conversationApprovalItems: MobileInboxItem[] = pendingConversationApprovals(undefined, workspaceId).map((approval) => {
    const session = approval.session_id ? getSession(approval.session_id) : null;
    const intent = session?.current_goal || session?.title || "Conversation capability request";
    return {
      kind: "approval",
      request_id: approval.approval_id,
      run_id: null,
      workflow_run_id: null,
      gate_id: null,
      node_run_id: null,
      run_status: "waiting_human",
      intent,
      summary: approval.summary,
      requested_at: approval.requested_at,
      task: null,
      input_schema: null,
      next_actions: ["open_desktop"],
      source: "conversation_action",
      session_id: approval.session_id || null,
      action_id: approval.action_id || null,
      desktop_required: true,
      actionable: false,
      blocked_reason: "Approve or reject this capability from My Mate Desktop.",
    };
  });
  const reconciliationItems: MobileInboxItem[] = pendingReconciliationApprovals(workspaceId).map((approval) => {
    const session = approval.session_id ? getSession(approval.session_id) : null;
    return {
      kind: "approval",
      request_id: approval.approval_id,
      run_id: null,
      workflow_run_id: null,
      gate_id: null,
      node_run_id: null,
      run_status: "waiting_human",
      intent: session?.current_goal || session?.title || "Reconcile unknown side effect",
      summary: approval.summary,
      requested_at: approval.requested_at,
      task: null,
      input_schema: { type: "object", properties: { outcome: { type: "string", enum: ["succeeded", "failed", "retry"] }, response: { type: "object" } }, required: ["outcome"] },
      next_actions: ["reconcile"],
      source: "conversation_action",
      session_id: approval.session_id || null,
      action_id: approval.action_id || null,
      desktop_required: false,
      actionable: true,
      blocked_reason: "Confirm whether the external operation succeeded, failed, or should be retried.",
    };
  });

  return [...workflowItems, ...approvalItems, ...humanInputItems, ...conversationApprovalItems, ...reconciliationItems].sort((a, b) =>
    b.requested_at.localeCompare(a.requested_at),
  );
}

export function buildMobileRunFollowUp(runId: string): MobileRunFollowUp | null {
  const detail = buildMobileRunDetail(runId);
  if (!detail) {
    return null;
  }
  const linkedSession =
    listSessions().find(
      (session) =>
        session.latest_run_id === runId ||
        session.active_run_ids.includes(runId),
    ) || null;
  const linkedMission = linkedSession ? buildMissionListItem(linkedSession.session_id) : null;
  const operatorTimeline = detail.timeline.filter(
    (event) =>
      !event.type.startsWith("job.") &&
      !event.type.startsWith("worker.") &&
      !event.type.startsWith("lease.") &&
      event.type !== "evidence.recorded" &&
      event.type !== "runtime.quiescent",
  );

  return {
    run: detail.run,
    session_id: linkedSession?.session_id || null,
    mission: linkedMission,
    blocker:
      detail.run.waiting_reason ||
      detail.run.blocked_reason ||
      detail.pending_approvals[0]?.summary ||
      detail.pending_human_inputs[0]?.summary ||
      null,
    active_task: getActiveMobileTask(detail),
    pending_approvals: detail.pending_approvals,
    pending_human_inputs: detail.pending_human_inputs,
    latest_timeline: (operatorTimeline.length > 0 ? operatorTimeline : detail.timeline)
      .slice(-10)
      .reverse(),
    artifacts: detail.artifacts,
    artifact_count: detail.artifacts.length,
    next_actions: detail.next_actions,
  };
}

export function buildMobileRunDetail(runId: string): MobileRunDetail | null {
  const run = getRun(runId);
  const plan = getRunPlan(runId);
  if (!run || !plan) {
    return null;
  }

  const nodeRuns = listNodeRuns(runId);
  const nodeRunById = new Map(nodeRuns.map((nodeRun) => [nodeRun.node_run_id, nodeRun]));
  const tasks = plan.compiled_nodes.map((node) => {
    const nodeRun = nodeRunById.get(node.node_run_id);
    return {
      node_run_id: node.node_run_id,
      node_id: node.node_id,
      name: node.name,
      type: node.type,
      status: nodeRun?.status || node.status,
      progress:
        nodeRun?.progress || {
          percent: 0,
          message: "Node state unavailable",
          updated_at: run.updated_at,
        },
      attempt: nodeRun?.attempt ?? node.retry_policy.attempt,
      started_at: nodeRun?.started_at ?? null,
      finished_at: nodeRun?.finished_at ?? null,
      agent_id: node.agent_id ?? node.agent_binding_snapshot?.agent_id ?? null,
      runtime_agent_ref: node.runtime_agent_ref ?? null,
      execution_ref: node.execution_ref,
    };
  });

  const detail: MobileRunDetail = {
    run,
    tasks,
    pending_approvals: listApprovals("pending").filter((item) => item.run_id === runId),
    pending_human_inputs: listHumanInputs("pending").filter((item) => item.run_id === runId),
    artifacts: listArtifacts(runId),
    timeline: listRunEvents(runId).map((event) => ({
      event_id: event.event_id,
      node_run_id: event.node_run_id,
      type: event.type,
      actor_type: event.actor_type,
      actor_id: event.actor_id,
      summary: eventSummary(event),
      payload: event.payload,
      created_at: event.created_at,
    })),
    next_actions: [],
  };
  detail.next_actions = resolveMobileNextActions(detail);
  return detail;
}
