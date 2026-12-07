import { pendingConversationApprovals, pendingReconciliationApprovals } from "../conversation-action-presentation.js";
import { listApprovals } from "../approval-store.js";
import { listArtifacts } from "../artifact-store.js";
import { listRunEvents } from "../event-store.js";
import { listHumanInputs } from "../human-input-store.js";
import { listNodeRuns } from "../node-run-store.js";
import { projectTaskActivityEvents, workflowNodeStatus, workflowRunStatus } from "../workflow-run-projection.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { getSession, listSessions } from "../session-store.js";
import { getRun } from "../run-store.js";
import { getRunPlan } from "../run-plan-store.js";
import { listAgentDagEvents } from "../agent-dag-event-store.js";
import { getAgentDag, getAgentDagRetryPlan, getAgentTask, listAgentDagGates, listAgentDags, listAgentTasks } from "../agent-orchestration-store.js";
import type { ApprovalRecord, AgentDagRecord, EventRecord, MobileInboxItem, MobileRunDetail, MobileRunFollowUp, MobileRunSummary, MobileWorkflowDetail, MobileWorkflowTaskItem, MobileWorkflowSummary, MobileWorkflowControlAction, HumanInputRecord, WorkflowRunSummary } from "../types.js";
import { isPlainObject } from "../utils.js";
import { workflowRunListSummaries, workflowRunFacts } from "./workflow-run-projection.js";
import { buildMissionListItem } from "./session-summary.js";
export { buildMaterializedMissionProjection } from "./mission-projection-core.js";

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

export function buildMobileWorkflowSummaries(workspaceId = getActiveWorkspaceId() || "default"): MobileWorkflowSummary[] {
  const workspaceSessionIds = new Set(
    listSessions()
      .filter((session) => (session.workspace_id || "default") === workspaceId)
      .map((session) => session.session_id),
  );
  const allWorkspaceDags = listAgentDags(workspaceId);
  const dagsBySession = new Map<string, AgentDagRecord[]>();
  const roots: AgentDagRecord[] = [];
  for (const dag of allWorkspaceDags) {
    if (!workspaceSessionIds.has(dag.session_id)) continue;
    const list = dagsBySession.get(dag.session_id) || [];
    list.push(dag);
    dagsBySession.set(dag.session_id, list);
    if (!dag.parent_dag_id) roots.push(dag);
  }
  roots.sort((left, right) =>
    right.updated_at.localeCompare(left.updated_at) || right.dag_id.localeCompare(left.dag_id),
  );
  const activeRoots = roots.filter((root) => !["completed", "failed", "cancelled"].includes(root.status));
  const candidateIds = new Set<string>(activeRoots.map((root) => root.dag_id));
  const candidateRoots = [...activeRoots];
  for (const root of roots) {
    if (candidateRoots.length >= 25) break;
    if (candidateIds.has(root.dag_id)) continue;
    candidateIds.add(root.dag_id);
    candidateRoots.push(root);
  }
  const summaries: MobileWorkflowSummary[] = [];
  for (const root of candidateRoots) {
    const sessionDags = dagsBySession.get(root.session_id) || [root];
    const run = workflowRunListSummaries([root], sessionDags)[0];
    if (!run) continue;
    summaries.push(mobileWorkflowSummary(run, root, getAgentDagRetryPlan(root.workspace_id, root.dag_id).retryable));
  }
  return summaries
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || right.workflow_run_id.localeCompare(left.workflow_run_id))
    .slice(0, 20);
}

export function listMobileWorkflowRoots(workspaceId = getActiveWorkspaceId() || "default"): AgentDagRecord[] {
  const workspaceSessionIds = new Set(
    listSessions()
      .filter((session) => (session.workspace_id || "default") === workspaceId)
      .map((session) => session.session_id),
  );
  return listAgentDags(workspaceId)
    .filter((dag) => !dag.parent_dag_id && workspaceSessionIds.has(dag.session_id))
    .sort((left, right) =>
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
  const candidate = getAgentDag(workspaceId, workflowRunId);
  if (!candidate || candidate.parent_dag_id) return null;
  const session = getSession(candidate.session_id);
  if (!session || (session.workspace_id || "default") !== workspaceId) return null;
  const root = candidate;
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
  const pendingGates = listAgentDagGates(workspaceId).filter((gate) => gate.status === "pending");
  if (pendingGates.length > 0) {
    const allWorkspaceDags = listAgentDags(workspaceId);
    const dagById = new Map(allWorkspaceDags.map((dag) => [dag.dag_id, dag]));
    const sessionCache = new Map<string, ReturnType<typeof getSession>>();
    const getCachedSession = (sessionId: string) => {
      if (!sessionCache.has(sessionId)) sessionCache.set(sessionId, getSession(sessionId));
      return sessionCache.get(sessionId) ?? null;
    };
    const rootByGateId = new Map<string, { root: AgentDagRecord; gateDag: AgentDagRecord }>();
    for (const gate of pendingGates) {
      const gateDag = dagById.get(gate.dag_id) || null;
      if (!gateDag) continue;
      let current: AgentDagRecord | null = gateDag;
      const visited = new Set<string>();
      while (current && current.parent_dag_id && !visited.has(current.dag_id)) {
        visited.add(current.dag_id);
        current = dagById.get(current.parent_dag_id) || null;
      }
      if (!current || current.parent_dag_id) continue;
      const session = getCachedSession(current.session_id);
      if (!session || (session.workspace_id || "default") !== workspaceId) continue;
      rootByGateId.set(gate.gate_id, { root: current, gateDag });
    }
    for (const gate of pendingGates) {
      const resolved = rootByGateId.get(gate.gate_id);
      if (!resolved) continue;
      const { root, gateDag } = resolved;
      const node = gateDag.nodes.find((candidate) => candidate.node_id === gate.node_id) || null;
      const agentTask = node ? getAgentTask(workspaceId, node.task_id) : null;
      const nodeStatus = node ? workflowNodeStatus(node.status) : null;
      const task: MobileWorkflowTaskItem | null = node && nodeStatus
        ? {
            workflow_run_id: root.dag_id,
            dag_id: gateDag.dag_id,
            node_id: node.node_id,
            task_id: node.task_id,
            name: node.name || agentTask?.title || node.node_id,
            kind: node.kind,
            status: nodeStatus,
            progress: {
              percent: nodeStatus === "completed" || nodeStatus === "skipped" || nodeStatus === "failed" || nodeStatus === "cancelled"
                ? 100
                : nodeStatus === "running" ? 50 : 0,
              message: gate.prompt || (nodeStatus === "completed" ? "Completed" : nodeStatus.replaceAll("_", " ")),
              updated_at: agentTask?.updated_at || gateDag.updated_at,
            },
            attempt: Math.max(1, Number(node.metadata?.execution_generation || 1)),
            current_blocker: gate.prompt || null,
            agent_name: node.binding_snapshot?.agent_name || "",
            updated_at: agentTask?.updated_at || gateDag.updated_at,
          }
        : null;
      workflowItems.push({
        kind: gate.gate_type === "input" ? "human_input" : "approval",
        request_id: gate.gate_id,
        run_id: null,
        workflow_run_id: root.dag_id,
        gate_id: gate.gate_id,
        // Canonical Workflow gates use logical node IDs, not legacy Run
        // node_run IDs. Keep this compatibility field null to avoid clients
        // constructing a legacy `/runs/:runId` node link from it.
        node_run_id: null,
        run_status: workflowRunStatus(root.status),
        intent: root.objective,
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
