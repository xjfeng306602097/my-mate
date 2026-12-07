// Shared DAG runtime constants, lease fences and abort helpers.
import { isWebSearchLandingPage, unavailableWebPage } from "./web-page-status.js";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import { getAgentDag, listAgentDags, listAgentResults, saveAgentDag } from "./agent-orchestration-store.js";
import { listWorkflowAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { getSession, saveSessionFromAsyncProjection } from "./session-store.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import type { AgentDagRecord, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { nowIso } from "./utils.js";
import { acquireAgentDagLease, assertAgentDagLeaseFence, releaseAgentDagLease, type AgentDagExecutionLease } from "./agent-dag-lease-store.js";
import { assertWorkflowAuthorityClaimFence, type WorkflowAuthorityClaim } from "./workflow-authority-store.js";

export type TurnHandler = (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;

export const ALWAYS_BLOCKED_CHILD_TOOLS = new Set([
  "schedule_create", "schedule_update", "schedule_delete",
  "memory_remember", "memory_forget", "memory_update", "memory_restore", "memory_cleanup", "memory_consolidate",
  "desktop_application_open",
]);
export const DELEGATION_TOOLS = new Set(["dag_create", "dag_add_task", "dag_propose", "dag_run", "dag_cancel", "delegate_task", "delegate_batch", "agent_provision"]);
export const WRITE_TOOLS = new Set(["workspace_apply_operations", "workspace_run_command"]);
export const WORKSPACE_AUTHORIZATION_GATE_CATEGORY = "workspace_authorization";
export const ARTIFACT_AUTHORIZATION_GATE_CATEGORY = "artifact_authorization";
export const WORKSPACE_RUNTIME_GATE_CATEGORY = "workspace_runtime";
export const PROVIDER_CONFIGURATION_GATE_CATEGORY = "provider_configuration";
export const RUNTIME_BUDGET_GATE_CATEGORY = "runtime_budget";
export const RUNTIME_BUDGET_ABORT_CODE = "agent_task_runtime_budget";
export const DISPATCH_RECEIPT_GATE_CATEGORY = "dispatch_receipt";
export const COMPLETION_CONTRACT_GATE_CATEGORY = "completion_contract";
export const LOOP_LIMIT_GATE_CATEGORY = "loop_limit";
export const REVIEW_REJECTION_GATE_CATEGORY = "review_rejection";
// A model-service interruption with no completed work is retried on its own,
// with a growing wait, before anyone is asked (docs/146 U-05). These retries do
// not spend the step's completion-attempt budget, which measures real progress.
export const TRANSPORT_RETRY_BACKOFF_SECONDS = [2, 8, 30] as const;
export const WORKSPACE_AUTHORIZATION_ERROR_CODES = new Set([
  "desktop_workspace_authorization_unavailable",
  "workspace_write_not_authorized",
  "workspace_not_bound",
  "desktop_capability_timeout",
]);
export const RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES = new Set([
  "workspace_command_docker_unavailable",
  "artifact_worker_docker_unavailable",
  "artifact_worker_image_unavailable",
  "artifact_worker_registry_unavailable",
]);
export const activeLeaseByDagId = new Map<string, AgentDagExecutionLease>();
export const activeAuthorityByDagId = new Map<string, WorkflowAuthorityClaim>();
export const activeControllerByDagId = new Map<string, AbortController>();

export const WEB_LOGIN_OR_CHALLENGE = /(?:\b(?:please\s+)?(?:log\s+in|sign\s+in)\s+(?:to|before|for)\b|\b(?:captcha|challenge|access\s+denied|verify\s+you\s+are\s+human|checking\s+your\s+browser)\b|(?:请登录|登录后|登陆后|验证码|人机验证|验证您是人类))/iu;
export const WEB_LOGIN_ONLY_PAGE = /^\s*(?:login|sign[ -]?in)\s*$|^\s*(?:登录|登陆)[^。.!?\n]{0,20}\s*$/iu;

/**
 * A successful tool action is only transport evidence. A research node needs
 * readable source content, otherwise a login page or an empty search response
 * can incorrectly make the DAG green.
 */
export function usableWebEvidence(actions: Array<{
  tool_name: string;
  status: string;
  result?: Record<string, unknown> | null;
}>): { usable: boolean; reason: "source_content" | "login_or_challenge" | "empty_content" | "search_only" | "no_results" | "unavailable" } {
  let sawSearch = false;
  let sawNoResults = false;
  let sawRejectedContent = false;
  let sawInsufficientContent = false;
  for (const action of actions) {
    if (action.status !== "succeeded" || !action.result) continue;
    const result = action.result;
    if (action.tool_name === "web_search") {
      sawSearch = true;
      if (result.ok !== true || result.search_status === "no_results") sawNoResults = true;
      continue;
    }
    if (action.tool_name !== "web_fetch" && action.tool_name !== "browser_snapshot" && action.tool_name !== "browser_navigate") continue;
    if (action.tool_name === "web_fetch" && result.ok !== true) continue;
    if (isWebSearchLandingPage(result.url)) {
      sawSearch = true;
      continue;
    }
    const text = [result.content, result.text, result.body, result.description]
      .filter((value): value is string => typeof value === "string")
      .join("\n")
      .replace(/\s+/gu, " ")
      .trim();
    if (!text) continue;
    // Share the fetcher's whole-page challenge classification. Public job
    // bodies often include a login/verification widget in navigation or footer.
    const title = typeof result.title === "string" ? result.title : "";
    if (unavailableWebPage(title, text) === "challenge" || WEB_LOGIN_ONLY_PAGE.test(text)
      || WEB_LOGIN_OR_CHALLENGE.test(text) && (text.length < 500 || WEB_LOGIN_ONLY_PAGE.test(title))) {
      sawRejectedContent = true;
      continue;
    }
    const words = text.match(/[\p{L}\p{N}]{2,}/gu) || [];
    const hasNumber = /\d/u.test(text);
    if (text.length >= 8 && (words.length >= 4 || (hasNumber && words.length >= 2))) {
      return { usable: true, reason: "source_content" };
    }
    sawInsufficientContent = true;
  }
  if (sawRejectedContent) return { usable: false, reason: "login_or_challenge" };
  if (sawNoResults) return { usable: false, reason: "no_results" };
  if (sawSearch) return { usable: false, reason: "search_only" };
  if (sawInsufficientContent) return { usable: false, reason: "empty_content" };
  return { usable: false, reason: "empty_content" };
}

/**
 * Number of consecutive failed lease renewals before a Runner concludes its
 * lease is genuinely lost. A single "unreadable" result (transient I/O) must
 * not abort a healthy DAG; a "mismatch" (fenced by a newer owner) aborts
 * immediately regardless of this threshold.
 */
export const MAX_RENEW_FAILURES = 3;

export function isManualPauseSignal(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as { code?: unknown } | undefined)?.code === "agent_dag_manual_pause";
}

export function signalCode(signal: AbortSignal): string {
  return signal.aborted && typeof (signal.reason as { code?: unknown } | undefined)?.code === "string"
    ? String((signal.reason as { code: string }).code)
    : "";
}

export function abortAwareTurn<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason || new Error("Agent turn aborted."));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: (value: never) => void, value: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(value as never);
    };
    const onAbort = () => finish(reject, signal.reason || new Error("Agent turn aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    // Attach both continuations immediately so a non-cooperative adapter that
    // rejects after the timeout is drained instead of becoming an unhandled
    // rejection. The Runner is free to persist its terminal state on abort.
    Promise.resolve()
      .then(() => signal.aborted ? Promise.reject(signal.reason || new Error("Agent turn aborted.")) : start())
      .then(
        (value) => finish(resolve as (value: never) => void, value),
        (error) => finish(reject, error),
      );
  });
}

export function activeLeaseFence(dagId: string): { lease_id: string; fencing_token: number } | undefined {
  const lease = activeLeaseByDagId.get(dagId);
  return lease ? { lease_id: lease.lease_id, fencing_token: lease.fencing_token } : undefined;
}

export function activeAuthorityFence(dagId: string): WorkflowAuthorityClaim | undefined {
  return activeAuthorityByDagId.get(dagId);
}

/** Only a completed, persisted replacement can fence an older live record. */
export function supersededActiveAgentRuns(dag: AgentDagRecord): AgentRunRecord[] {
  if (!["completed", "failed", "cancelled"].includes(dag.status)) return [];
  const runs = listWorkflowAgentRuns(dag.workspace_id, dag.dag_id);
  const active = runs.filter(run => ["queued", "accepted", "running", "waiting_human"].includes(run.status));
  return active.filter(run => {
    const node = dag.nodes.find(node => node.node_id === run.node_run_id && node.status === "completed");
    const generation = Number(node?.metadata.execution_generation);
    const olderGeneration = Number(run.metadata.execution_generation);
    if (!node || !Number.isInteger(generation) || !Number.isInteger(olderGeneration) || olderGeneration < 1 || olderGeneration >= generation) return false;
    const result = listAgentResults(node.task_id).at(-1);
    const winner = runs.find(candidate => candidate.agent_run_id === result?.agent_run_id);
    return result?.status === "completed" && result.result_id === node.metadata.completed_result_id &&
      winner?.status === "completed" && Boolean(winner.finished_at) && Number(winner.metadata.execution_generation) === generation;
  });
}

/** Repairs terminal lifecycle records without scheduling DAG nodes. */
export function repairAgentDagTerminalEvent(input: {
  workspaceId: string;
  dagId: string;
  ownerId?: string;
  leaseTtlMs?: number;
}): Record<string, unknown> {
  const dag = getAgentDag(input.workspaceId, input.dagId);
  if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
  if (!(["completed", "failed", "cancelled"] as const).includes(dag.status as "completed" | "failed" | "cancelled")) {
    return { ok: true, dag_id: dag.dag_id, status: dag.status, terminal: false };
  }
  const lease = acquireAgentDagLease({
    workspaceId: input.workspaceId,
    dagId: input.dagId,
    ownerId: input.ownerId || `agent-dag-terminal-repair:${process.pid}`,
    ttlMs: input.leaseTtlMs,
  });
  if (!lease) return { ok: true, dag_id: dag.dag_id, status: dag.status, terminal: true, lease_held: true };
  try {
    const current = getAgentDag(input.workspaceId, input.dagId);
    if (!current || !(["completed", "failed", "cancelled"] as const).includes(current.status as "completed" | "failed" | "cancelled")) {
      return { ok: true, dag_id: dag.dag_id, status: current?.status || dag.status, terminal: false };
    }
    const terminalEventType = current.status === "completed"
      ? "run.completed"
      : current.status === "failed"
        ? "run.failed"
        : "run.cancelled";
    // Terminal repair claims a new generation too. Persist its fence before
    // releasing the lease, so final accounting cannot reuse the old token.
    saveAgentDag(current, { fence: lease });
    for (const run of supersededActiveAgentRuns(current)) {
      run.status = "cancelled";
      run.error_code = "agent_attempt_superseded";
      run.error_message = "A newer execution generation completed this node; this older attempt is fenced and cannot publish another result.";
      run.finished_at = nowIso();
      saveAgentRun(run);
    }
    appendAgentDagEvent({
      workspaceId: current.workspace_id,
      dagId: current.dag_id,
      nodeId: current.dag_id,
      stateRevision: current.state_revision,
      type: terminalEventType,
      payload: { status: current.status, budget_usage: current.budget_usage, node_count: current.nodes.length },
      idempotencyKey: `${terminalEventType}:${current.revision}:${current.state_revision}`,
      fence: { lease_id: lease.lease_id, fencing_token: lease.fencing_token },
    });
  } finally {
    releaseAgentDagLease(lease);
  }
  const current = getAgentDag(input.workspaceId, input.dagId);
  return { ok: true, dag_id: dag.dag_id, status: current?.status || dag.status, terminal: true };
}

export function abortActiveDagTree(workspaceId: string, dagId: string, reason: string): void {
  const dagIds = new Set([dagId]);
  const dags = listAgentDags(workspaceId);
  const pending = [dagId];
  while (pending.length) {
    const parentId = pending.pop()!;
    const parent = dags.find((candidate) => candidate.dag_id === parentId);
    if (!parent?.policy.cancel_children_on_parent_cancel) continue;
    for (const candidate of dags) {
      if (candidate.parent_dag_id !== parentId || dagIds.has(candidate.dag_id)) continue;
      dagIds.add(candidate.dag_id);
      pending.push(candidate.dag_id);
    }
  }
  for (const activeDagId of dagIds) {
    activeControllerByDagId.get(activeDagId)?.abort(Object.assign(new Error(reason), { code: "agent_dag_cancelled" }));
  }
}

export function assertCurrentDagLease(dagId: string): void {
  const lease = activeLeaseByDagId.get(dagId);
  if (!lease || !assertAgentDagLeaseFence(lease)) {
    throw Object.assign(new Error("Agent DAG execution lease was lost."), {
      code: "agent_dag_lease_lost",
      recoverable: true,
    });
  }
}

export function assertCurrentWorkflowAuthority(dagId: string): void {
  const claim = activeAuthorityByDagId.get(dagId);
  if (!claim || !assertWorkflowAuthorityClaimFence(claim)) {
    throw Object.assign(new Error("Workflow authority claim was lost."), {
      code: "agent_dag_authority_lost",
      recoverable: true,
    });
  }
}

export function resultText(result: ConversationStreamTurnResult): string {
  const content = result.assistantMessage.content || {};
  return String(content.text || content.narrative_reply || content.summary || "Sub Agent completed without a textual summary.").trim();
}

export function assertChildTurnDidNotFail(
  result: ConversationStreamTurnResult,
  sessionId: string,
  workspaceId: string,
): void {
  const completionStatus = result.providerEvidence?.completion_contract?.status;
  if (!completionStatus || completionStatus === "satisfied") return;
  const checkpoint = getLatestTaskCheckpoint(sessionId, workspaceId);
  if (checkpoint?.status !== "failed" || !checkpoint.last_error_message) return;
  throw Object.assign(new Error(checkpoint.last_error_message), {
    code: checkpoint.last_error_code || "conversation_provider_failed",
    checkpoint_id: checkpoint.checkpoint_id,
    checkpoint_reason: checkpoint.reason,
  });
}

export function updateSubAgentSessionLifecycle(input: {
  sessionId: string;
  status: "running" | "waiting_human" | "completed" | "failed" | "cancelled";
  objective: string;
  summary?: string;
  taskStatus: AgentTaskRecord["status"];
}): void {
  const session = getSession(input.sessionId);
  if (!session) return;
  const timestamp = nowIso();
  session.status = input.status;
  session.current_goal = session.current_goal || input.objective;
  session.current_plan_summary = input.summary?.trim().slice(0, 2_000) || session.current_plan_summary;
  session.updated_at = timestamp;
  session.metadata = {
    ...(session.metadata || {}),
    working_goal: session.current_goal,
    pending_decision: input.status === "waiting_human" ? "Review the Agent result and provide the requested revision." : null,
    latest_orchestrator_intent: input.status === "running" ? "execute_delegated_task" : "report_delegated_task_result",
    agent_task_status: input.taskStatus,
    agent_task_status_updated_at: timestamp,
  };
  saveSessionFromAsyncProjection(session, "agent_dag_subagent_lifecycle");
}

