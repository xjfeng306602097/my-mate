import { getAgentDagLease, type AgentDagExecutionLease } from "./agent-dag-lease-store.js";
import { listAgentDagGates, listAgentDags, listAllAgentDags } from "./agent-orchestration-store.js";
import { listWorkflowAgentRuns } from "./agent-runtime-store.js";
import { listRuntimeWorkspaceChangeSets, listRuntimeWorkspaceChangeSetsForSession, type RuntimeWorkspaceChangeSet } from "./runtime/workspace-change-set.js";
import { listTaskCheckpoints } from "./task-checkpoint-store.js";
import type { AgentDagGateRecord, AgentDagRecord, AgentRunRecord, TaskCheckpointRecord } from "./types.js";
import { collectWorkflowDags } from "./workflow-run-projection.js";
import {
  AGENT_DAG_LIFECYCLE,
  AGENT_RUN_LIFECYCLE,
  AGENT_TASK_LIFECYCLE,
  isTerminalStatus,
} from "@my-mate/shared-types/domain-lifecycle";

export type WorkflowLifecycleInvariantCode =
  | "terminal_active_lease"
  | "terminal_nonterminal_child_dag"
  | "terminal_nonterminal_node"
  | "terminal_active_attempt"
  | "terminal_pending_gate"
  | "terminal_workspace_apply_in_progress"
  | "terminal_checkpoint_in_progress"
  | "terminal_auto_resume_checkpoint"
  | "terminal_attempt_missing_finished_at"
  | "active_attempt_has_finished_at"
  | "waiting_human_without_blocker";

export interface WorkflowLifecycleInvariantIssue {
  code: WorkflowLifecycleInvariantCode;
  severity: "error" | "warning";
  source_id: string;
  summary: string;
  auto_recoverable: boolean;
}

export interface WorkflowLifecycleAuditReport {
  schema_version: 1;
  workflow_run_id: string;
  session_id: string;
  status: AgentDagRecord["status"];
  checked_at: string;
  valid: boolean;
  terminal: boolean;
  issues: WorkflowLifecycleInvariantIssue[];
  observed: {
    dag_count: number;
    node_count: number;
    attempt_count: number;
    active_attempt_count: number;
    pending_gate_count: number;
    active_lease_count: number;
    in_progress_workspace_apply_count: number;
    in_progress_checkpoint_count: number;
    auto_resume_checkpoint_count: number;
  };
}

export interface AuditWorkflowLifecycleInput {
  rootDag: AgentDagRecord;
  dags?: AgentDagRecord[];
  agentRuns?: AgentRunRecord[];
  gates?: AgentDagGateRecord[];
  leases?: Array<AgentDagExecutionLease | null>;
  changeSets?: RuntimeWorkspaceChangeSet[];
  checkpoints?: TaskCheckpointRecord[];
  now?: string;
}

const isTerminalDagStatus = (status: AgentDagRecord["status"]): boolean =>
  isTerminalStatus(AGENT_DAG_LIFECYCLE, status);
const isTerminalNodeStatus = (status: AgentDagRecord["nodes"][number]["status"]): boolean =>
  isTerminalStatus(AGENT_TASK_LIFECYCLE, status);
const isTerminalAttemptStatus = (status: AgentRunRecord["status"]): boolean =>
  isTerminalStatus(AGENT_RUN_LIFECYCLE, status);

export function auditWorkflowLifecycle(input: AuditWorkflowLifecycleInput): WorkflowLifecycleAuditReport {
  const now = input.now || new Date().toISOString();
  const nowMs = Date.parse(now);
  const rootDag = input.rootDag;
  const dags = input.dags?.length ? collectWorkflowDags(rootDag, input.dags) : [rootDag];
  const dagIds = new Set(dags.map((dag) => dag.dag_id));
  const runs = (input.agentRuns || []).filter((run) => !!run.workflow_run_id && dagIds.has(run.workflow_run_id));
  const gates = (input.gates || []).filter((gate) => dagIds.has(gate.dag_id));
  const activeLeases = (input.leases || []).filter((lease): lease is AgentDagExecutionLease =>
    !!lease && lease.status === "active" && Date.parse(lease.expires_at) > nowMs && dagIds.has(lease.dag_id)
  );
  const changeSets = input.changeSets || [];
  const checkpoints = input.checkpoints || [];
  const terminal = isTerminalDagStatus(rootDag.status);
  // A waiting_human AgentRun can be either a suspended attempt (no boundary
  // yet) or an immutable, finished attempt that escalated control to a Gate.
  // The latter must remain in history without being treated as active work.
  const activeRuns = runs.filter((run) =>
    !isTerminalAttemptStatus(run.status) && !run.finished_at
  );
  const pendingGates = gates.filter((gate) => gate.status === "pending");
  const inProgressApplies = changeSets.filter((changeSet) => changeSet.apply_idempotency?.status === "in_progress");
  const inProgressCheckpoints = checkpoints.filter((checkpoint) => checkpoint.status === "in_progress");
  const autoResumeCheckpoints = checkpoints.filter((checkpoint) =>
    checkpoint.status === "resumable" && checkpoint.auto_resume_eligible && checkpoint.resume_attempts < checkpoint.max_resume_attempts
  );
  const issues: WorkflowLifecycleInvariantIssue[] = [];
  const add = (issue: WorkflowLifecycleInvariantIssue) => issues.push(issue);

  if (terminal) {
    for (const lease of activeLeases) add({
      code: "terminal_active_lease", severity: "error", source_id: lease.lease_id,
      summary: `Terminal Workflow still owns active execution lease ${lease.lease_id}.`, auto_recoverable: false,
    });
    for (const dag of dags.filter((candidate) => candidate.dag_id !== rootDag.dag_id && !isTerminalDagStatus(candidate.status))) add({
      code: "terminal_nonterminal_child_dag", severity: "error", source_id: dag.dag_id,
      summary: `Terminal root contains child DAG ${dag.dag_id} in ${dag.status}.`, auto_recoverable: false,
    });
    for (const dag of dags) for (const node of dag.nodes.filter((candidate) => !isTerminalNodeStatus(candidate.status))) add({
      code: "terminal_nonterminal_node", severity: "error", source_id: `${dag.dag_id}:${node.node_id}`,
      summary: `Terminal Workflow contains logical node ${node.name} in ${node.status}.`, auto_recoverable: false,
    });
    for (const run of activeRuns) add({
      code: "terminal_active_attempt", severity: "error", source_id: run.agent_run_id,
      summary: `Terminal Workflow contains Agent attempt ${run.agent_run_id} in ${run.status}.`, auto_recoverable: false,
    });
    for (const gate of pendingGates) add({
      code: "terminal_pending_gate", severity: "error", source_id: gate.gate_id,
      summary: `Terminal Workflow still has pending Gate ${gate.gate_id}.`, auto_recoverable: false,
    });
    for (const changeSet of inProgressApplies) add({
      code: "terminal_workspace_apply_in_progress", severity: "error", source_id: changeSet.change_set_id,
      summary: `Terminal Workflow still has in-progress Workspace apply ${changeSet.change_set_id}.`, auto_recoverable: false,
    });
    for (const checkpoint of inProgressCheckpoints) add({
      code: "terminal_checkpoint_in_progress", severity: "error", source_id: checkpoint.checkpoint_id,
      summary: `Terminal Workflow still has in-progress checkpoint ${checkpoint.checkpoint_id}.`, auto_recoverable: false,
    });
    for (const checkpoint of autoResumeCheckpoints) add({
      code: "terminal_auto_resume_checkpoint", severity: "error", source_id: checkpoint.checkpoint_id,
      summary: `Terminal Workflow still has auto-resumable checkpoint ${checkpoint.checkpoint_id}.`, auto_recoverable: false,
    });
  }

  for (const run of runs) {
    if (isTerminalAttemptStatus(run.status) && !run.finished_at) add({
      code: "terminal_attempt_missing_finished_at", severity: "error", source_id: run.agent_run_id,
      summary: `Terminal Agent attempt ${run.agent_run_id} has no finished_at boundary.`, auto_recoverable: false,
    });
    if (!isTerminalAttemptStatus(run.status) && run.status !== "waiting_human" && run.finished_at) add({
      code: "active_attempt_has_finished_at", severity: "error", source_id: run.agent_run_id,
      summary: `Active Agent attempt ${run.agent_run_id} already has a finished_at boundary.`, auto_recoverable: false,
    });
  }

  if (rootDag.status === "waiting_human") {
    const explained = pendingGates.length > 0 ||
      changeSets.some((changeSet) => changeSet.status === "pending" || changeSet.status === "blocked") ||
      activeRuns.some((run) => run.status === "waiting_human" || !!run.error_message) ||
      dags.some((dag) => dag.nodes.some((node) => node.status === "blocked" && (
        typeof node.metadata.blocked_reason === "string" || typeof node.metadata.gate_id === "string"
      )));
    if (!explained) add({
      code: "waiting_human_without_blocker", severity: "error", source_id: rootDag.dag_id,
      summary: "Workflow is waiting for a human but no Gate, Workspace review, waiting attempt, or explicit blocker explains it.",
      auto_recoverable: false,
    });
  }

  return {
    schema_version: 1,
    workflow_run_id: rootDag.dag_id,
    session_id: rootDag.session_id,
    status: rootDag.status,
    checked_at: now,
    valid: issues.every((issue) => issue.severity !== "error"),
    terminal,
    issues,
    observed: {
      dag_count: dags.length,
      node_count: dags.reduce((count, dag) => count + dag.nodes.length, 0),
      attempt_count: runs.length,
      active_attempt_count: activeRuns.length,
      pending_gate_count: pendingGates.length,
      active_lease_count: activeLeases.length,
      in_progress_workspace_apply_count: inProgressApplies.length,
      in_progress_checkpoint_count: inProgressCheckpoints.length,
      auto_resume_checkpoint_count: autoResumeCheckpoints.length,
    },
  };
}

export function auditPersistedWorkflowLifecycle(
  rootDag: AgentDagRecord,
  options: {
    sessionDags?: AgentDagRecord[];
    dags?: AgentDagRecord[];
    agentRuns?: AgentRunRecord[];
    gates?: AgentDagGateRecord[];
    allChangeSets?: RuntimeWorkspaceChangeSet[];
    now?: string;
  } = {},
): WorkflowLifecycleAuditReport {
  const dags = options.dags || collectWorkflowDags(rootDag, options.sessionDags || listAgentDags(rootDag.workspace_id));
  const runs = options.agentRuns || dags.flatMap((dag) => listWorkflowAgentRuns(rootDag.workspace_id, dag.dag_id));
  const runIds = new Set(runs.map((run) => run.agent_run_id));
  const nodeIds = new Set(dags.flatMap((dag) => dag.nodes.map((node) => node.node_id)));
  const sessionIds = new Set([...dags.map((dag) => dag.session_id), ...runs.flatMap((run) => run.session_id ? [run.session_id] : [])]);
  const allChangeSets = options.allChangeSets || [...sessionIds].flatMap((sessionId) => listRuntimeWorkspaceChangeSetsForSession(sessionId));
  const changeSets = allChangeSets.filter((changeSet) =>
    !!changeSet.session_id && sessionIds.has(changeSet.session_id) && (runIds.has(changeSet.run_id) || nodeIds.has(changeSet.node_run_id))
  );
  const checkpoints = rootDag.source_message_id
    ? listTaskCheckpoints(rootDag.session_id).filter((checkpoint) => checkpoint.source_user_message_id === rootDag.source_message_id)
    : [];
  return auditWorkflowLifecycle({
    rootDag,
    dags,
    agentRuns: runs,
    gates: options.gates || dags.flatMap((dag) => listAgentDagGates(rootDag.workspace_id, dag.dag_id)),
    leases: dags.map((dag) => getAgentDagLease(rootDag.workspace_id, dag.dag_id)),
    changeSets,
    checkpoints,
    now: options.now,
  });
}

export function auditAllPersistedWorkflowLifecycles(): WorkflowLifecycleAuditReport[] {
  const allChangeSets = listRuntimeWorkspaceChangeSets();
  const allDags = listAllAgentDags();
  const dagsByWorkspace = new Map<string, AgentDagRecord[]>();
  for (const dag of allDags) {
    const list = dagsByWorkspace.get(dag.workspace_id) || [];
    list.push(dag);
    dagsByWorkspace.set(dag.workspace_id, list);
  }
  return allDags
    .filter((dag) => !dag.parent_dag_id)
    .map((rootDag) => auditPersistedWorkflowLifecycle(rootDag, {
      sessionDags: dagsByWorkspace.get(rootDag.workspace_id) || [rootDag],
      allChangeSets,
    }));
}

export function auditAllPersistedWorkflowLifecyclesChunked(
  onComplete: (reports: WorkflowLifecycleAuditReport[]) => void,
  onError?: (error: unknown) => void,
  chunkSize = 5,
): void {
  try {
    const allChangeSets = listRuntimeWorkspaceChangeSets();
    const allDags = listAllAgentDags();
    const dagsByWorkspace = new Map<string, AgentDagRecord[]>();
    for (const dag of allDags) {
      const list = dagsByWorkspace.get(dag.workspace_id) || [];
      list.push(dag);
      dagsByWorkspace.set(dag.workspace_id, list);
    }
    const roots = allDags.filter((dag) => !dag.parent_dag_id);
    const reports: WorkflowLifecycleAuditReport[] = [];
    let index = 0;
    const step = () => {
      try {
        const end = Math.min(roots.length, index + Math.max(1, chunkSize));
        while (index < end) {
          const rootDag = roots[index++]!;
          reports.push(auditPersistedWorkflowLifecycle(rootDag, {
            sessionDags: dagsByWorkspace.get(rootDag.workspace_id) || [rootDag],
            allChangeSets,
          }));
        }
        if (index < roots.length) {
          const next = setTimeout(step, 25);
          next.unref?.();
          return;
        }
        onComplete(reports);
      } catch (error) {
        onError?.(error);
      }
    };
    step();
  } catch (error) {
    onError?.(error);
  }
}
