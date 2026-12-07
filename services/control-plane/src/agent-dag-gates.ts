// Workspace, runtime budget, provider and review gate handling.
import type { AgentDagRunnerHost } from "./agent-dag-host.js";
import { humanInputContinuation } from "./human-input.js";
import { RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS } from "./agent-runtime-budget.js";
import { createAgentDagGate, getAgentTask, invalidateDependencyResultBindingsForRevision, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentResult, saveAgentTask, verifyAgentTaskResult } from "./agent-orchestration-store.js";
import { listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { appendAgentRunEvent } from "./agent-run-event-store.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { getSession } from "./session-store.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import type { AgentDagNode, AgentDagRecord, AgentReviewerVerdict, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { inferExplicitWorkspaceFileDeliverables } from "./agent-task-file-contract.js";
import { pendingAgentTaskInstructions } from "./agent-task-instruction-store.js";
import { runtimeNodeDefinitionIdentity } from "./dag-definition-runtime-adapter.js";
import { abandonAgentDagBudgetReservation } from "./agent-dag-budget-store.js";
import { agentWebTools, assessUpstreamResearchCoverage, expectedTaskArtifacts, webEvidenceStepWithoutWebTools, WorkspaceRecoveryEvidence, latestWorkspaceRuntimeFailureForTask, upstreamEvidenceGaps } from "./agent-dag-completion.js";
import { artifactWorkerRemediationPrompt } from "./agent-dag-artifact-preflight.js";
import { isArtifactWorkerUnavailableErrorCode, preparedArtifactAction } from "./conversation-artifact-recovery.js";
import { materializeAcceptedPartialResult, materializeHumanGateResult, reviewedTaskIds } from "./agent-dag-dependencies.js";
import { assignAtPath, stateSchemaAllowsTopLevelAlias, projectNodeStateOutput } from "./agent-dag-routing.js";
import { WRITE_TOOLS, WORKSPACE_AUTHORIZATION_GATE_CATEGORY, WORKSPACE_RUNTIME_GATE_CATEGORY, PROVIDER_CONFIGURATION_GATE_CATEGORY, RUNTIME_BUDGET_GATE_CATEGORY, RUNTIME_BUDGET_ABORT_CODE, DISPATCH_RECEIPT_GATE_CATEGORY, REVIEW_REJECTION_GATE_CATEGORY, activeLeaseFence, updateSubAgentSessionLifecycle } from "./agent-dag-runtime-shared.js";
import { appendDagNodeEvent, captureDagNodeEvidence } from "./agent-dag-scheduler.js";
import { restoreFilteredTaskArtifactTools, workspaceOwnerSessionIdForDag, workspaceWriteAuthorizedForDag, nodeNeedsWorkspaceAuthorization } from "./agent-dag-task-context.js";
import { controlledLoopConfig, controlledLoopState, extendControlledLoopBudget } from "./agent-dag-usage-loop.js";
import { pendingBusinessRework, requeueRejectedReviews } from "./agent-dag-recovery.js";

export function workspaceAuthorizationHoldApplies(host: AgentDagRunnerHost, dag: AgentDagRecord): boolean {
  if (workspaceWriteAuthorizedForDag(dag)) return false;
  if (host.options.desktopCapabilityHandler) return true;
  if (dag.nodes.some((node) => {
    const task = getAgentTask(dag.workspace_id, node.task_id);
    return task && nodeNeedsWorkspaceAuthorization(dag, node)
      && (inferExplicitWorkspaceFileDeliverables([task.objective, ...(task.acceptance_criteria || [])]).length > 0
        || (Array.isArray(task.context.requested_allowed_tools)
          && task.context.requested_allowed_tools.some((tool) => typeof tool === "string" && WRITE_TOOLS.has(tool))));
  })) return true;
  return Boolean(getActiveSessionWorkspaceBinding(workspaceOwnerSessionIdForDag(dag)));
}

/**
 * Creates (or reuses) a pending workspace_authorization Gate for a node that
 * needs sandboxed Workspace writes while the Workspace-owning Session has no
 * active sandbox-write binding. The Gate keeps the DAG's waiting_human state
 * resolvable instead of stranding the node without a recovery path.
 */
export function ensureWorkspaceAuthorizationGate(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  node: AgentDagNode,
  task: AgentTaskRecord,
  trigger: string,
): void {
  const gate = createAgentDagGate({
    dag,
    node,
    task,
    config: {
      gate_type: "approval",
      category: WORKSPACE_AUTHORIZATION_GATE_CATEGORY,
      prompt: `Node "${node.name}" requires sandboxed Workspace writes, but the Task Workspace is not authorized for sandbox-write. Authorize the Workspace from My Mate Desktop, then approve this Gate to resume.`,
      input_schema: { type: "object", properties: {} },
      auto_resume: true,
    },
  });
  node.metadata = { ...node.metadata, workspace_authorization_gate_id: gate.gate_id };
  appendDagNodeEvent({
    dag,
    node,
    type: "node.workspace_authorization_required",
    payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: "workspace_authorization_required", trigger },
    idempotencySuffix: gate.gate_id,
  });
}

export function applyResolvedWorkspaceAuthorizationGates(host: AgentDagRunnerHost, dag: AgentDagRecord, gates: ReturnType<typeof listAgentDagGates>): void {
  for (const node of dag.nodes.filter((candidate) =>
    (candidate.status === "blocked" || candidate.status === "queued") &&
    typeof candidate.metadata.workspace_authorization_gate_id === "string"
  )) {
    const gateId = node.metadata.workspace_authorization_gate_id as string;
    const gate = gates.find((candidate) => candidate.gate_id === gateId);
    if (!gate) continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const { workspace_authorization_gate_id: _authorizationGateId, ...metadata } = node.metadata;
    if (gate.status === "pending") {
      // The Workspace was authorized directly (e.g. from My Mate Desktop)
      // while this Gate was still pending. Auto-resolve the stale Gate so it
      // cannot strand the DAG in waiting_human after work completed.
      if (workspaceWriteAuthorizedForDag(dag)) {
        resolveAgentDagGate({
          workspaceId: dag.workspace_id,
          gateId: gate.gate_id,
          approved: true,
          response: { auto_resolved: true, reason: "workspace_binding_authorized" },
          resolvedBy: "agent-dag-runner",
        });
        node.status = "queued";
        node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "workspace_authorized" };
        if (task && !["completed", "cancelled"].includes(task.status)) {
          task.status = "queued";
          task.assigned_agent_run_id = null;
          saveAgentTask(task, { recovery: true });
        }
        appendDagNodeEvent({ dag, node, type: "node.workspace_authorization_granted", payload: { gate_id: gate.gate_id, auto_resolved: true }, idempotencySuffix: gate.gate_id });
        host.saveDag(dag, { recovery: true });
      }
      continue;
    }
    if (gate.status === "rejected") {
      node.status = "failed";
      node.metadata = { ...metadata, error_code: "workspace_authorization_denied" };
      if (task) { task.status = "failed"; saveAgentTask(task); }
      appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "workspace_authorization_denied" }, idempotencySuffix: gate.gate_id });
      host.saveDag(dag, { recovery: true });
      continue;
    }
    if (workspaceWriteAuthorizedForDag(dag)) {
      node.status = "queued";
      node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "workspace_authorized" };
      if (task && !["completed", "cancelled"].includes(task.status)) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
      }
      appendDagNodeEvent({ dag, node, type: "node.workspace_authorization_granted", payload: { gate_id: gate.gate_id }, idempotencySuffix: gate.gate_id });
      host.saveDag(dag, { recovery: true });
      continue;
    }
    // The Gate was approved but the Workspace binding is still not
    // sandbox-write. Re-pend a fresh Gate so the hold stays actionable.
    node.metadata = metadata;
    if (task) ensureWorkspaceAuthorizationGate(host, dag, node, task, "gate_resolved_without_authorization");
    host.saveDag(dag, { recovery: true });
  }
}

export function ensureWorkspaceRuntimeGate(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  node: AgentDagNode,
  task: AgentTaskRecord,
  recovery: WorkspaceRecoveryEvidence,
  trigger: string,
): void {
  const isArtifactWorker = isArtifactWorkerUnavailableErrorCode(recovery.failed_action.error_code);
  const assignedRun = isArtifactWorker && task.assigned_agent_run_id
    ? listAgentRuns(dag.workspace_id).find((run) => run.agent_run_id === task.assigned_agent_run_id) || null
    : null;
  const preparedSaved = Boolean(isArtifactWorker && assignedRun?.session_id && preparedArtifactAction(assignedRun.session_id));
  const prompt = isArtifactWorker
    ? artifactWorkerRemediationPrompt({
        nodeName: node.name,
        errorCode: recovery.failed_action.error_code,
        deliverables: expectedTaskArtifacts(task),
        preparedSaved,
      })
    : `Node "${node.name}" is blocked because the isolated Workspace command runtime is unavailable (${recovery.failed_action.error_code}). Start Docker Desktop and wait until its engine is ready, then approve this Gate to retry from persisted Workspace state. Successfully completed writes will not be requested again.`;
  const gate = createAgentDagGate({
    dag,
    node,
    task,
    config: {
      gate_type: "approval",
      category: WORKSPACE_RUNTIME_GATE_CATEGORY,
      prompt,
      input_schema: { type: "object", properties: {} },
      auto_resume: true,
    },
  });
  if (gate.category !== WORKSPACE_RUNTIME_GATE_CATEGORY) {
    node.metadata = {
      ...node.metadata,
      blocked_reason: "workspace_runtime_gate_conflict",
      error_code: recovery.failed_action.error_code,
    };
    return;
  }
  task.context = {
    ...task.context,
    workspace_recovery: {
      reason: "workspace_runtime_unavailable",
      instruction: isArtifactWorker
        ? "Resume from persisted Artifact Worker state after Docker Desktop and the Artifact Worker image are ready. Do not repeat completed research or synthesis."
        : "Resume from persisted Workspace state. Do not repeat successful actions; continue with the failed command after the runtime is available.",
      ...recovery,
    },
  };
  saveAgentTask(task, { recovery: true });
  node.metadata = {
    ...node.metadata,
    workspace_runtime_gate_id: gate.gate_id,
    blocked_reason: "workspace_runtime_unavailable",
    error_code: recovery.failed_action.error_code,
    workspace_runtime_block: {
      ...recovery,
      blocked_at: nowIso(),
      trigger,
    },
  };
  appendDagNodeEvent({
    dag,
    node,
    type: "node.workspace_runtime_required",
    payload: {
      gate_id: gate.gate_id,
      gate_type: gate.gate_type,
      prompt: gate.prompt,
      reason: "workspace_runtime_unavailable",
      error_code: recovery.failed_action.error_code,
      successful_action_count: recovery.successful_actions.length,
      trigger,
    },
    idempotencySuffix: gate.gate_id,
  });
}

export async function pauseNodeForRuntimeBudget(host: AgentDagRunnerHost, input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  task: AgentTaskRecord;
  agentRun: AgentRunRecord;
  childSessionId: string | null;
  partialText: string;
  budgetSeconds: number;
  usedSeconds: number;
  recordRunEvent: (type: Parameters<typeof appendAgentRunEvent>[0]["type"], status: Parameters<typeof appendAgentRunEvent>[0]["status"], summary: string, payload?: Record<string, unknown>, idempotencyKey?: string | null) => unknown;
}): Promise<void> {
  const { dag, node, task, agentRun, childSessionId } = input;
  let partial = input.partialText.trim();
  if (!partial && childSessionId) {
    const last = [...listSessionMessages(childSessionId)].reverse().find((message) => message.role === "orchestrator");
    const content = last?.content as unknown;
    const text = typeof content === "string" ? content : isPlainObject(content) && typeof content.text === "string" ? content.text : "";
    partial = text.trim();
  }
  const partialAvailable = partial.length > 0;
  const message = `Agent Task runtime budget of ${input.budgetSeconds}s was reached.`;
  captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: RUNTIME_BUDGET_ABORT_CODE, message, partial_available: partialAvailable } });
  runJsonStorageTransaction(() => {
    let sourceResultId: string | null = null;
    agentRun.status = "waiting_human";
    agentRun.error_code = RUNTIME_BUDGET_ABORT_CODE;
    agentRun.error_message = message;
    agentRun.finished_at = null;
    saveAgentRun(agentRun);
    if (partialAvailable) {
      const saved = saveAgentResult({
        task_id: task.task_id, agent_run_id: agentRun.agent_run_id, producer_node_id: node.node_id, producer_task_id: task.task_id,
        status: "blocked",
        summary: `${partial}\n\n[Cut by runtime budget: this output is partial and was produced before the ${input.budgetSeconds}s runtime budget ended; unfinished items and evidence gaps may remain.]`,
        output: { ...(childSessionId ? { session_id: childSessionId } : {}), partial: true, cut_by: "runtime_budget" },
        artifact_refs: [],
        verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { runtime_budget_cut: true, budget_seconds: input.budgetSeconds } },
        error_code: RUNTIME_BUDGET_ABORT_CODE,
      });
      sourceResultId = saved.result_id;
    }
    const options = ["extend", ...(partialAvailable ? ["accept_partial"] : []), "retry"];
    const gate = createAgentDagGate({
      dag, node, task,
      config: {
        gate_type: "input",
        category: RUNTIME_BUDGET_GATE_CATEGORY,
        prompt: `Node "${node.name}" reached its ${input.budgetSeconds}s runtime budget. Its conversation, checkpoint and collected evidence are preserved. Choose extend (continue the same conversation with more time), ${partialAvailable ? "accept_partial (use the partial output and unblock downstream nodes), " : ""}or retry.`,
        input_schema: {
          type: "object",
          properties: {
            decision: { enum: options },
            extend_seconds: { type: "number", default: RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS },
          },
          required: ["decision"],
          runtime_budget: { budget_seconds: input.budgetSeconds, used_seconds: input.usedSeconds, partial_available: partialAvailable, options, default_extend_seconds: RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS },
        },
        auto_resume: true,
      },
    });
    task.status = "blocked";
    node.status = "blocked";
    node.metadata = {
      ...node.metadata,
      blocked_reason: RUNTIME_BUDGET_GATE_CATEGORY,
      runtime_budget_gate_id: gate.gate_id,
      runtime_budget_result_id: sourceResultId,
      runtime_budget_pause: { budget_seconds: input.budgetSeconds, used_seconds: input.usedSeconds, partial_available: partialAvailable, paused_at: nowIso() },
    };
    saveAgentTask(task);
    if (childSessionId) {
      updateSubAgentSessionLifecycle({ sessionId: childSessionId, status: "waiting_human", objective: task.objective, summary: message, taskStatus: task.status });
    }
    input.recordRunEvent("agent.progress", "waiting", `${task.title} reached its runtime budget and is waiting for a decision.`,
      { phase: "runtime_budget_paused", gate_id: gate.gate_id, error_code: RUNTIME_BUDGET_ABORT_CODE, budget_seconds: input.budgetSeconds, partial_available: partialAvailable },
      `agent.runtime_budget_paused:${agentRun.agent_run_id}`);
    appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, category: RUNTIME_BUDGET_GATE_CATEGORY, reason: RUNTIME_BUDGET_GATE_CATEGORY, agent_run_id: agentRun.agent_run_id, child_session_id: childSessionId, budget_seconds: input.budgetSeconds, used_seconds: input.usedSeconds, partial_available: partialAvailable, options }, idempotencySuffix: gate.gate_id });
    const activeNode = dag.nodes.find((candidate) => candidate.node_id === node.node_id);
    if (activeNode && activeNode !== node) Object.assign(activeNode, node);
    host.saveDag(dag);
  });
}

export function applyResolvedRuntimeBudgetGates(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  gates: ReturnType<typeof listAgentDagGates>,
): void {
  for (const node of dag.nodes.filter((candidate) =>
    candidate.status === "blocked" && typeof candidate.metadata.runtime_budget_gate_id === "string"
  )) {
    const gate = gates.find((candidate) => candidate.gate_id === node.metadata.runtime_budget_gate_id);
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const resultId = typeof node.metadata.runtime_budget_result_id === "string" ? node.metadata.runtime_budget_result_id : null;
    const {
      runtime_budget_gate_id: _gateId, runtime_budget_result_id: _resultId,
      blocked_reason: _blockedReason, error_code: _errorCode, error_message: _errorMessage,
      ...metadata
    } = node.metadata;
    const response = gate.response || {};
    const decision = gate.status === "rejected" ? "stop" : typeof response.decision === "string" ? response.decision : "retry";
    if (decision === "stop") {
      node.status = "failed";
      node.metadata = { ...metadata, error_code: RUNTIME_BUDGET_ABORT_CODE };
      if (task) { task.status = "failed"; saveAgentTask(task); }
      appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: RUNTIME_BUDGET_ABORT_CODE }, idempotencySuffix: gate.gate_id });
    } else if (decision === "accept_partial" && task && resultId && listAgentResults(task.task_id).some((result) => result.result_id === resultId)) {
      const source = listAgentResults(task.task_id).find((result) => result.result_id === resultId)!;
      const accepted = materializeAcceptedPartialResult({ dag, node, task, source, gateId: gate.gate_id, reason: "runtime_budget" });
      node.status = "completed";
      node.metadata = { ...metadata, completion_partial_accepted: true, runtime_budget_partial_accepted: true, completed_result_id: accepted.result_id, completion_partial_source_result_id: source.result_id };
      task.status = "completed";
      saveAgentTask(task);
      appendDagNodeEvent({ dag, node, type: "node.runtime_budget_resolved", payload: { gate_id: gate.gate_id, decision: "accept_partial" }, idempotencySuffix: `${gate.gate_id}:decision` });
      appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, partial: true }, idempotencySuffix: gate.gate_id });
    } else {
      // extend, retry, or accept_partial without a partial result (falls back to retry).
      const effective = decision === "extend" ? "extend" : "retry";
      const requested = Number(response.extend_seconds);
      const extendSeconds = effective === "extend"
        ? Math.min(86_400, Number.isFinite(requested) && requested > 0 ? Math.ceil(requested) : RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS)
        : 0;
      node.status = "queued";
      node.metadata = {
        ...metadata,
        next_execution_origin: "revision",
        recovery_reason: effective === "extend" ? "runtime_budget_extended" : "runtime_budget_retry",
        completion_runtime_consumed_seconds: 0,
        ...(extendSeconds ? { runtime_budget_extend_seconds: extendSeconds } : {}),
      };
      if (task && !["completed", "cancelled"].includes(task.status)) {
        if (extendSeconds) task.budget.max_runtime_seconds += extendSeconds;
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
      }
      appendDagNodeEvent({ dag, node, type: "node.runtime_budget_resolved", payload: { gate_id: gate.gate_id, decision: effective, extend_seconds: extendSeconds || undefined }, idempotencySuffix: gate.gate_id });
    }
    host.saveDag(dag, { recovery: true });
  }
}

export function ensureProviderConfigurationGate(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  node: AgentDagNode,
  task: AgentTaskRecord,
  errorCode: string,
  message: string,
): void {
  const gate = createAgentDagGate({
    dag,
    node,
    task,
    config: {
      gate_type: "approval",
      category: PROVIDER_CONFIGURATION_GATE_CATEGORY,
      prompt: `Node "${node.name}" cannot start because its Provider or model configuration is unavailable (${errorCode}). Configure or enable the selected Provider, then approve this Gate to retry the node.`,
      input_schema: { type: "object", properties: {} },
      auto_resume: true,
    },
  });
  node.metadata = {
    ...node.metadata,
    provider_configuration_gate_id: gate.gate_id,
    blocked_reason: PROVIDER_CONFIGURATION_GATE_CATEGORY,
    error_code: errorCode,
    error_message: message.slice(0, 2_000),
  };
  appendDagNodeEvent({
    dag,
    node,
    type: "node.waiting_human",
    payload: {
      gate_id: gate.gate_id,
      gate_type: gate.gate_type,
      category: PROVIDER_CONFIGURATION_GATE_CATEGORY,
      error_code: errorCode,
      reason: PROVIDER_CONFIGURATION_GATE_CATEGORY,
    },
    idempotencySuffix: gate.gate_id,
  });
}

export function blockAmbiguousDispatches(host: AgentDagRunnerHost, dag: AgentDagRecord, reservationIds: string[]): void {
  const runs = listAgentRuns(dag.workspace_id);
  for (const reservationId of reservationIds) {
    const run = runs.find((candidate) => (candidate.metadata.dispatch_binding as { reservation_id?: unknown } | undefined)?.reservation_id === reservationId);
    const node = run?.node_run_id ? dag.nodes.find((candidate) => candidate.node_id === run.node_run_id) : null;
    const task = node ? getAgentTask(dag.workspace_id, node.task_id) : null;
    if (!node || !task) continue;
    const gate = createAgentDagGate({ dag, node, task, config: {
      gate_type: "input", category: DISPATCH_RECEIPT_GATE_CATEGORY,
      prompt: `Dispatch ${reservationId} has no durable Provider receipt. Inspect the bound child Session, or choose "Abandon previous attempt and retry". Previous Provider effects may already exist.`,
      input_schema: { type: "object", properties: { decision: { enum: ["inspect", "abandon"] } }, required: ["decision"] }, auto_resume: true,
    } });
    node.status = "blocked";
    node.metadata = { ...node.metadata, dispatch_receipt_gate_id: gate.gate_id, dispatch_reservation_id: reservationId, error_code: "agent_dag_recovery_dispatch_receipt_required" };
    task.status = "blocked";
    saveAgentTask(task, { recovery: true });
    appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, reservation_id: reservationId, reason: "agent_dag_recovery_dispatch_receipt_required" }, idempotencySuffix: reservationId });
  }
  dag.status = "waiting_human";
  dag.updated_at = nowIso();
  host.saveDag(dag, { recovery: true });
}

export function migrateLegacyWorkspaceRuntimeBlocks(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  gates: ReturnType<typeof listAgentDagGates>,
): void {
  for (const node of dag.nodes.filter((candidate) =>
    candidate.status === "blocked" && typeof candidate.metadata.completion_limit_gate_id === "string"
  )) {
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task) continue;
    const recovery = latestWorkspaceRuntimeFailureForTask(task.task_id);
    if (!recovery) continue;
    const completionGateId = node.metadata.completion_limit_gate_id as string;
    const completionGate = gates.find((gate) => gate.gate_id === completionGateId);
    if (!completionGate || completionGate.status !== "pending") continue;
    resolveAgentDagGate({
      workspaceId: dag.workspace_id,
      gateId: completionGate.gate_id,
      approved: true,
      response: {
        decision: "migrate_to_workspace_runtime",
        error_code: recovery.failed_action.error_code,
      },
      resolvedBy: "agent-dag-runner",
    });
    const { completion_limit_gate_id: _completionGateId, ...metadata } = node.metadata;
    node.metadata = metadata;
    ensureWorkspaceRuntimeGate(host, dag, node, task, recovery, "legacy_completion_limit_migration");
    host.saveDag(dag, { recovery: true });
  }
}

export function applyResolvedWorkspaceRuntimeGates(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  gates: ReturnType<typeof listAgentDagGates>,
): void {
  for (const node of dag.nodes.filter((candidate) =>
    candidate.status === "blocked" && typeof candidate.metadata.workspace_runtime_gate_id === "string"
  )) {
    const gateId = node.metadata.workspace_runtime_gate_id as string;
    const gate = gates.find((candidate) => candidate.gate_id === gateId);
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const {
      workspace_runtime_gate_id: _runtimeGateId,
      workspace_runtime_block: _runtimeBlock,
      blocked_reason: _blockedReason,
      error_code: _errorCode,
      error_message: _errorMessage,
      ...metadata
    } = node.metadata;
    if (gate.status === "rejected") {
      node.status = "failed";
      node.metadata = { ...metadata, error_code: "workspace_runtime_recovery_rejected" };
      if (task) { task.status = "failed"; saveAgentTask(task); }
      appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "workspace_runtime_recovery_rejected" }, idempotencySuffix: gate.gate_id });
      host.saveDag(dag, { recovery: true });
      continue;
    }
    node.status = "queued";
    node.metadata = { ...metadata, workspace_runtime_resume_run_id: task?.assigned_agent_run_id || null, next_execution_origin: "revision", recovery_reason: "workspace_runtime_restored" };
    if (task && !["completed", "cancelled"].includes(task.status)) {
      task.status = "queued";
      task.assigned_agent_run_id = null;
      saveAgentTask(task, { recovery: true });
    }
    appendDagNodeEvent({ dag, node, type: "node.workspace_runtime_restored", payload: { gate_id: gate.gate_id }, idempotencySuffix: gate.gate_id });
    host.saveDag(dag, { recovery: true });
  }
}

export function applyResolvedProviderConfigurationGates(host: AgentDagRunnerHost, 
  dag: AgentDagRecord,
  gates: ReturnType<typeof listAgentDagGates>,
): void {
  for (const node of dag.nodes.filter((candidate) =>
    candidate.status === "blocked" && typeof candidate.metadata.provider_configuration_gate_id === "string"
  )) {
    const gateId = node.metadata.provider_configuration_gate_id as string;
    const gate = gates.find((candidate) => candidate.gate_id === gateId);
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const {
      provider_configuration_gate_id: _providerGateId,
      blocked_reason: _blockedReason,
      error_code: _errorCode,
      error_message: _errorMessage,
      ...metadata
    } = node.metadata;
    if (gate.status === "rejected") {
      node.status = "failed";
      node.metadata = { ...metadata, error_code: "provider_configuration_rejected" };
      if (task) { task.status = "failed"; saveAgentTask(task); }
      appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "provider_configuration_rejected" }, idempotencySuffix: gate.gate_id });
    } else {
      node.status = "queued";
      node.metadata = { ...metadata, next_execution_origin: "revision", recovery_reason: "provider_configuration_restored" };
      if (task && !["completed", "cancelled"].includes(task.status)) {
        task.status = "queued";
        task.assigned_agent_run_id = null;
        saveAgentTask(task, { recovery: true });
      }
      appendDagNodeEvent({ dag, node, type: "node.provider_configuration_restored", payload: { gate_id: gate.gate_id, reason: "provider_configuration_restored" }, idempotencySuffix: gate.gate_id });
    }
    host.saveDag(dag, { recovery: true });
  }
}

/**
 * A Reviewer rejection that neither a route, a rework policy nor automatic
 * rework picks up left the DAG waiting_human with nothing to answer
 * (agent_dag_b231daaa). Give the person the decision: rework with the
 * Reviewer's feedback, use the result as it is, or stop.
 */
export function ensureReviewRejectionGates(host: AgentDagRunnerHost, dag: AgentDagRecord): void {
  if (dag.status === "cancelled" || dag.status === "paused") return;
  const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
  let changed = false;
  for (const node of dag.nodes) {
    if (node.role !== "reviewer" || node.status !== "blocked" || node.metadata.review_verdict !== "rejected") continue;
    if (node.metadata.block_routed === true || node.metadata.human_rework_requested === true) continue;
    if (gates.some((gate) => gate.node_id === node.node_id && gate.status === "pending")) continue;
    if (pendingBusinessRework(host, dag, node)) continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task) continue;
    const review = isPlainObject(node.metadata.review) ? node.metadata.review as Partial<AgentReviewerVerdict> : null;
    const issues = [...(review?.required_revisions || []), ...(review?.issues || [])]
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 3);
    const detail = issues.length ? ": " + issues.join("; ").slice(0, 600) : ".";
    const gate = createAgentDagGate({ dag, node, task, config: {
      gate_type: "input", category: REVIEW_REJECTION_GATE_CATEGORY, auto_resume: true,
      prompt: "The review \"" + node.name + "\" rejected the result" + detail + " Rework it with the review feedback, use the result as it is, or stop.",
      input_schema: { type: "object", properties: { decision: { enum: ["continue", "accept_partial", "stop"] } }, required: ["decision"] },
    } });
    node.metadata = { ...node.metadata, review_rejection_gate_id: gate.gate_id };
    appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, category: REVIEW_REJECTION_GATE_CATEGORY, reason: "review_rejected" }, idempotencySuffix: gate.gate_id });
    changed = true;
  }
  if (changed) host.saveDag(dag, { recovery: true });
}

export function applyResolvedReviewRejectionGates(host: AgentDagRunnerHost, dag: AgentDagRecord, gates: ReturnType<typeof listAgentDagGates>): void {
  let changed = false;
  for (const node of dag.nodes.filter((candidate) => candidate.status === "blocked" && typeof candidate.metadata.review_rejection_gate_id === "string")) {
    const gate = gates.find((candidate) => candidate.gate_id === node.metadata.review_rejection_gate_id);
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    const decision = gate.status === "rejected" ? "stop" : typeof gate.response?.decision === "string" ? gate.response.decision : "continue";
    const { review_rejection_gate_id: _gateId, ...metadata } = node.metadata;
    if (decision === "stop") {
      node.status = "failed";
      node.metadata = { ...metadata, error_code: "review_rejection_stopped", review_rejection_decision: { decision, gate_id: gate.gate_id } };
      if (task) { task.status = "failed"; saveAgentTask(task, { recovery: true }); }
    } else if (decision === "accept_partial") {
      node.status = "completed";
      node.metadata = { ...metadata, review_verdict: "accepted", review_rejection_decision: { decision, gate_id: gate.gate_id, original_verdict: "rejected" } };
      if (task) { task.status = "completed"; saveAgentTask(task, { recovery: true }); }
      // The person accepts the reviewed results in the Reviewer's place, so
      // they count as verified for the DAG completion contract. The
      // Reviewer's own verdict stays on record next to the override.
      for (const reviewedTaskId of reviewedTaskIds(task, dag, node)) {
        verifyAgentTaskResult(reviewedTaskId, task?.assigned_agent_run_id || "", {
          review: node.metadata.review || null,
          human_override: { decision, gate_id: gate.gate_id, original_verdict: "rejected" },
        }, true);
      }
    } else {
      // The person asked for another round: this overrides the automatic
      // round limit once. The node stays blocked if nothing can be reworked,
      // and a new Gate then asks again.
      node.metadata = { ...metadata, human_rework_requested: true, review_rejection_decision: { decision: "continue", gate_id: gate.gate_id } };
      host.recoverFailedParentSession(dag, "agent_dag_gate_continue_requested");
      if (!requeueRejectedReviews(host, dag)) node.metadata = { ...node.metadata, human_rework_requested: false };
    }
    changed = true;
  }
  if (changed) host.saveDag(dag, { recovery: true });
}

export function hasActionableWaitingHumanWakeup(
  dag: AgentDagRecord,
  previousDag?: Pick<AgentDagRecord, "revision" | "state_revision">,
  options?: { autoResumeOnly?: boolean },
): boolean {
  const autoResumeOnly = options?.autoResumeOnly === true;
  if (previousDag && (dag.revision !== previousDag.revision || dag.state_revision !== previousDag.state_revision)) {
    return true;
  }
  const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
  const gateById = new Map(gates.map((gate) => [gate.gate_id, gate]));
  const workspaceAuthorized = workspaceWriteAuthorizedForDag(dag);
  for (const node of dag.nodes) {
    if ((node.status === "blocked" || node.status === "queued") && typeof node.metadata.workspace_authorization_gate_id === "string") {
      const gate = gateById.get(node.metadata.workspace_authorization_gate_id);
      if (gate && (gate.status !== "pending" || workspaceAuthorized)) return true;
    }
    if (node.status !== "blocked") continue;
    if (typeof node.metadata.human_input_session_id === "string") {
      const session = getSession(node.metadata.human_input_session_id);
      if (session && humanInputContinuation(session)) return true;
    }
    if (typeof node.metadata.dispatch_receipt_gate_id === "string") {
      const gate = gateById.get(node.metadata.dispatch_receipt_gate_id);
      if (gate && gate.status === "submitted" && gate.response?.decision === "abandon") return true;
    }
    const referencedGateIds = [
      node.metadata.workspace_runtime_gate_id,
      node.metadata.provider_configuration_gate_id,
      node.metadata.runtime_budget_gate_id,
      node.metadata.review_rejection_gate_id,
      node.metadata.rework_gate_id,
      node.metadata.loop_limit_gate_id,
      node.metadata.completion_limit_gate_id,
      node.kind === "human_gate" ? node.metadata.gate_id : null,
    ];
    for (const candidateId of referencedGateIds) {
      if (typeof candidateId !== "string" || !candidateId) continue;
      const gate = gateById.get(candidateId);
      if (gate && gate.status !== "pending" && (!autoResumeOnly || gate.auto_resume !== false)) return true;
    }
  }
  return false;
}

export async function applyResolvedHumanGates(host: AgentDagRunnerHost, dag: AgentDagRecord): Promise<void> {
  for (const node of dag.nodes.filter(candidate => candidate.status === "blocked" && typeof candidate.metadata.human_input_session_id === "string")) {
    const session = getSession(String(node.metadata.human_input_session_id));
    if (!session || !humanInputContinuation(session)) continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    runJsonStorageTransaction(() => {
      node.status = "queued";
      node.metadata = { ...node.metadata, human_input_session_id: null, next_execution_origin: "replay" };
      if (task) { restoreFilteredTaskArtifactTools(dag, task, node); task.status = "queued"; saveAgentTask(task, { recovery: true }); }
      const checkpoint = getLatestTaskCheckpoint(session.session_id, dag.workspace_id);
      if (checkpoint?.status === "waiting_human" && checkpoint.reason === "waiting_input") transitionTaskCheckpoint(checkpoint, {
        status: "resumable", reason: "waiting_input", autoResumeEligible: true, detail: "The worker received its human answer.",
      });
      host.saveDag(dag, { recovery: true });
    });
  }
  const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
  migrateLegacyWorkspaceRuntimeBlocks(host, dag, gates);
  applyResolvedWorkspaceAuthorizationGates(host, dag, gates);
  applyResolvedWorkspaceRuntimeGates(host, dag, gates);
  applyResolvedProviderConfigurationGates(host, dag, gates);
  applyResolvedRuntimeBudgetGates(host, dag, gates);
  applyResolvedReviewRejectionGates(host, dag, gates);
  for (const node of dag.nodes.filter((candidate) => candidate.status === "blocked" && typeof candidate.metadata.dispatch_receipt_gate_id === "string")) {
    const gate = gates.find((candidate) => candidate.gate_id === node.metadata.dispatch_receipt_gate_id);
    const reservationId = typeof node.metadata.dispatch_reservation_id === "string" ? node.metadata.dispatch_reservation_id : null;
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (gate.status !== "submitted" || gate.response?.decision !== "abandon") continue;
    const fence = activeLeaseFence(dag.dag_id);
    if (!fence) throw Object.assign(new Error("Dispatch abandonment requires the active DAG lease."), { code: "agent_dag_lease_fenced" });
    if (reservationId) {
      const abandoned = abandonAgentDagBudgetReservation({
        workspaceId: dag.workspace_id, dagId: dag.dag_id, reservationId, ownerId: host.ownerId,
        leaseId: fence.lease_id, fencingToken: fence.fencing_token,
      });
      if (!abandoned || abandoned.status !== "released") throw Object.assign(new Error("Ambiguous dispatch could not be abandoned."), { code: "agent_dag_dispatch_abandon_failed" });
    }
    const generation = Number(node.metadata.execution_generation || 0);
    const abandonedRunIds: string[] = [];
    if (!reservationId) {
      for (const run of listAgentRuns(dag.workspace_id).filter((candidate) =>
        candidate.workflow_run_id === dag.dag_id &&
        candidate.node_run_id === node.node_id &&
        Number(candidate.metadata.execution_generation || 0) === generation &&
        ["queued", "running", "waiting_human"].includes(candidate.status),
      )) {
        run.status = "cancelled";
        run.finished_at = nowIso();
        run.error_code = "agent_dag_dispatch_receipt_abandoned";
        run.error_message = "The user explicitly abandoned this historical dispatch without a durable reservation receipt.";
        run.metadata = { ...run.metadata, dispatch_receipt_abandoned_at: run.finished_at, dispatch_receipt_abandoned_by: "user" };
        saveAgentRun(run, { recovery: true });
        abandonedRunIds.push(run.agent_run_id);
      }
    }
    const { dispatch_receipt_gate_id: _gateId, dispatch_reservation_id: _reservationId, ...metadata } = node.metadata;
    node.status = "queued";
    node.metadata = { ...metadata, next_execution_origin: "replay", recovery_reason: reservationId ? "human_abandoned_ambiguous_dispatch" : "human_abandoned_historical_dispatch" };
    if (task) { task.status = "queued"; task.assigned_agent_run_id = null; saveAgentTask(task, { recovery: true }); }
    appendDagNodeEvent({ dag, node, type: "node.dispatch_receipt_abandoned", payload: { reservation_id: reservationId, execution_generation: generation, abandoned_run_ids: abandonedRunIds, recovery: reservationId ? "human_abandoned_ambiguous_dispatch" : "human_abandoned_historical_dispatch" }, idempotencySuffix: reservationId || `historical:${generation}` });
    host.saveDag(dag, { recovery: true });
  }
  for (const node of dag.nodes.filter((candidate) => candidate.status === "blocked" && (
    candidate.kind === "human_gate" ||
    typeof candidate.metadata.rework_gate_id === "string" ||
    typeof candidate.metadata.loop_limit_gate_id === "string" ||
    typeof candidate.metadata.completion_limit_gate_id === "string"
  ))) {
    const gate = gates.find((candidate) =>
      candidate.gate_id === (node.metadata.rework_gate_id || node.metadata.loop_limit_gate_id || node.metadata.completion_limit_gate_id || node.metadata.gate_id),
    );
    if (!gate || gate.status === "pending") continue;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if ((gate.status === "submitted" || gate.status === "approved") && gate.response?.decision === "continue" &&
      (gate.gate_id === node.metadata.rework_gate_id || gate.gate_id === node.metadata.loop_limit_gate_id ||
        gate.gate_id === node.metadata.completion_limit_gate_id)) {
      host.recoverFailedParentSession(dag, "agent_dag_gate_continue_requested");
    }
    if (gate.gate_id === node.metadata.rework_gate_id) {
      runJsonStorageTransaction(() => {
        if (gate.status === "rejected" || gate.response?.decision === "stop") {
          node.status = "failed";
          node.metadata = { ...node.metadata, error_code: "business_rework_stopped" };
          if (task) { task.status = "failed"; saveAgentTask(task, { recovery: true }); }
        } else if (node.rework && node.metadata.rework_gate_reason === "invalid_targets") {
          node.status = "queued";
          node.metadata = { ...node.metadata, next_execution_origin: "revision", rework_processed_trigger: node.metadata.completed_result_id || node.metadata.gate_id,
            completed_result_id: null, completion_attempts: 0, rework_gate_id: null };
          if (task) {
            task.status = "queued";
            task.assigned_agent_run_id = null;
            task.context = { ...task.context, review_feedback: { ...task.context.review_feedback as Record<string, unknown>,
              correction: "The previous revision targets were missing or unauthorized. Select only declared allowed_target_node_ids or approve the current result." } };
            saveAgentTask(task, { recovery: true });
          }
        } else if (node.rework) {
          node.metadata.rework_round_extensions = Number(node.metadata.rework_round_extensions || 0) + 1;
          node.status = "completed";
          delete node.metadata.rework_gate_id;
          if (task) { task.status = "completed"; saveAgentTask(task, { recovery: true }); }
        }
        host.saveDag(dag, { recovery: true });
      });
      continue;
    }
    const loopConfig = controlledLoopConfig(node);
    const completionLimitGateId = typeof node.metadata.completion_limit_gate_id === "string"
      ? node.metadata.completion_limit_gate_id
      : null;
    if (completionLimitGateId && gate.gate_id === completionLimitGateId) {
      const response = gate.response || {};
      const decision = gate.status === "rejected" ? "stop" : typeof response.decision === "string" ? response.decision : "continue";
      const completedAttempts = Math.max(1, Number(node.metadata.completion_attempts || 1));
      if (task && node.metadata.completion_limit_reason === "upstream_research_coverage_gap") {
        if (decision === "proceed_with_gaps") {
          runJsonStorageTransaction(() => {
            node.status = "queued";
            node.metadata = {
              ...node.metadata,
              upstream_coverage_gate_accepted: true,
              completion_limit_gate_id: null,
              completion_limit_reason: null,
            };
            task.status = "queued";
            saveAgentTask(task, { recovery: true });
            appendDagNodeEvent({
              dag,
              node,
              type: "loop.decision.applied",
              payload: { gate_id: gate.gate_id, decision: "proceed_with_gaps" },
              idempotencySuffix: gate.gate_id,
            });
            host.saveDag(dag, { recovery: true });
          });
          continue;
        }
        if (decision === "retry_gaps" || decision === "continue") {
          runJsonStorageTransaction(() => {
            const feedback = typeof response.feedback === "string" ? response.feedback.trim() : "";
            const retryAt = nowIso();
            const coverage = assessUpstreamResearchCoverage(dag, node);
            const retryDependencies = coverage.zero_coverage_nodes.length
              ? coverage.zero_coverage_nodes
              : coverage.incomplete_nodes;
            const targets = new Set<string>();
            for (const dependency of retryDependencies) {
              const researchTask = getAgentTask(dag.workspace_id, dependency.task_id);
              if (!researchTask || researchTask.status !== "completed") continue;
              targets.add(dependency.node_id);
              dependency.status = "queued";
              dependency.metadata = {
                ...dependency.metadata,
                completion_partial_accepted: false,
                loop_partial_accepted: false,
                completed_result_id: null,
                next_execution_origin: "revision",
                retried_at: retryAt,
                completion_no_progress_count: 0,
                completion_last_progress_key: null,
                completion_runtime_consumed_seconds: 0,
                completion_resume_run_id: researchTask.assigned_agent_run_id,
              };
              researchTask.status = "queued";
              researchTask.assigned_agent_run_id = null;
              if (feedback) {
                researchTask.context.pending_followups = [
                  ...(Array.isArray(researchTask.context.pending_followups) ? researchTask.context.pending_followups : []),
                  { instruction: feedback, idempotency_key: `upstream-coverage:${gate.gate_id}`, received_at: retryAt },
                ];
              }
              saveAgentTask(researchTask, { recovery: true });
            }
            invalidateDependencyResultBindingsForRevision(dag, targets, retryAt);
            node.status = "queued";
            node.metadata = {
              ...node.metadata,
              completion_limit_gate_id: null,
              completion_limit_reason: null,
              upstream_coverage_gate_accepted: false,
            };
            task.status = "queued";
            saveAgentTask(task, { recovery: true });
            appendDagNodeEvent({
              dag,
              node,
              type: "loop.decision.applied",
              payload: { gate_id: gate.gate_id, decision: "retry_gaps", research_node_ids: [...targets] },
              idempotencySuffix: gate.gate_id,
            });
            host.saveDag(dag, { recovery: true });
          });
          continue;
        }
      }
      if (decision === "continue") {
        if (task && node.metadata.completion_limit_reason === "unverified_upstream_research") {
          runJsonStorageTransaction(() => {
            const feedback = typeof response.feedback === "string" ? response.feedback.trim() : "";
            const retryAt = nowIso();
            const targets = new Set<string>();
            for (const dependency of upstreamEvidenceGaps(dag, node).unverified) {
              const researchTask = getAgentTask(dag.workspace_id, dependency.task_id);
              if (!researchTask || researchTask.status !== "completed") continue;
              targets.add(dependency.node_id);
              dependency.status = "queued";
              dependency.metadata = { ...dependency.metadata, completion_partial_accepted: false, loop_partial_accepted: false,
                completed_result_id: null, next_execution_origin: "revision", retried_at: retryAt, completion_no_progress_count: 0,
                completion_last_progress_key: null, completion_runtime_consumed_seconds: 0,
                completion_resume_run_id: researchTask.assigned_agent_run_id };
              researchTask.status = "queued";
              researchTask.assigned_agent_run_id = null;
              if (feedback) researchTask.context.pending_followups = [
                ...(Array.isArray(researchTask.context.pending_followups) ? researchTask.context.pending_followups : []),
                { instruction: feedback, idempotency_key: `upstream-research:${gate.gate_id}`, received_at: retryAt },
              ];
              saveAgentTask(researchTask, { recovery: true });
            }
            invalidateDependencyResultBindingsForRevision(dag, targets, retryAt);
            node.status = "queued";
            node.metadata = { ...node.metadata, completion_limit_gate_id: null, completion_limit_reason: null };
            task.status = "queued";
            saveAgentTask(task, { recovery: true });
            appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, research_node_ids: [...targets] }, idempotencySuffix: gate.gate_id });
            host.saveDag(dag, { recovery: true });
          });
          continue;
        }
        // A web research step that was started without web tools (for
        // example a plan approved with an empty tool list) gets its Agent's
        // own web tools back when the user asks to retry it (docs/146 U-23).
        const restoredWebTools = task && webEvidenceStepWithoutWebTools(dag, task, node) ? agentWebTools(task) : [];
        if (task && restoredWebTools.length) {
          task.permission_ceiling = {
            ...task.permission_ceiling,
            allowed_tools: [...new Set([...task.permission_ceiling.allowed_tools, ...restoredWebTools])],
          };
        }
        if (task) restoreFilteredTaskArtifactTools(dag, task, node);
        const requestedLimit = Number(response.max_completion_attempts);
        const nextLimit = Number.isInteger(requestedLimit) && requestedLimit > completedAttempts
          ? Math.min(24, requestedLimit)
          : Math.min(24, completedAttempts + 4);
        const { completion_limit_gate_id: _completionGateId, ...metadata } = node.metadata;
        node.status = "queued";
        node.metadata = {
          ...metadata,
          max_completion_attempts: nextLimit,
          completion_resume_run_id: task?.assigned_agent_run_id || node.metadata.completion_resume_run_id || null,
          retried_at: nowIso(),
          next_execution_origin: "revision",
          // The human explicitly asked to keep going; clear the no-progress
          // streak so the agent gets a fresh attempt before it stops again.
          completion_no_progress_count: 0,
          completion_last_progress_key: null,
          // A human retry after a model-service outage gets the automatic
          // retries again.
          transport_interruption_count: 0,
          completion_runtime_consumed_seconds: 0,
        };
        if (task) {
          task.status = "queued";
          if (node.metadata.completion_limit_reason === "tool_budget") {
            const requestedRounds = Number(response.max_tool_rounds);
            task.budget.max_tool_rounds = Number.isInteger(requestedRounds) && requestedRounds > task.budget.max_tool_rounds
              ? requestedRounds : task.budget.max_tool_rounds + 4;
            node.metadata.tool_budget_resume_run_id = task.assigned_agent_run_id;
          }
          task.assigned_agent_run_id = null;
          task.context = { ...task.context, max_completion_attempts: nextLimit, completion_limit_decision: { decision, gate_id: gate.gate_id, response } };
          // A retry may supply a new source or corrected input. Deliver it
          // through the same durable instruction queue as explicit follow-ups.
          const feedback = typeof response.feedback === "string" ? response.feedback.trim() : "";
          const instructionKey = `completion-gate:${gate.gate_id}`;
          if (feedback && !pendingAgentTaskInstructions(task).some(item => item.idempotency_key === instructionKey)) {
            task.context.pending_followups = [
              ...(Array.isArray(task.context.pending_followups) ? task.context.pending_followups : []),
              { instruction: feedback, idempotency_key: instructionKey, received_at: nowIso() },
            ];
          }
          saveAgentTask(task, { recovery: true });
        }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, next_attempt: completedAttempts + 1, max_completion_attempts: nextLimit, ...(restoredWebTools.length ? { restored_tools: restoredWebTools } : {}) }, idempotencySuffix: gate.gate_id });
        host.saveDag(dag, { recovery: true });
        continue;
      }
      if (decision === "accept_partial") {
        const acceptedResultId = typeof node.metadata.completion_decision_result_id === "string"
          ? node.metadata.completion_decision_result_id
          : null;
        const acceptedResultGeneration = Number(node.metadata.completion_decision_execution_generation || 0);
        const acceptedResult = acceptedResultId
          ? listAgentResults(task?.task_id || "").find((result) => {
            if (result.result_id !== acceptedResultId || !task) return false;
            const run = listAgentRuns(dag.workspace_id).find((candidate) => candidate.agent_run_id === result.agent_run_id);
            return run?.node_run_id === node.node_id
              && Number(run.metadata.execution_generation || 0) === acceptedResultGeneration;
          })
          : null;
        if (!acceptedResult) {
          throw Object.assign(new Error("The completion gate's partial result is unavailable."), {
            code: "agent_completion_result_unavailable",
          });
        }
        runJsonStorageTransaction(() => {
          const acceptedPartialResult = materializeAcceptedPartialResult({
            dag,
            node,
            task: task!,
            source: acceptedResult,
            gateId: gate.gate_id,
            reason: "completion_contract",
          });
          const { completion_limit_gate_id: _gateId, ...metadata } = node.metadata;
          node.status = "completed";
          node.metadata = {
            ...metadata,
            completion_partial_accepted: true,
            completion_decision_gate_id: gate.gate_id,
            completed_result_id: acceptedPartialResult.result_id,
            completion_partial_source_result_id: acceptedResult.result_id,
          };
          if (task) { task.status = "completed"; saveAgentTask(task); }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, attempt: completedAttempts }, idempotencySuffix: gate.gate_id });
          appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, partial: true }, idempotencySuffix: gate.gate_id });
          host.saveDag(dag, { recovery: true });
        });
        continue;
      }
      runJsonStorageTransaction(() => {
        const { completion_limit_gate_id: _gateId, ...metadata } = node.metadata;
        node.status = "failed";
        node.metadata = { ...metadata, completion_stopped: true, completion_decision_gate_id: gate.gate_id, error_code: "agent_task_incomplete_stopped" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision: "stop", attempt: completedAttempts }, idempotencySuffix: gate.gate_id });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "agent_task_incomplete_stopped" }, idempotencySuffix: gate.gate_id });
        host.saveDag(dag, { recovery: true });
      });
      continue;
    }
    if (loopConfig && node.metadata.loop_limit_gate_id === gate.gate_id) {
      const response = gate.response || {};
      const decision = gate.status === "rejected" ? "stop" : typeof response.decision === "string" ? response.decision : "continue";
      const loopState = controlledLoopState(node);
      if (decision === "continue") {
        node.loop = extendControlledLoopBudget(loopConfig, loopState, response);
        node.status = "queued";
        const { loop_limit_gate_id: _gateId, ...metadata } = node.metadata;
        node.metadata = {
          ...metadata,
          next_execution_origin: "revision",
          controlled_loop: { ...loopState, limit_reason: null },
        };
        if (task) {
          task.status = "queued";
          task.assigned_agent_run_id = null;
          task.context = { ...task.context, controlled_loop_decision: { decision, gate_id: gate.gate_id, response } };
          saveAgentTask(task, { recovery: true });
        }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, next_iteration: loopState.iteration + 1, loop: node.loop }, idempotencySuffix: gate.gate_id });
        host.saveDag(dag, { recovery: true });
        continue;
      }
      if (decision === "accept_partial") {
        const acceptedResultId = typeof node.metadata.loop_decision_result_id === "string"
          ? node.metadata.loop_decision_result_id
          : null;
        const acceptedResultGeneration = Number(node.metadata.loop_decision_execution_generation || 0);
        const acceptedResult = acceptedResultId
          ? listAgentResults(task?.task_id || "").find((result) => {
            if (result.result_id !== acceptedResultId || !task) return false;
            const run = listAgentRuns(dag.workspace_id).find((candidate) => candidate.agent_run_id === result.agent_run_id);
            return run?.node_run_id === node.node_id
              && Number(run.metadata.execution_generation || 0) === acceptedResultGeneration;
          })
          : null;
        if (!acceptedResult) {
          throw Object.assign(new Error("The loop gate's partial result is unavailable."), {
            code: "agent_loop_result_unavailable",
          });
        }
        runJsonStorageTransaction(() => {
          const acceptedPartialResult = materializeAcceptedPartialResult({
            dag,
            node,
            task: task!,
            source: acceptedResult,
            gateId: gate.gate_id,
            reason: "loop_limit",
          });
          const { loop_limit_gate_id: _gateId, ...metadata } = node.metadata;
          node.status = "completed";
          node.metadata = {
            ...metadata,
            loop_partial_accepted: true,
            loop_decision_gate_id: gate.gate_id,
            completed_result_id: acceptedPartialResult.result_id,
            loop_partial_source_result_id: acceptedResult.result_id,
          };
          if (task) { task.status = "completed"; saveAgentTask(task); }
          appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision, iteration: loopState.iteration }, idempotencySuffix: gate.gate_id });
          appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, partial: true }, idempotencySuffix: gate.gate_id });
          host.saveDag(dag, { recovery: true });
        });
        continue;
      }
      runJsonStorageTransaction(() => {
        const { loop_limit_gate_id: _gateId, ...metadata } = node.metadata;
        node.status = "failed";
        node.metadata = { ...metadata, loop_stopped: true, loop_decision_gate_id: gate.gate_id, error_code: "controlled_loop_stopped" };
        if (task) { task.status = "failed"; saveAgentTask(task); }
        appendDagNodeEvent({ dag, node, type: "loop.decision.applied", payload: { gate_id: gate.gate_id, decision: "stop", iteration: loopState.iteration }, idempotencySuffix: gate.gate_id });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { gate_id: gate.gate_id, error_code: "controlled_loop_stopped" }, idempotencySuffix: gate.gate_id });
        host.saveDag(dag, { recovery: true });
      });
      continue;
    }
    if (gate.status === "approved" || gate.status === "submitted") {
      runJsonStorageTransaction(() => {
        node.status = "completed";
        node.metadata = { ...node.metadata, gate_id: gate.gate_id, gate_status: gate.status, gate_response: gate.response || {} };
        if (task) { task.status = "completed"; saveAgentTask(task); }
        const gateResponse = {
          ...(gate.response || {}),
          ...(gate.status === "approved" && gate.response?.approved === undefined ? { approved: true } : {}),
          ...(gate.gate_type === "approval" ? { decision: "approved" } : {}),
        };
        captureDagNodeEvidence({ dag, node, kind: "output", value: gateResponse });
        assignAtPath(dag.state, `gates.${node.node_id}`, gateResponse);
        assignAtPath(dag.state, `nodes.${node.node_id}.output`, gateResponse);
        const definitionNodeId = runtimeNodeDefinitionIdentity(node).definition_node_id;
        if (definitionNodeId && stateSchemaAllowsTopLevelAlias(dag, definitionNodeId)) {
          assignAtPath(dag.state, definitionNodeId, gateResponse);
        }
        projectNodeStateOutput(dag, node, gateResponse);
        dag.state_revision += 1;
        materializeHumanGateResult(dag, node);
        appendDagNodeEvent({ dag, node, type: "node.completed", payload: { gate_id: gate.gate_id, gate_status: gate.status } });
        host.saveDag(dag, { recovery: true });
      });
      if (task) {
        await host.emitNodeActivity(dag, node, task, {
          agentRunId: null,
          childSessionId: null,
          status: "completed",
          summary: typeof gate.response?.summary === "string" && gate.response.summary.trim()
            ? gate.response.summary
            : "Human Gate approved; workflow resumed.",
        });
      }
    } else if (gate.status === "rejected") {
      runJsonStorageTransaction(() => {
        node.status = node.rework ? "completed" : "failed";
        const gateResponse = {
          ...(gate.response || {}),
          approved: false,
          decision: "rejected",
          ...(node.rework ? {} : { error_code: "human_gate_rejected" }),
        };
        node.metadata = { ...node.metadata, gate_id: gate.gate_id, gate_status: gate.status, gate_response: gateResponse };
        if (task) { task.status = node.status; saveAgentTask(task); }
        captureDagNodeEvidence({ dag, node, kind: "output", value: gateResponse });
        assignAtPath(dag.state, `gates.${node.node_id}`, gateResponse);
        assignAtPath(dag.state, `nodes.${node.node_id}.output`, gateResponse);
        const definitionNodeId = runtimeNodeDefinitionIdentity(node).definition_node_id;
        if (definitionNodeId && stateSchemaAllowsTopLevelAlias(dag, definitionNodeId)) {
          assignAtPath(dag.state, definitionNodeId, gateResponse);
        }
        projectNodeStateOutput(dag, node, gateResponse);
        dag.state_revision += 1;
        appendDagNodeEvent({ dag, node, type: node.rework ? "node.completed" : "node.failed", payload: { gate_id: gate.gate_id, gate_status: gate.status, decision: "rejected", ...(node.rework ? {} : { error_code: "human_gate_rejected" }) } });
        host.saveDag(dag, { recovery: true });
      });
      if (task) {
        await host.emitNodeActivity(dag, node, task, {
          agentRunId: null,
          childSessionId: null,
          status: node.rework ? "completed" : "failed",
          summary: node.rework ? "Human requested changes; returning to the configured revision workflow." : "Human Gate rejected; workflow stopped at this node.",
        });
      }
    }
  }
}

