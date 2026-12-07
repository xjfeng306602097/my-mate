import type {
  AgentDagEventRecord,
  AgentDagGateRecord,
  AgentDagRecord,
  AgentResultRecord,
  AgentRunRecord,
  TaskActivityEvent,
  TaskCheckpointRecord,
  TaskCheckpointContinuation,
  WorkflowNodeStatus,
  WorkflowNodeSummary,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from "./types.js";
import {
  AGENT_RUN_LIFECYCLE,
  WORKFLOW_RUN_LIFECYCLE,
  isTerminalStatus,
} from "@my-mate/shared-types/domain-lifecycle";
import { artifactWorkerErrorCodeForDag, projectTaskAttention } from "./task-attention-projection.js";

export interface WorkflowProjectionAggregation {
  status?: string;
  summary?: string | null;
  completed_at?: string | null;
  error_message?: string | null;
}

export interface WorkflowProjectionChangeSet {
  change_set_id: string;
  status: string;
  run_id?: string;
  node_run_id?: string;
  blocked_reason?: string | null;
  changes?: Array<{ relative_path?: string }>;
  created_at: string;
  resolved_at?: string | null;
  apply_idempotency?: { status?: string } | null;
}

export interface ProjectWorkflowRunInput {
  rootDag: AgentDagRecord;
  dags?: AgentDagRecord[];
  proposalId?: string | null;
  agentRuns?: AgentRunRecord[];
  gates?: AgentDagGateRecord[];
  results?: AgentResultRecord[];
  changeSets?: WorkflowProjectionChangeSet[];
  aggregation?: WorkflowProjectionAggregation | null;
  retryable?: boolean;
  nodeLimit?: number;
}

export interface ProjectTaskActivityInput {
  rootDag: AgentDagRecord;
  dags?: AgentDagRecord[];
  dagEvents?: AgentDagEventRecord[];
  agentRuns?: AgentRunRecord[];
  gates?: AgentDagGateRecord[];
  checkpoints?: TaskCheckpointRecord[];
  changeSets?: WorkflowProjectionChangeSet[];
}

/** Derived from the shared lifecycle instead of a second hand-written list. */
export const TERMINAL_WORKFLOW_RUN_STATUSES = new Set<WorkflowRunStatus>(WORKFLOW_RUN_LIFECYCLE.terminal);
const TERMINAL_ATTEMPT_STATUSES = new Set(AGENT_RUN_LIFECYCLE.terminal);

export function workflowRunStatus(status: AgentDagRecord["status"]): WorkflowRunStatus {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "cancelled") return status;
  if (status === "waiting_human" || status === "paused") return "waiting_human";
  if (status === "running") return "running";
  return "queued";
}

export function workflowNodeStatus(status: AgentDagRecord["nodes"][number]["status"]): WorkflowNodeStatus {
  if (status === "completed") return "completed";
  if (status === "skipped" || status === "failed" || status === "cancelled") return status;
  if (status === "blocked") return "waiting_human";
  if (status === "running" || status === "accepted") return "running";
  return "queued";
}

export function collectWorkflowDags(rootDag: AgentDagRecord, sessionDags: AgentDagRecord[]): AgentDagRecord[] {
  return collectWorkflowDagsByRoot([rootDag], sessionDags).get(rootDag.dag_id) || [rootDag];
}

/**
 * Builds the parent lookup once when a Session projects more than one root.
 * Root DAGs form disjoint trees, so each returned list remains identical to
 * collecting that root independently.
 */
export function collectWorkflowDagsByRoot(
  rootDags: AgentDagRecord[],
  sessionDags: AgentDagRecord[],
): Map<string, AgentDagRecord[]> {
  const byParent = new Map<string, AgentDagRecord[]>();
  for (const dag of sessionDags) {
    if (!dag.parent_dag_id) continue;
    const siblings = byParent.get(dag.parent_dag_id) || [];
    siblings.push(dag);
    byParent.set(dag.parent_dag_id, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((left, right) => left.created_at.localeCompare(right.created_at) || left.dag_id.localeCompare(right.dag_id));
  }
  const collectedByRoot = new Map<string, AgentDagRecord[]>();
  for (const rootDag of rootDags) {
    const collected: AgentDagRecord[] = [];
    const pending = [rootDag];
    const seen = new Set<string>();
    while (pending.length) {
      const dag = pending.shift()!;
      if (seen.has(dag.dag_id)) continue;
      seen.add(dag.dag_id);
      collected.push(dag);
      pending.push(...(byParent.get(dag.dag_id) || []));
    }
    collectedByRoot.set(rootDag.dag_id, collected);
  }
  return collectedByRoot;
}

export function sortWorkflowRunRoots(dags: AgentDagRecord[]): AgentDagRecord[] {
  return [...dags].sort((left, right) => {
    const leftRank = isTerminalStatus(WORKFLOW_RUN_LIFECYCLE, workflowRunStatus(left.status)) ? 1 : 0;
    const rightRank = isTerminalStatus(WORKFLOW_RUN_LIFECYCLE, workflowRunStatus(right.status)) ? 1 : 0;
    return leftRank - rightRank ||
      right.updated_at.localeCompare(left.updated_at) ||
      right.dag_id.localeCompare(left.dag_id);
  });
}

function reviewerVerdict(value: unknown): WorkflowNodeSummary["reviewer_verdict"] {
  if (value === "accepted" || value === "rejected" || value === "rework") return value;
  if (value && typeof value === "object" && "verdict" in value) {
    const verdict = (value as { verdict?: unknown }).verdict;
    if (verdict === "accepted" || verdict === "rejected") return verdict;
  }
  return null;
}

function lastByTime<T>(items: T[], time: (item: T) => string): T | null {
  return [...items].sort((left, right) => time(right).localeCompare(time(left)))[0] || null;
}

function firstNonEmpty(values: Array<string | null | undefined>): string | null {
  return values.find((value) => typeof value === "string" && value.trim())?.trim() || null;
}

function boundedText(value: string | null, limit = 1_000): string | null {
  if (!value) return null;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

export function projectWorkflowRunSummary(input: ProjectWorkflowRunInput): WorkflowRunSummary {
  const rootDag = input.rootDag;
  const dags = input.dags?.length ? collectWorkflowDags(rootDag, input.dags) : [rootDag];
  const dagIds = new Set(dags.map((dag) => dag.dag_id));
  const runs = (input.agentRuns || []).filter((run) => !!run.workflow_run_id && dagIds.has(run.workflow_run_id));
  const gates = (input.gates || []).filter((gate) => dagIds.has(gate.dag_id));
  const results = input.results || [];
  const changeSets = input.changeSets || [];
  const pendingGate = lastByTime(gates.filter((gate) => gate.status === "pending"), (gate) => gate.created_at);
  const pendingChangeSet = lastByTime(
    changeSets.filter((changeSet) => changeSet.status === "pending" || changeSet.apply_idempotency?.status === "in_progress"),
    (changeSet) => changeSet.created_at,
  );
  const latestFailedRun = lastByTime(runs.filter((run) => run.status === "failed"), (run) => run.finished_at || run.created_at);
  const status = workflowRunStatus(rootDag.status);
  const currentBlocker = firstNonEmpty([
    pendingGate?.prompt,
    pendingChangeSet?.blocked_reason,
    latestFailedRun?.error_message,
    input.aggregation?.error_message,
    ...dags.flatMap((dag) => dag.nodes
      .filter((node) => node.status === "blocked")
      .map((node) => typeof node.metadata.blocked_reason === "string" ? node.metadata.blocked_reason : `${node.name} is blocked.`)),
  ]);

  const nodeSummaries = dags.flatMap((dag) => dag.nodes.map((node): WorkflowNodeSummary => {
    const attempts = runs.filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id);
    const latestAttempt = lastByTime(attempts, (run) => run.started_at || run.created_at);
    const gate = lastByTime(gates.filter((candidate) => candidate.dag_id === dag.dag_id && candidate.node_id === node.node_id && candidate.status === "pending"), (candidate) => candidate.created_at);
    return {
      workflow_run_id: rootDag.dag_id,
      dag_id: dag.dag_id,
      logical_node_id: node.node_id,
      task_id: node.task_id,
      name: node.name,
      kind: node.kind,
      status: workflowNodeStatus(node.status),
      agent_id: node.binding_snapshot.agent_id,
      agent_name: node.binding_snapshot.agent_name,
      attempt_count: attempts.length,
      latest_attempt_id: latestAttempt?.agent_run_id || null,
      latest_attempt_status: latestAttempt?.status || null,
      reviewer_verdict: reviewerVerdict(node.metadata.review_verdict ?? node.metadata.review),
      current_blocker: firstNonEmpty([
        gate?.prompt,
        latestAttempt?.error_message,
        typeof node.metadata.blocked_reason === "string" ? node.metadata.blocked_reason : null,
      ]),
      updated_at: latestAttempt?.finished_at || latestAttempt?.started_at || dag.updated_at,
    };
  }));
  const queued = nodeSummaries.filter((node) => node.status === "queued").length;
  const running = nodeSummaries.filter((node) => node.status === "running").length;
  const waiting = nodeSummaries.filter((node) => node.status === "waiting_human").length;
  const completed = nodeSummaries.filter((node) => node.status === "completed").length;
  const skipped = nodeSummaries.filter((node) => node.status === "skipped").length;
  const failed = nodeSummaries.filter((node) => node.status === "failed").length;
  const cancelled = nodeSummaries.filter((node) => node.status === "cancelled").length;
  const artifacts = new Set(results.flatMap((result) => result.artifact_refs.map((artifact) => artifact.artifact_id)));
  const changedFiles = new Set(changeSets.flatMap((changeSet) =>
    (changeSet.changes || []).map((change) => change.relative_path || "").filter(Boolean)
  ));
  const earliestRun = [...runs]
    .filter((run) => !!run.started_at)
    .sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)))[0] || null;
  const latestFinishedRun = lastByTime(
    runs.filter((run) => TERMINAL_ATTEMPT_STATUSES.has(run.status) && !!run.finished_at),
    (run) => run.finished_at || run.created_at,
  );
  const terminal = isTerminalStatus(WORKFLOW_RUN_LIFECYCLE, status);
  const resultSummary = boundedText(input.aggregation?.summary ||
    lastByTime(results.filter((result) => !!result.summary), (result) => result.created_at)?.summary || null);
  const nextAction = pendingGate
    ? pendingGate.gate_type === "input" ? "Provide the requested input." : "Review and resolve the pending approval."
    : pendingChangeSet
      ? "Review the pending workspace changes."
      : status === "failed" && input.retryable
        ? "Retry the failed workflow."
        : rootDag.status === "paused"
          ? "Resume the paused workflow."
          : status === "queued"
            ? "Start the workflow."
            : status === "waiting_human"
              ? "Resolve the workflow blocker."
              : null;
  const nodeLimit = Math.max(1, Math.min(200, input.nodeLimit || 50));
  const endpointBase = `/api/sessions/${encodeURIComponent(rootDag.session_id)}/workflow-runs/${encodeURIComponent(rootDag.dag_id)}`;

  return {
    workflow_run_id: rootDag.dag_id,
    session_id: rootDag.session_id,
    proposal_id: input.proposalId || null,
    title: rootDag.title,
    objective: rootDag.objective,
    status,
    active: !terminal,
    created_at: rootDag.created_at,
    started_at: earliestRun?.started_at || (status === "queued" ? null : rootDag.created_at),
    finished_at: terminal ? input.aggregation?.completed_at || latestFinishedRun?.finished_at || rootDag.updated_at : null,
    updated_at: rootDag.updated_at,
    progress: { queued, running, waiting, completed, failed, cancelled, skipped, total: nodeSummaries.length },
    result_summary: resultSummary,
    next_action: nextAction,
    current_blocker: status === "waiting_human" || status === "failed" ? currentBlocker : null,
    wait_state: projectTaskAttention({
      dagStatus: status,
      dagBlockingReason: rootDag.blocking_reason,
      artifactWorkerErrorCode: artifactWorkerErrorCodeForDag(rootDag),
      gates,
      pendingWorkspaceChange: pendingChangeSet,
      fallbackNextAction: nextAction,
    }),
    output_summary: {
      result_count: results.length,
      artifact_count: artifacts.size,
      change_set_count: changeSets.length,
      changed_file_count: changedFiles.size,
      available: results.length > 0 || artifacts.size > 0 || changeSets.length > 0 || !!resultSummary,
    },
    node_summaries: nodeSummaries.slice(0, nodeLimit),
    node_summaries_truncated: nodeSummaries.length > nodeLimit,
    child_dag_count: Math.max(0, dags.length - 1),
    attempt_count: runs.filter((run) => !!run.node_run_id).length,
    detail_available: true,
    endpoints: {
      detail: endpointBase,
      events: `${endpointBase}/events`,
      attempts: `${endpointBase}/attempts`,
      outputs: `${endpointBase}/outputs`,
    },
  };
}

type PendingActivityEvent = Omit<TaskActivityEvent, "sequence">;

function eventPhase(status: string): TaskActivityEvent["lifecycle_phase"] {
  if (["completed", "succeeded", "approved", "submitted", "applied", "skipped"].includes(status)) return "completed";
  if (["failed", "rejected", "apply_failed"].includes(status)) return "failed";
  if (status === "cancelled") return "cancelled";
  if (["waiting_human", "paused", "pending", "blocked", "resumable"].includes(status)) return "waiting";
  if (["running", "accepted", "in_progress"].includes(status)) return "started";
  if (["retry", "retrying", "revision", "replay"].includes(status)) return "retrying";
  if (["queued", "ready", "draft"].includes(status)) return "queued";
  return "updated";
}

function titleStatus(value: string): string {
  return value.replaceAll("_", " ").replace(/^./u, (letter) => letter.toUpperCase());
}

function pushEvent(target: PendingActivityEvent[], event: PendingActivityEvent): void {
  if (!event.occurred_at) return;
  target.push(event);
}

export function projectTaskActivityEvents(input: ProjectTaskActivityInput): TaskActivityEvent[] {
  const rootDag = input.rootDag;
  const dags = input.dags?.length ? collectWorkflowDags(rootDag, input.dags) : [rootDag];
  const dagIds = new Set(dags.map((dag) => dag.dag_id));
  const events: PendingActivityEvent[] = [];
  const endpointBase = `/api/sessions/${encodeURIComponent(rootDag.session_id)}/workflow-runs/${encodeURIComponent(rootDag.dag_id)}`;
  const runStatus = workflowRunStatus(rootDag.status);
  pushEvent(events, {
    event_id: `workflow:${rootDag.dag_id}:created`, lifecycle_key: `workflow:${rootDag.dag_id}`,
    session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: null, attempt_id: null,
    event_type: "workflow.created", lifecycle_phase: "queued", terminal: false, occurred_at: rootDag.created_at,
    source_kind: "workflow", source_id: rootDag.dag_id, summary: "Workflow was created from the confirmed proposal.", detail_available: true,
  });
  pushEvent(events, {
    event_id: `workflow:${rootDag.dag_id}:status:${runStatus}`, lifecycle_key: `workflow:${rootDag.dag_id}`,
    session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: null, attempt_id: null,
    event_type: `workflow.${runStatus}`, lifecycle_phase: eventPhase(runStatus), terminal: isTerminalStatus(WORKFLOW_RUN_LIFECYCLE, runStatus), occurred_at: rootDag.updated_at,
    source_kind: "workflow", source_id: rootDag.dag_id, summary: `Workflow is ${titleStatus(runStatus).toLowerCase()}.`, detail_available: true,
  });

  for (const event of (input.dagEvents || []).filter((candidate) => dagIds.has(candidate.dag_id))) {
    const status = event.type.split(".").at(-1) || "updated";
    const logicalNodeId = event.node_id && event.node_id !== event.dag_id ? event.node_id : null;
    pushEvent(events, {
      event_id: `dag_event:${event.event_id}`, lifecycle_key: logicalNodeId ? `node:${event.dag_id}:${logicalNodeId}` : `workflow:${rootDag.dag_id}`,
      session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: logicalNodeId, attempt_id: null,
      event_type: event.type, lifecycle_phase: event.type.includes("retry_scheduled") ? "retrying" : eventPhase(status),
      terminal: event.type === "node.completed" || event.type === "node.failed" || event.type === "node.skipped" || event.type.startsWith("run."),
      occurred_at: event.created_at, source_kind: "dag_event", source_id: event.event_id,
      summary: logicalNodeId ? `${logicalNodeId}: ${titleStatus(event.type)}` : titleStatus(event.type), detail_available: true,
    });
  }

  for (const run of (input.agentRuns || []).filter((candidate) => !!candidate.workflow_run_id && dagIds.has(candidate.workflow_run_id))) {
    const nodeId = run.node_run_id || null;
    pushEvent(events, {
      event_id: `agent_run:${run.agent_run_id}:started`, lifecycle_key: nodeId ? `node:${run.workflow_run_id}:${nodeId}` : `attempt:${run.agent_run_id}`,
      session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: nodeId, attempt_id: run.agent_run_id,
      event_type: run.attempt > 1 || run.execution_origin !== "initial" ? "attempt.retried" : "attempt.started",
      lifecycle_phase: run.attempt > 1 || run.execution_origin !== "initial" ? "retrying" : "started", terminal: false,
      occurred_at: run.started_at || run.created_at, source_kind: "agent_run", source_id: run.agent_run_id,
      summary: `${run.binding_snapshot.agent_name} started attempt ${run.attempt}.`, detail_available: true,
    });
    if (TERMINAL_ATTEMPT_STATUSES.has(run.status) && run.finished_at) {
      pushEvent(events, {
        event_id: `agent_run:${run.agent_run_id}:finished:${run.status}`, lifecycle_key: nodeId ? `node:${run.workflow_run_id}:${nodeId}` : `attempt:${run.agent_run_id}`,
        session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: nodeId, attempt_id: run.agent_run_id,
        event_type: `attempt.${run.status === "completed" ? "succeeded" : run.status}`,
        lifecycle_phase: eventPhase(run.status), terminal: true, occurred_at: run.finished_at,
        source_kind: "agent_run", source_id: run.agent_run_id,
        summary: run.error_message || `${run.binding_snapshot.agent_name} ${run.status} attempt ${run.attempt}.`, detail_available: true,
      });
    }
  }

  for (const gate of (input.gates || []).filter((candidate) => dagIds.has(candidate.dag_id))) {
    pushEvent(events, {
      event_id: `gate:${gate.gate_id}:requested`, lifecycle_key: `gate:${gate.gate_id}`,
      session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: gate.node_id, attempt_id: null,
      event_type: "gate.requested", lifecycle_phase: "waiting", terminal: false, occurred_at: gate.created_at,
      source_kind: "gate", source_id: gate.gate_id, summary: gate.prompt, detail_available: true,
    });
    if (gate.resolved_at) {
      pushEvent(events, {
        event_id: `gate:${gate.gate_id}:resolved:${gate.status}`, lifecycle_key: `gate:${gate.gate_id}`,
        session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: gate.node_id, attempt_id: null,
        event_type: `gate.${gate.status}`, lifecycle_phase: eventPhase(gate.status), terminal: true, occurred_at: gate.resolved_at,
        source_kind: "gate", source_id: gate.gate_id, summary: `Gate was ${titleStatus(gate.status).toLowerCase()}.`, detail_available: true,
      });
    }
  }

  for (const dag of dags) {
    for (const node of dag.nodes) {
      const verdict = reviewerVerdict(node.metadata.review_verdict ?? node.metadata.review);
      if (!verdict) continue;
      pushEvent(events, {
        event_id: `reviewer:${dag.dag_id}:${node.node_id}:${verdict}`, lifecycle_key: `node:${dag.dag_id}:${node.node_id}`,
        session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: node.node_id, attempt_id: null,
        event_type: `reviewer.${verdict}`, lifecycle_phase: verdict === "accepted" ? "completed" : "retrying",
        terminal: verdict === "accepted", occurred_at: dag.updated_at, source_kind: "reviewer", source_id: `${dag.dag_id}:${node.node_id}`,
        summary: `${node.name} reviewer verdict: ${verdict}.`, detail_available: true,
      });
    }
  }

  for (const checkpoint of input.checkpoints || []) {
    const continuation: TaskCheckpointContinuation = {
      continuation_mode: checkpoint.continuation_mode,
      reused_action_ids: [...(checkpoint.reused_action_ids || [])],
      source_checkpoint_id: checkpoint.continuation_source_checkpoint_id || checkpoint.resume_from_checkpoint_id || null,
      provider_message_format_version: checkpoint.provider_message_format_version ?? null,
    };
    const replaySummary = continuation.continuation_mode === "synthetic_replay"
      ? ` Synthetic replay reused ${continuation.reused_action_ids.length} completed action${continuation.reused_action_ids.length === 1 ? "" : "s"}.`
      : " Native provider continuation.";
    pushEvent(events, {
      event_id: `checkpoint:${checkpoint.checkpoint_id}:${checkpoint.version}:${checkpoint.status}`, lifecycle_key: `checkpoint:${checkpoint.checkpoint_id}`,
      session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: null, attempt_id: null,
      event_type: `checkpoint.${checkpoint.status}`, lifecycle_phase: eventPhase(checkpoint.status),
      terminal: ["completed", "failed", "cancelled", "superseded"].includes(checkpoint.status), occurred_at: checkpoint.updated_at,
      source_kind: "checkpoint", source_id: checkpoint.checkpoint_id,
      summary: `${checkpoint.progress_summary || checkpoint.last_error_message || `Checkpoint is ${titleStatus(checkpoint.status).toLowerCase()}.`}${replaySummary}`,
      detail_available: true,
      checkpoint_continuation: continuation,
    });
  }

  for (const changeSet of input.changeSets || []) {
    pushEvent(events, {
      event_id: `workspace_change_set:${changeSet.change_set_id}:created`, lifecycle_key: `workspace_change_set:${changeSet.change_set_id}`,
      session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: changeSet.node_run_id || null, attempt_id: changeSet.run_id || null,
      event_type: "workspace_change_set.created", lifecycle_phase: "waiting", terminal: false, occurred_at: changeSet.created_at,
      source_kind: "workspace_change_set", source_id: changeSet.change_set_id,
      summary: `${changeSet.changes?.length || 0} workspace changes are ready for review.`, detail_available: true,
    });
    if (changeSet.resolved_at) {
      pushEvent(events, {
        event_id: `workspace_change_set:${changeSet.change_set_id}:resolved:${changeSet.status}`, lifecycle_key: `workspace_change_set:${changeSet.change_set_id}`,
        session_id: rootDag.session_id, workflow_run_id: rootDag.dag_id, logical_node_id: changeSet.node_run_id || null, attempt_id: changeSet.run_id || null,
        event_type: `workspace_change_set.${changeSet.status}`, lifecycle_phase: eventPhase(changeSet.status), terminal: true,
        occurred_at: changeSet.resolved_at, source_kind: "workspace_change_set", source_id: changeSet.change_set_id,
        summary: changeSet.blocked_reason || `Workspace changes were ${titleStatus(changeSet.status).toLowerCase()}.`, detail_available: true,
      });
    }
  }

  const sourceRank = new Map(["workflow", "dag_event", "agent_run", "gate", "reviewer", "checkpoint", "workspace_change_set"].map((value, index) => [value, index]));
  const deduplicated = [...new Map(events.map((event) => [event.event_id, event])).values()]
    .sort((left, right) => left.occurred_at.localeCompare(right.occurred_at) ||
      (sourceRank.get(left.source_kind) || 0) - (sourceRank.get(right.source_kind) || 0) ||
      left.event_id.localeCompare(right.event_id));
  return deduplicated.map((event, index) => ({ ...event, sequence: index + 1 }));
}

interface WorkflowRunCursor {
  rank: number;
  updated_at: string;
  workflow_run_id: string;
}

function cursorForDag(dag: AgentDagRecord): WorkflowRunCursor {
  return {
    rank: isTerminalStatus(WORKFLOW_RUN_LIFECYCLE, workflowRunStatus(dag.status)) ? 1 : 0,
    updated_at: dag.updated_at,
    workflow_run_id: dag.dag_id,
  };
}

export function encodeWorkflowRunCursor(dag: AgentDagRecord): string {
  return Buffer.from(JSON.stringify(cursorForDag(dag)), "utf8").toString("base64url");
}

export function decodeWorkflowRunCursor(value: string): WorkflowRunCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<WorkflowRunCursor>;
    if ((parsed.rank !== 0 && parsed.rank !== 1) || typeof parsed.updated_at !== "string" || typeof parsed.workflow_run_id !== "string") throw new Error();
    return parsed as WorkflowRunCursor;
  } catch {
    throw Object.assign(new Error("Workflow Run cursor is invalid."), { code: "workflow_run_cursor_invalid" });
  }
}

export function paginateWorkflowRunRoots(input: { roots: AgentDagRecord[]; limit?: number; before?: string }): {
  items: AgentDagRecord[];
  has_more: boolean;
  next_before: string | null;
} {
  const sorted = sortWorkflowRunRoots(input.roots);
  const cursor = input.before ? decodeWorkflowRunCursor(input.before) : null;
  const filtered = cursor ? sorted.filter((dag) => {
    const candidate = cursorForDag(dag);
    return candidate.rank > cursor.rank ||
      (candidate.rank === cursor.rank && candidate.updated_at < cursor.updated_at) ||
      (candidate.rank === cursor.rank && candidate.updated_at === cursor.updated_at && candidate.workflow_run_id < cursor.workflow_run_id);
  }) : sorted;
  const limit = Math.max(1, Math.min(100, input.limit || 20));
  const items = filtered.slice(0, limit);
  return {
    items,
    has_more: filtered.length > limit,
    next_before: filtered.length > limit && items.length ? encodeWorkflowRunCursor(items.at(-1)!) : null,
  };
}
