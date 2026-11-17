import { createHash } from "node:crypto";
import { humanInputContinuation } from "./human-input.js";
import { createAgentRuntimeBudget, RUNTIME_BUDGET_EXTEND_DEFAULT_SECONDS } from "./agent-runtime-budget.js";
import { humanReviewReworkPolicy } from "./human-review-service.js";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { ConversationStreamTurnResult } from "./app.js";
import { appendAgentMessage, assertAgentDagGraphAcyclic, assertAgentDagReworkPolicies, cancelAgentDag, createAgentDagGate, getAgentDag, getAgentDagGate, getAgentTask, invalidateDependencyResultBindingsForRevision, listAgentDagGates, listAgentResults, pauseAgentDag, reconcileInterruptedAgentDagNodes, recoverInterruptedAgentDags, resolveAgentDagGate, resumeAgentDag, saveAgentDag, saveAgentResult, saveAgentTask, retryAgentDag, verifyAgentTaskResult, type AgentDagBudgetExtension } from "./agent-orchestration-store.js";
import { createAgentRun, listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { getAgentFactory } from "./agent-factory.js";
import { listConversationActions } from "./conversation-action-store.js";
import { appendAgentRunEvent } from "./agent-run-event-store.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { workspaceScopesForSession, type ConversationDesktopCapabilityRequest } from "./conversation-tools.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { conversationWorkspaceSessionId } from "./conversation-coding-workspace.js";
import { createSession, getSession, saveSession } from "./session-store.js";
import { lifecycleEvent, traceFailure, withLifecycleSpan, withSessionLifecycleContext } from "./lifecycle-tracing.js";
import { getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import { withWorkflowRuntimeRelationalTransaction } from "./relational/workflow/primary-store.js";
import type { AgentDagNode, AgentDagRecord, AgentDependencyResultBundle, AgentReviewerVerdict, AgentRunRecord, AgentTaskRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { assertContractValue, normalizeContractSchema } from "./dag-state-contract.js";
import { inferExplicitWorkspaceFileDeliverables, requiredTextDownloadExtension } from "./agent-task-file-contract.js";
import { assertDelegationCapabilitySelection } from "./delegation-capabilities.js";
import { acquireAgentDagLease, assertAgentDagLeaseFence, DEFAULT_AGENT_DAG_LEASE_TTL_MS, releaseAgentDagLease, renewAgentDagLease, type AgentDagExecutionLease } from "./agent-dag-lease-store.js";
import { acquireWorkflowAuthorityClaim, assertWorkflowAuthorityClaimFence, releaseWorkflowAuthorityClaim, renewWorkflowAuthorityClaim, type WorkflowAuthorityClaim } from "./workflow-authority-store.js";
import { recordDagExecution, recordDagLeaseConflict, recordDagRecovery, recordDagRetry } from "./control-plane-metrics.js";
import { summarizeReasoningProgress } from "./reasoning-progress.js";
import { validateDependencyResultBinding } from "./dependency-result-content.js";
import { taskExecutionPurpose, taskOutputTokenBudget, taskToolRoundAllocation } from "./agent-task-execution-policy.js";
import { estimateAgentTaskCost, estimateAgentTaskTokenBudget, executionCostCalibrationProfile } from "./agent-execution-cost.js";
import { consumeAgentTaskInstructions, pendingAgentTaskInstructions, supersedeCoordinationSteering } from "./agent-task-instruction-store.js";
import { inheritedTaskSources, nodeExecutionContractPrompt, projectInheritedDependencyBundle, taskContextPrompt } from "./agent-task-context.js";
import { dependencySelectionSource } from "./agent-dependency-processing.js";
import { dependencySelections } from "./agent-dependency-contract.js";
import { isProviderTransportInterruption, taskBusinessProgressKey } from "./agent-task-progress.js";
import { artifactRecoveryContractDigest, canResumePreparedArtifact, preparedArtifactAction } from "./conversation-artifact-recovery.js";
import { commitAgentDagBudgetReservation, bindAgentDagBudgetReservation, enrichAgentDagBudgetDispatchBinding, abandonAgentDagBudgetReservation, dispatchAgentDagBudgetReservation, releaseAgentDagBudgetReservation, reconcileDispatchedAgentDagBudgetReservations, renewAgentDagBudgetReservations, reserveAgentDagBudget, type AgentDagDispatchBinding, type AgentDagBudgetReservation } from "./agent-dag-budget-store.js";
import { reviewerOutputContract } from "./agent-reviewer-contract.js";
import { computeFrontier } from "./agent-dag-frontier.js";
import { runtimeNodeDefinitionIdentity, runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import { assertAgentTurnDispatcherContract, assertAgentTurnDispatcherDagCapabilities, assertAgentTurnDispatcherExecutionBoundary, InProcessAgentTurnDispatcher, type AgentTurnExecutionBoundary, type AgentTurnDispatcher } from "./agent-turn-dispatcher.js";
import { TurnHandler, WRITE_TOOLS, WORKSPACE_AUTHORIZATION_GATE_CATEGORY, ARTIFACT_AUTHORIZATION_GATE_CATEGORY, WORKSPACE_RUNTIME_GATE_CATEGORY, PROVIDER_CONFIGURATION_GATE_CATEGORY, RUNTIME_BUDGET_GATE_CATEGORY, RUNTIME_BUDGET_ABORT_CODE, DISPATCH_RECEIPT_GATE_CATEGORY, COMPLETION_CONTRACT_GATE_CATEGORY, LOOP_LIMIT_GATE_CATEGORY, REVIEW_REJECTION_GATE_CATEGORY, TRANSPORT_RETRY_BACKOFF_SECONDS, WORKSPACE_AUTHORIZATION_ERROR_CODES, RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES, activeLeaseByDagId, activeAuthorityByDagId, activeControllerByDagId, MAX_RENEW_FAILURES, isManualPauseSignal, signalCode, abortAwareTurn, activeLeaseFence, repairAgentDagTerminalEvent, abortActiveDagTree, assertCurrentDagLease, assertCurrentWorkflowAuthority, resultText, assertChildTurnDidNotFail, updateSubAgentSessionLifecycle } from "./agent-dag-runtime-shared.js";
import { artifactReferences, workspaceFileArtifacts, allowedTools, restoreFilteredTaskArtifactTools, runtimeCapabilityPrompt, completionFeedbackPrompt, workspaceOwnerSessionIdForDag, workspaceWriteAuthorizedForDag, nodeNeedsWorkspaceAuthorization } from "./agent-dag-task-context.js";
import { pathParts, valueAtPath, assignAtPath, stateSchemaAllowsTopLevelAlias, projectNodeStateOutput, reconcileCompletedNodeState, evaluateCondition, routeDecisionForSource, persistResolvedRoutes, explicitRouteState, unmatchedRouteSources, retryNotBefore, isRetryableNodeFailure, classifyAgentDagExecutionFailure } from "./agent-dag-routing.js";
import { waitForChildTurnRelease, waitForRetryWindow, parseJsonObject, parseTerminalJsonObject, parseExpectedOutput, parseReviewerOutput, conversationActionsAcross, nodeExecutionSessionIds, nodeEvidenceRefs, assertExecutionEvidence, completionGateExplanation, completionRecoveryReason, citationOnlyCompletionIssue, completionRecoveryPrompt, agentWebTools, webEvidenceStepWithoutWebTools, taskFileInstructions, expectedTaskArtifacts, completionContextForAgentTask, completionAttemptLimit, completionNoProgressLimit, assessNodeCompletion, WorkspaceRecoveryEvidence, workspaceFailureForSession, workspaceRuntimeFailureForSession, latestWorkspaceRuntimeFailureForTask, executionEvidenceForSession } from "./agent-dag-completion.js";
import { resultBindingError, completedResultIdForPin, materializeAcceptedPartialResult, bindReviewerResults, reviewerEvidenceBundle, jsonByteLength, dependencyResultManifestBundle, materializeHumanGateResult, bindDependencyResults, reviewedTaskIds } from "./agent-dag-dependencies.js";
import { agentEvidenceMode, dagCompletionIssues } from "./agent-dag-acceptance.js";
import { appendDagNodeEvent, nodeExecutionInput, captureDagNodeEvidence, dependenciesSatisfied, dependenciesResolved, requiresAgentExecution, unsupportedDependencyReaderNodeIds, workerDependencyBundleValidationError } from "./agent-dag-scheduler.js";
import { ControlledLoopRuntimeState, controlledLoopConfig, controlledLoopState, loopUsage, AgentRunUsageProjection, usageCostStatus, projectedAgentRunUsage, reconcileAgentDagUsage, controlledLoopLimit, extendControlledLoopBudget } from "./agent-dag-usage-loop.js";
import { fanoutConfig, materializeAgentDagFanout, fanoutConcurrency, latestMainAgentRun, rootSessionIdForDag, workflowAuthorityKeyForDag } from "./agent-dag-fanout.js";
import { workspaceAuthorizationHoldApplies, ensureWorkspaceAuthorizationGate, ensureWorkspaceRuntimeGate, pauseNodeForRuntimeBudget, ensureProviderConfigurationGate, blockAmbiguousDispatches, ensureReviewRejectionGates, applyResolvedHumanGates } from "./agent-dag-gates.js";
import { pendingBusinessRework, applyBusinessRework, requeueRetryableFailures, requeueRejectedReviews } from "./agent-dag-recovery.js";
import { runOwnedDag } from "./agent-dag-dispatch-loop.js";
export { usableWebEvidence, supersededActiveAgentRuns, repairAgentDagTerminalEvent } from "./agent-dag-runtime-shared.js";
export { isProviderConfigurationBlock, classifyAgentDagExecutionFailure } from "./agent-dag-routing.js";
export { completionGateExplanation, semanticResultFailure, durableArtifactSatisfiesInterruptedCompletion, documentArtifactContractIssues, artifactValidationContractIssues, textArtifactContractIssues } from "./agent-dag-completion.js";
export { typedDependencyResult, MAX_DEPENDENCY_RESULT_BUNDLE_BYTES, limitDependencyResultBundle, dependencyResultBundle, dependencyResultManifestBundle } from "./agent-dag-dependencies.js";
export { workerDependencyBundleValidationError } from "./agent-dag-scheduler.js";
export { reconcileAgentDagUsage } from "./agent-dag-usage-loop.js";

const NARRATIVE_DELTA_FLUSH_MS = 300;
const NARRATIVE_DELTA_FLUSH_CHARS = 240;
const REASONING_DELTA_FLUSH_MS = 1_500;
const REASONING_DELTA_FLUSH_CHARS = 1_200;

export class AgentDagRunner {
  readonly running = new Set<string>();
  readonly wakeups = new Map<string, () => void>();
  readonly pendingWakeups = new Set<string>();
  readonly controllers = new Map<string, AbortController>();
  readonly taskControllers = new Map<string, AbortController>();
  readonly activeLeases = new Map<string, AgentDagExecutionLease>();
  readonly activeAuthorities = new Map<string, WorkflowAuthorityClaim>();
  readonly resumeAfterStop = new Set<string>();
  readonly ownerId: string;
  readonly leaseTtlMs: number;
  readonly turnDispatcher: AgentTurnDispatcher;
  saveDag(dag: AgentDagRecord, options: { recovery?: boolean; fork?: boolean } = {}): AgentDagRecord {
    const controller = this.controllers.get(dag.dag_id);
    // A pause checkpoint is authoritative.  A late completion/failure callback
    // from the aborted turn must never write its stale in-memory DAG over that
    // checkpoint (or over a quick subsequent resume).
    if (controller?.signal.aborted) {
      const persisted = getAgentDag(dag.workspace_id, dag.dag_id);
      if (persisted && (persisted.status === "paused" || persisted.status === "cancelled")) {
        Object.assign(dag, persisted);
        return persisted;
      }
    }
    const authority = this.activeAuthorities.get(dag.dag_id);
    if (authority && !assertWorkflowAuthorityClaimFence(authority)) {
      throw Object.assign(new Error("Workflow authority claim was lost."), {
        code: "agent_dag_authority_lost",
        recoverable: true,
      });
    }
    const lease = this.activeLeases.get(dag.dag_id);
    if (lease && !assertAgentDagLeaseFence(lease)) {
      throw Object.assign(new Error("Agent DAG execution lease was lost."), {
        code: "agent_dag_lease_lost",
        recoverable: true,
      });
    }
    const fence = lease ? { lease_id: lease.lease_id, fencing_token: lease.fencing_token } : undefined;
    const saved = saveAgentDag(dag, fence ? { ...options, fence } : options);
    dag.lease_fencing_token = saved.lease_fencing_token;
    return saved;
  }

  /**
   * Resume is deliberately fire-and-forget for the HTTP/control-action path,
   * but a rejected background promise is still an operational failure.  Keep
   * it observable rather than silently discarding lease, contract, or
   * provider errors.
   */
  reportBackgroundRunError(error: unknown, input: { workspaceId: string; dagId: string }): void {
    if (this.options.onError) {
      this.options.onError(error, input);
      return;
    }
    console.error(`Agent DAG background run failed for ${input.workspaceId}/${input.dagId}:`, error);
  }

  resumeInBackground(input: { workspaceId: string; dagId: string }): void {
    void this.run(input).catch((error) => this.reportBackgroundRunError(error, input));
  }

  constructor(readonly options: {
    turnHandler: TurnHandler;
    /** Optional execution boundary adapter; defaults to the in-process Control Plane adapter. */
    turnDispatcher?: AgentTurnDispatcher;
    /**
     * Production callers set this to prevent a missing Worker adapter from
     * silently selecting the in-process compatibility dispatcher.
     */
    requiredExecutionBoundary?: AgentTurnExecutionBoundary;
    onNodeCompleted?: (input: { sessionId: string; dagId: string; nodeId: string; summary: string; reviewerAccepted: boolean }) => void | Promise<void>;
    onNodeActivity?: (input: {
      parentSessionId: string;
      dagId: string;
      parentDagId: string | null;
      nodeId: string;
      taskId: string;
      agentRunId: string | null;
      childSessionId: string | null;
      status: "started" | "waiting_human" | "completed" | "failed" | "cancelled" | "incomplete";
      summary: string;
      agentName: string;
      role: string;
      model: string;
    }) => void | Promise<void>;
    onDagFinished?: (input: { workspaceId: string; sessionId: string; dagId: string; status: AgentDagRecord["status"] }) => void | Promise<void>;
    /**
     * Routes Desktop capability requests (e.g. workspace.authorize) raised by
     * background DAG turns to a connected My Mate Desktop. Session ids are
     * rewritten to the Workspace-owning Session before invocation.
     */
    desktopCapabilityHandler?: (request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>;
    /** Receives errors from asynchronous resume requests that callers cannot await. */
    onError?: (error: unknown, input: { workspaceId: string; dagId: string }) => void;
    ownerId?: string;
    leaseTtlMs?: number;
    /**
     * Waits (seconds) before each automatic retry after a model-service
     * interruption with no completed work; its length is the retry count.
     */
    transportRetryBackoffSeconds?: readonly number[];
  }) {
    this.turnDispatcher = options.turnDispatcher || new InProcessAgentTurnDispatcher(options.turnHandler);
    assertAgentTurnDispatcherContract(this.turnDispatcher);
    if (options.requiredExecutionBoundary) {
      assertAgentTurnDispatcherExecutionBoundary(
        this.turnDispatcher,
        options.requiredExecutionBoundary,
      );
      if (options.requiredExecutionBoundary === "runtime-worker") {
        assertAgentTurnDispatcherDagCapabilities(this.turnDispatcher);
      }
    }
    this.ownerId = options.ownerId || `agent-dag-runner:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
    this.leaseTtlMs = Math.max(100, options.leaseTtlMs || Number(process.env.MY_MATE_AGENT_DAG_LEASE_TTL_MS || DEFAULT_AGENT_DAG_LEASE_TTL_MS));
  }

  async emitNodeActivity(
    dag: AgentDagRecord,
    node: AgentDagNode,
    task: AgentTaskRecord,
    input: {
      agentRunId?: string | null;
      childSessionId?: string | null;
      status: "started" | "waiting_human" | "completed" | "failed" | "cancelled" | "incomplete";
      summary: string;
    },
  ): Promise<void> {
    try {
      await this.options.onNodeActivity?.({
        parentSessionId: rootSessionIdForDag(dag),
        dagId: dag.dag_id,
        parentDagId: dag.parent_dag_id,
        nodeId: node.node_id,
        taskId: task.task_id,
        agentRunId: input.agentRunId || null,
        childSessionId: input.childSessionId || null,
        status: input.status,
        summary: input.summary,
        agentName: task.binding_snapshot.agent_name,
        role: node.role,
        model: task.binding_snapshot.model,
      });
    } catch {
      // Activity projection is observational and must not change DAG execution.
    }
  }

  cancel(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    const cancelled = cancelAgentDag(input.workspaceId, input.dagId, input.reason, { fenceForDag: activeLeaseFence });
    abortActiveDagTree(input.workspaceId, input.dagId, input.reason);
    return cancelled;
  }

  interruptTask(input: { workspaceId: string; dagId: string; taskId: string; mode: "pause" | "cancel"; reason: string }): AgentDagRecord {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    const task = getAgentTask(input.workspaceId, input.taskId);
    const node = dag?.nodes.find((candidate) => candidate.task_id === input.taskId);
    if (!dag || !task || !node || task.dag_id !== dag.dag_id) throw Object.assign(new Error("Subagent task not found."), { code: "subagent_task_not_found" });
    if (["completed", "failed", "cancelled", "skipped"].includes(task.status)) return dag;
    if (node.metadata.subagent_control === input.mode) return dag;
    const code = input.mode === "cancel" ? "subagent_task_cancelled" : "subagent_task_paused";
    runJsonStorageTransaction(() => {
      task.status = input.mode === "cancel" ? "cancelled" : "blocked";
      node.status = task.status;
      node.metadata = { ...node.metadata, subagent_control: input.mode, subagent_control_reason: input.reason, subagent_control_at: nowIso() };
      saveAgentTask(task, { recovery: true });
      this.saveDag(dag, { recovery: true });
      appendAgentMessage({ workspaceId: input.workspaceId, dagId: dag.dag_id, taskId: task.task_id,
        messageType: input.mode === "cancel" ? "task.cancel" : "task.blocked", correlationId: task.task_id,
        idempotencyKey: `${code}:${task.task_id}:${node.metadata.execution_generation || 0}`,
        payload: { reason: input.reason, targeted: true }, artifactRefs: [] });
    });
    this.taskControllers.get(task.task_id)?.abort(Object.assign(new Error(input.reason), { code }));
    return dag;
  }

  resumeTask(input: { workspaceId: string; dagId: string; taskId: string; reason: string }): AgentDagRecord {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    const task = getAgentTask(input.workspaceId, input.taskId);
    const node = dag?.nodes.find((candidate) => candidate.task_id === input.taskId);
    if (!dag || !task || !node || task.dag_id !== dag.dag_id) throw Object.assign(new Error("Subagent task not found."), { code: "subagent_task_not_found" });
    if (listAgentDagGates(input.workspaceId, dag.dag_id).some((gate) => gate.node_id === node.node_id && gate.status === "pending")) {
      throw Object.assign(new Error("Resolve the task Human Gate before recovery."), { code: "subagent_waiting_human" });
    }
    if (task.status !== "failed" && !(task.status === "blocked" && node.metadata.subagent_control === "pause")) {
      throw Object.assign(new Error("This task cannot be resumed through a follow-up."), { code: "subagent_task_recovery_unavailable" });
    }
    runJsonStorageTransaction(() => {
      task.status = "queued";
      task.assigned_agent_run_id = null;
      node.status = "queued";
      node.metadata = { ...node.metadata, subagent_control: null, subagent_control_reason: input.reason, next_execution_origin: "revision", retry_not_before: null };
      const recoveryNodeIds = new Set([node.node_id]);
      let discovered = true;
      while (discovered) {
        discovered = false;
        for (const candidate of dag.nodes) {
          if (candidate.status !== "skipped" || candidate.metadata.skipped_reason !== "dependency_not_satisfied"
            || !candidate.depends_on.some((dependency) => recoveryNodeIds.has(dependency))) continue;
          const dependentTask = getAgentTask(input.workspaceId, candidate.task_id);
          if (!dependentTask) continue;
          candidate.status = "queued";
          const metadata = { ...candidate.metadata };
          delete metadata.skipped_reason;
          delete metadata.skipped_at;
          candidate.metadata = { ...metadata, next_execution_origin: "retry", recovered_downstream: true, retry_not_before: null };
          dependentTask.status = "queued";
          dependentTask.assigned_agent_run_id = null;
          saveAgentTask(dependentTask, { recovery: true });
          recoveryNodeIds.add(candidate.node_id);
          discovered = true;
        }
      }
      invalidateDependencyResultBindingsForRevision(dag, new Set([node.node_id]));
      if (dag.status === "failed" || dag.status === "waiting_human") dag.status = "ready";
      saveAgentTask(task, { recovery: true });
      this.saveDag(dag, { recovery: true });
    });
    return dag;
  }

  pause(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    const dag = pauseAgentDag(input.workspaceId, input.dagId, input.reason, { fence: activeLeaseFence(input.dagId) });
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: dag.state_revision,
      type: "run.paused",
      payload: { reason: input.reason, resumable: true },
      idempotencyKey: `run.paused:${dag.revision}`,
      fence: activeLeaseFence(dag.dag_id),
    });
    this.controllers.get(input.dagId)?.abort(Object.assign(new Error(input.reason), {
      code: "agent_dag_manual_pause",
    }));
    return dag;
  }

  resume(input: { workspaceId: string; dagId: string; reason: string; budgetExtension?: AgentDagBudgetExtension }): AgentDagRecord {
    const dag = resumeAgentDag(input.workspaceId, input.dagId, input.reason, input.budgetExtension);
    appendAgentDagEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: dag.dag_id,
      stateRevision: dag.state_revision,
      type: "run.resumed",
      payload: { reason: input.reason },
      idempotencyKey: `run.resumed:${dag.revision}`,
    });
    if (this.running.has(input.dagId)) {
      this.resumeAfterStop.add(input.dagId);
    } else {
      this.resumeInBackground({ workspaceId: input.workspaceId, dagId: input.dagId });
    }
    return dag;
  }

  retry(input: { workspaceId: string; dagId: string; reason: string }): AgentDagRecord {
    return runJsonStorageTransaction(() => {
      const dag = retryAgentDag(input.workspaceId, input.dagId, input.reason);
      this.recoverFailedParentSession(dag, "agent_dag_retry_requested");
      return dag;
    });
  }

  recoverFailedParentSession(dag: AgentDagRecord, intent: string): void {
    runJsonStorageTransaction(() => {
      const session = getSession(dag.session_id);
      if (session?.status === "failed" && !session.archived && session.workspace_id === dag.workspace_id &&
        session.metadata?.latest_agent_dag_id === dag.dag_id) {
        // Reopen only at this explicit user recovery boundary; callbacks stay strict.
        session.status = "draft";
        session.metadata = { ...session.metadata, latest_orchestrator_intent: intent, pending_decision: null };
        session.updated_at = nowIso();
        saveSession(session, { recovery: true });
        session.status = "running";
        saveSession(session);
      }
    });
  }

  async run(input: { workspaceId: string; dagId: string }): Promise<Record<string, unknown>> {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    const session = dag ? getSession(dag.session_id) : null;
    return session ? withSessionLifecycleContext(session, () => this.runTraced(input)) : this.runTraced(input);
  }

  private async runTraced(input: { workspaceId: string; dagId: string }): Promise<Record<string, unknown>> {
    const dag = getAgentDag(input.workspaceId, input.dagId);
    if (!dag) throw Object.assign(new Error("Agent DAG not found."), { code: "agent_dag_not_found" });
    if (this.running.has(dag.dag_id)) {
      this.pendingWakeups.add(dag.dag_id);
      this.wakeups.get(dag.dag_id)?.();
      return { ok: true, dag_id: dag.dag_id, status: dag.status, already_running: true, wakeup_requested: true };
    }
    if (["completed", "failed", "cancelled"].includes(dag.status)) {
      return repairAgentDagTerminalEvent({ ...input, ownerId: this.ownerId, leaseTtlMs: this.leaseTtlMs });
    }
    if (dag.status === "paused") return { ok: true, dag_id: dag.dag_id, status: dag.status, paused: true };
    const lease = acquireAgentDagLease({ workspaceId: input.workspaceId, dagId: input.dagId, ownerId: this.ownerId, ttlMs: this.leaseTtlMs });
    if (!lease) {
      recordDagLeaseConflict();
      return { ok: true, dag_id: dag.dag_id, status: "running", already_running: true, lease_held: true };
    }
    const authority = acquireWorkflowAuthorityClaim({
      workspaceId: input.workspaceId,
      workflowKey: workflowAuthorityKeyForDag(dag),
      authority: "agent-dag-orchestrator",
      targetId: dag.dag_id,
      ownerId: this.ownerId,
      ttlMs: this.leaseTtlMs,
    });
    if (!authority) {
      releaseAgentDagLease(lease);
      return { ok: true, dag_id: dag.dag_id, status: "running", already_running: true, authority_held: true };
    }
    const execute = () => runOwnedDag(this, input, dag, lease, authority);
    // Trace actual ownership, not unsuccessful lease/authority probes. Waiting
    // gates retain context for node spans without creating one span per poll.
    if (dag.status === "waiting_human") return execute();
    return withLifecycleSpan("my_mate.dag.execute", { "my_mate.dag_id": input.dagId, "my_mate.phase": "workflow" }, async span => {
      const result = await execute();
      span.setAttribute("my_mate.outcome", String(result.status || "unknown"));
      if (result.status === "failed") traceFailure(span, { code: "agent_dag_failed" });
      return result;
    });
  }

  async executeNode(dag: AgentDagRecord, node: AgentDagNode, dagSignal: AbortSignal, dagDeadlineMs: number, budgetReservation?: AgentDagBudgetReservation | null, allocatedToolRounds?: number): Promise<void> {
    return withLifecycleSpan("my_mate.dag.node", { "my_mate.dag_id": dag.dag_id, "my_mate.node_id": node.node_id,
      "my_mate.attempt": Number(node.metadata.execution_generation || 0) + 1 }, span =>
      this.executeNodeTraced(dag, node, dagSignal, dagDeadlineMs, budgetReservation, allocatedToolRounds).then(() => {
        span.setAttribute("my_mate.outcome", node.status);
        if (node.status === "failed") traceFailure(span, { code: "agent_dag_node_failed" });
        lifecycleEvent("my_mate.node.finished", { "my_mate.outcome": node.status });
      }));
  }

  async executeNodeTraced(dag: AgentDagRecord, node: AgentDagNode, dagSignal: AbortSignal, dagDeadlineMs: number, budgetReservation?: AgentDagBudgetReservation | null, allocatedToolRounds?: number): Promise<void> {
    await yieldToEventLoop();
    if (dagSignal.aborted) throw dagSignal.reason;
    node = dag.nodes.find((candidate) => candidate.node_id === node.node_id) || node;
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task || task.status === "cancelled") return;
    const queuedAt = String(node.metadata.retry_scheduled_at || node.metadata.retried_at || task.created_at);
    lifecycleEvent("my_mate.node.dequeued", { "my_mate.queue_duration_ms": Math.max(0, Date.now() - Date.parse(queuedAt)) });
    const requestedOrigin = typeof node.metadata.next_execution_origin === "string" ? node.metadata.next_execution_origin : null;
    const executionOrigin: AgentRunRecord["execution_origin"] = requestedOrigin === "retry" || requestedOrigin === "revision" || requestedOrigin === "replay" || requestedOrigin === "fork"
      ? requestedOrigin
      : Number(node.metadata.execution_generation || 0) > 0 ? "retry" : "initial";
    // Revalidate immutable task-scoped capability pins on every attempt. Recovery
    // must fail closed if a Skill or plugin was replaced after the snapshot.
    try {
      assertDelegationCapabilitySelection(task.binding_snapshot, dag.workspace_id);
      if (node.role === "reviewer") bindReviewerResults(dag, node, reviewedTaskIds(task, dag, node));
      if (requiresAgentExecution(node) && node.depends_on.length && !task.binding_snapshot.tool_policy.denied_tools.includes("agent_dependency_result_read") &&
        this.turnDispatcher.capabilities.dependency_result_reader !== true && this.turnDispatcher.capabilities.dependency_result_inline !== true) {
        throw Object.assign(new Error(`Agent turn dispatcher ${this.turnDispatcher.kind} cannot read pinned dependency results.`), {
          code: "agent_dependency_result_reader_capability_unavailable",
          dispatcher_kind: this.turnDispatcher.kind,
          execution_boundary: this.turnDispatcher.executionBoundary,
        });
      }
      const { next_execution_origin: _nextExecutionOrigin, ...previousMetadata } = node.metadata;
      node.metadata = {
        ...previousMetadata,
        execution_generation: budgetReservation?.execution_generation ?? Number(node.metadata.execution_generation || 0) + 1,
        execution_origin: executionOrigin,
      };
      bindDependencyResults(dag, node);
      captureDagNodeEvidence({ dag, node, kind: "input", value: nodeExecutionInput(dag, node, task) });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const errorCode = typeof (error as { code?: unknown })?.code === "string"
        ? String((error as { code: string }).code)
        : "agent_node_admission_failed";
      if (dagSignal.aborted || ["agent_dag_lease_lost", "agent_dag_lease_fenced", "agent_dag_authority_lost"].includes(errorCode)) throw error;
      node.status = "failed";
      task.status = "failed";
      node.metadata = { ...node.metadata, error_code: errorCode, error_message: failure.message, failed_at: nowIso() };
      task.assigned_agent_run_id = null;
      captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: errorCode, message: failure.message } });
      saveAgentTask(task, { recovery: true });
      appendDagNodeEvent({ dag, node, type: "node.failed", payload: { error_code: errorCode, message: failure.message, preflight_validation: true } });
      this.saveDag(dag, { recovery: true });
      return;
    }
    const orchestrationEvent = appendDagNodeEvent({
      dag,
      node,
      type: "node.started",
      payload: { node_kind: node.kind, task_id: task.task_id, agent_id: task.binding_snapshot.agent_id, execution_origin: executionOrigin },
    });
    node.metadata = { ...node.metadata, orchestration_event_id: orchestrationEvent.event_id };
    if (node.kind === "human_gate") {
      const gate = runJsonStorageTransaction(() => {
        const createdGate = createAgentDagGate({ dag, node, task });
        node.status = "blocked";
        task.status = "blocked";
        node.metadata = { ...node.metadata, gate_id: createdGate.gate_id };
        saveAgentTask(task);
        this.saveDag(dag);
        return createdGate;
      });
      appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt } });
      await this.emitNodeActivity(dag, node, task, {
        status: "waiting_human",
        summary: gate.prompt,
      });
      return;
    }
    const parentRun = task.parent_task_id
      ? (() => { const parentTask = getAgentTask(dag.workspace_id, task.parent_task_id!); return parentTask?.assigned_agent_run_id ? listAgentRuns(dag.workspace_id).find((run) => run.agent_run_id === parentTask.assigned_agent_run_id) || null : null; })()
      : latestMainAgentRun(dag);
    if (!requiresAgentExecution(node)) {
      return runJsonStorageTransaction(() => {
      node.status = "running";
      task.status = "running";
      node.metadata = { ...node.metadata, control_started_at: nowIso() };
      saveAgentTask(task);
      this.saveDag(dag);
      let materialized: { itemCount: number; generatedNodeCount: number; branchCount: number } | null = null;
      try {
        const config = node.kind === "fanout" || node.kind === "foreach" ? fanoutConfig(node) : null;
        if (config) materialized = materializeAgentDagFanout({ dag, sourceNode: node, sourceTask: task, config });
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const errorCode = typeof (cause as { code?: unknown })?.code === "string"
          ? String((cause as { code: string }).code)
          : "agent_dag_fanout_materialization_failed";
        task.status = "failed";
        node.status = "failed";
        node.metadata = { ...node.metadata, error_code: errorCode, error_message: error.message, failed_at: nowIso() };
        captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: errorCode, message: error.message } });
        saveAgentTask(task);
        appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.failed", correlationId: task.task_id, idempotencyKey: `task.failed:${node.node_id}:fanout`, payload: { error_code: errorCode, message: error.message }, artifactRefs: [] });
        appendDagNodeEvent({ dag, node, type: "node.failed", payload: { error_code: errorCode, message: error.message } });
        this.saveDag(dag);
        return;
      }
      const output = node.kind === "condition" || node.kind === "branch"
        ? { passed: evaluateCondition(node.condition, dag.state, dag), evaluated_condition: node.condition }
        : node.kind === "combine" || node.kind === "join"
          ? { combined: true, dependency_count: node.depends_on.length }
          : node.kind === "fanout" || node.kind === "foreach"
            ? {
                fanout_ready: true,
                item_count: materialized?.itemCount ?? 0,
                generated_node_count: materialized?.generatedNodeCount ?? 0,
                branch_count: materialized?.branchCount ?? dag.nodes.filter((candidate) => candidate.depends_on.includes(node.node_id)).length,
              }
            : { finished: true };
      captureDagNodeEvidence({ dag, node, kind: "output", value: output });
      if (node.kind === "fanout" && materialized) {
        appendDagNodeEvent({ dag, node, type: "fanout.materialized", payload: materialized });
      }
      node.status = "completed";
      task.status = "completed";
      node.metadata = { ...node.metadata, control_completed_at: nowIso(), control_output: output };
      assignAtPath(dag.state, `nodes.${node.node_id}`, { output });
      projectNodeStateOutput(dag, node, output);
      dag.state_revision += 1;
      if (node.kind === "combine" || node.kind === "join") {
        const controlRun = createAgentRun({
          workspaceId: dag.workspace_id,
          kind: "workflow_node",
          bindingSnapshot: task.binding_snapshot,
          workflowRunId: dag.dag_id,
          nodeRunId: node.node_id,
          attempt: Number(node.metadata.execution_generation || 1),
          executionOrigin,
          metadata: {
            agent_task_id: task.task_id,
            dag_id: dag.dag_id,
            node_id: node.node_id,
            execution_generation: node.metadata.execution_generation,
            control_execution: true,
            control_node_kind: node.kind,
            provider_invocation: false,
            budgeted: false,
            execution_boundary: "control-plane-in-process",
          },
          parentAgentRunId: parentRun?.agent_run_id || null,
        });
        controlRun.status = "completed";
        controlRun.finished_at = nowIso();
        saveAgentRun(controlRun);
        const controlResult = saveAgentResult({
          task_id: task.task_id,
          agent_run_id: controlRun.agent_run_id,
          producer_node_id: node.node_id,
          producer_task_id: task.task_id,
          status: "completed",
          summary: `${node.kind} control step completed.`,
          output,
          artifact_refs: [],
          evidence_refs: nodeEvidenceRefs(dag, node),
          verification: { status: node.reviewer_node_id ? "unverified" : "verified", reviewer_agent_run_id: null, evidence: { control_output: true, upstream_agent_run_ids: node.depends_on.flatMap((dependencyId) => {
            const dependency = dag.nodes.find((candidate) => candidate.node_id === dependencyId);
            const resultId = dependency ? completedResultIdForPin(dependency) : null;
            const result = dependency && resultId ? listAgentResults(dependency.task_id).find((candidate) => candidate.result_id === resultId) || null : null;
            return result ? [result.agent_run_id] : [];
          }) } },
          error_code: null,
          state_revision: dag.state_revision,
        });
        node.metadata = { ...node.metadata, completed_result_id: controlResult.result_id };
      }
      saveAgentTask(task);
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.result", correlationId: task.task_id, idempotencyKey: `task.result:${node.node_id}:control`, payload: { summary: `${node.kind} control step completed.`, output }, artifactRefs: [] });
      appendDagNodeEvent({ dag, node, type: "node.completed", payload: { node_kind: node.kind } });
      this.saveDag(dag);
      return;
      });
    }
    node.status = "running";
    const { retry_not_before: _retryNotBefore, ...nodeMetadata } = node.metadata;
    node.metadata = { ...nodeMetadata, attempt_started_at: nowIso() };
    task.status = "running";
    const previousRuns = listAgentRuns(dag.workspace_id)
      .filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id)
      .sort((left, right) => right.attempt - left.attempt);
    const reattachRun = budgetReservation?.dispatch_binding
      ? previousRuns.find((run) => run.agent_run_id === budgetReservation.dispatch_binding!.agent_run_id &&
        run.session_id === budgetReservation.dispatch_binding!.child_session_id)
      : null;
    const explicitRetryRun = previousRuns.find((run) => {
      const checkpoint = run.session_id ? getLatestTaskCheckpoint(run.session_id, dag.workspace_id) : null;
      return (checkpoint?.status === "resumable" || (checkpoint?.status === "waiting_human" && ["waiting_approval", "completion_contract_incomplete"].includes(checkpoint.reason)))
        && Date.parse(String(node.metadata.retried_at || "")) >= Date.parse(checkpoint.updated_at);
    });
    const decisionIssues = Array.isArray(node.metadata.completion_contract_issues) ? node.metadata.completion_contract_issues.map(String) : [];
    const decisionResult = node.rework && decisionIssues.length && decisionIssues.every(issue => issue.startsWith("Business revision decision does not satisfy its contract:"))
      ? listAgentResults(task.task_id).find(result => result.result_id === node.metadata.completion_decision_result_id) : null;
    const recoveredDecisionRun = decisionResult ? previousRuns.find(run => {
      if (run.agent_run_id !== decisionResult.agent_run_id || !run.session_id) return false;
      const checkpoint = getLatestTaskCheckpoint(run.session_id, dag.workspace_id);
      if (checkpoint?.status !== "completed") return false;
      const assistant = listSessionMessages(run.session_id).find(message => message.message_id === checkpoint.source_assistant_message_id);
      const child = getSession(run.session_id);
      if (!assistant || !child || resultText({ session: child, assistantMessage: assistant }) !== decisionResult.summary) return false;
      const output = parseJsonObject(decisionResult.summary) || parseTerminalJsonObject(decisionResult.summary);
      if (!output) return false;
      try {
        assertContractValue(output, task.expected_output, "Business revision decision");
        return valueAtPath({ ...dag.state, ...output, output }, node.rework!.when.path) !== undefined;
      } catch { return false; }
    }) : undefined;
    const recoveryRun = reattachRun || previousRuns.find((run) => run.session_id && run.agent_run_id === node.metadata.human_input_resume_run_id) || previousRuns.find((run) => run.session_id && run.agent_run_id === node.metadata.tool_budget_resume_run_id) ||
      previousRuns.find((run) => run.session_id && run.agent_run_id === node.metadata.workspace_runtime_resume_run_id) || recoveredDecisionRun ||
      previousRuns.find((run) => run.session_id && run.agent_run_id === node.metadata.completion_resume_run_id) ||
      explicitRetryRun ||
      (previousRuns[0]?.error_code === "agent_dag_paused" ? previousRuns[0] : null) || (executionOrigin === "replay"
      ? previousRuns.find((run) => run.session_id && run.error_code === "agent_dag_lease_lost")
      : null);
    const ordinaryCompletion = !controlledLoopConfig(node);
    const completionContinuation = Boolean(recoveryRun && recoveryRun.agent_run_id === node.metadata.completion_resume_run_id);
    const toolBudgetContinuation = Boolean(recoveryRun && recoveryRun.agent_run_id === node.metadata.tool_budget_resume_run_id);
    const resumedToolRounds = ordinaryCompletion || toolBudgetContinuation
      ? Math.max(0, Number(node.metadata.tool_budget_consumed_rounds || 0)) : 0;
    const executionToolRoundLimit = Math.min(task.budget.max_tool_rounds,
      resumedToolRounds + (budgetReservation?.reserved.tool_rounds ?? allocatedToolRounds ?? task.budget.max_tool_rounds));
    const consumedRuntimeSeconds = ordinaryCompletion ? Math.max(0, Number(node.metadata.completion_runtime_consumed_seconds || 0)) : 0;
    const attempt = previousRuns.length + 1;
    const agentRun = runJsonStorageTransaction(() => {
        if (reattachRun) {
          reattachRun.status = "running";
          reattachRun.finished_at = null;
          reattachRun.error_code = null;
          reattachRun.error_message = null;
          task.assigned_agent_run_id = reattachRun.agent_run_id;
          saveAgentRun(reattachRun, { recovery: true });
          saveAgentTask(task, { recovery: true });
          this.saveDag(dag, { recovery: true });
          return reattachRun;
        }
        const createdRun = createAgentRun({ workspaceId: dag.workspace_id, kind: node.role === "reviewer" ? "review" : "delegation", bindingSnapshot: task.binding_snapshot, workflowRunId: dag.dag_id, nodeRunId: node.node_id, parentAgentRunId: parentRun?.agent_run_id || null, attempt, executionOrigin, metadata: { agent_task_id: task.task_id, dag_id: dag.dag_id, agent_dag_id: dag.dag_id, orchestration_event_id: orchestrationEvent.event_id, execution_origin: executionOrigin, execution_generation: node.metadata.execution_generation, depth: task.depth, node_id: node.node_id, node_name: node.name, agent_role: node.role, execution_purpose: taskExecutionPurpose(node), cost_calibration: executionCostCalibrationProfile({ node }), ...(taskExecutionPurpose(node) === "synthesis" ? { orchestration_phase: "reduce" } : {}), execution_boundary: this.turnDispatcher.executionBoundary, turn_dispatcher: this.turnDispatcher.kind, agent_turn_contract_version: this.turnDispatcher.contractVersion, turn_capabilities: this.turnDispatcher.capabilities } });
        task.assigned_agent_run_id = createdRun.agent_run_id;
        saveAgentTask(task);
        dag.budget_usage.agent_runs += 1;
        this.saveDag(dag);
        appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: "task.accepted", fromAgentRunId: createdRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `task.accepted:${createdRun.agent_run_id}`, payload: { node_id: node.node_id }, artifactRefs: [] });
        return createdRun;
    });
    const startedAt = Date.now();
    let usedToolRounds = 0;
    let usedTokens = 0;
    let usedEstimatedCostUsd = 0;
    let subAgentSessionId: string | null = null;
    let budgetDispatchBinding: AgentDagDispatchBinding | null = null;
    let ownershipLost = false;
    let workspaceRuntimeFailure: WorkspaceRecoveryEvidence | null = null;
    let deltaBuffer = "";
    let partialOutputText = "";
    let lastDeltaFlushAt = Date.now();
    let structuredProgressRecorded = false;
    let reasoningBuffer = "";
    let lastReasoningProgress = "";
    let lastReasoningFlushAt = Date.now();
    const nodeController = new AbortController();
    this.taskControllers.set(task.task_id, nodeController);
    const cancelNode = () => nodeController.abort(dagSignal.reason);
    dagSignal.addEventListener("abort", cancelNode, { once: true });
    const runtimeExtensionSeconds = Math.max(0, Number(node.metadata.runtime_budget_extend_seconds || 0));
    if (runtimeExtensionSeconds > 0) {
      const { runtime_budget_extend_seconds: _extension, ...withoutExtension } = node.metadata;
      node.metadata = withoutExtension;
    }
    const dispatchRuntimeSeconds = runtimeExtensionSeconds > 0
      ? runtimeExtensionSeconds
      : Math.max(0, task.budget.max_runtime_seconds - consumedRuntimeSeconds);
    const taskBudgetMs = Math.max(1, dispatchRuntimeSeconds * 1_000);
    const dagRemainingMs = dagDeadlineMs - Date.now();
    // The task budget pauses the node behind a Human Gate; the DAG deadline keeps its failure semantics.
    const taskBudgetBinds = taskBudgetMs <= dagRemainingMs;
    const nodeTimeoutMs = Math.max(1, Math.min(taskBudgetMs, dagRemainingMs));
    const runtimeBudget = createAgentRuntimeBudget({
      budgetSeconds: Math.max(1, dispatchRuntimeSeconds),
      hardDeadlineAtMs: Date.now() + nodeTimeoutMs,
    });
    const timeout = setTimeout(
      () => nodeController.abort(Object.assign(new Error("Agent Task or DAG runtime budget exceeded."), {
        code: taskBudgetBinds ? RUNTIME_BUDGET_ABORT_CODE : "agent_task_timeout",
      })),
      nodeTimeoutMs,
    );
    const recordRunEvent = (
      type: Parameters<typeof appendAgentRunEvent>[0]["type"],
      status: Parameters<typeof appendAgentRunEvent>[0]["status"],
      summary: string,
      payload: Record<string, unknown> = {},
      idempotencyKey: string | null = null,
    ) => appendAgentRunEvent({
      workspaceId: dag.workspace_id,
      dagId: dag.dag_id,
      nodeId: node.node_id,
      taskId: task.task_id,
      agentRunId: agentRun.agent_run_id,
      childSessionId: subAgentSessionId,
      orchestrationEventId: orchestrationEvent.event_id,
      type,
      status,
      summary,
      payload,
      idempotencyKey,
    });
    const flushNarrativeDelta = () => {
      const text = deltaBuffer;
      if (!text) return;
      deltaBuffer = "";
      lastDeltaFlushAt = Date.now();
      recordRunEvent("agent.message.delta", "running", "Agent response updated.", { text });
    };
    const flushReasoningDelta = () => {
      const text = reasoningBuffer;
      if (!text) return;
      reasoningBuffer = "";
      lastReasoningFlushAt = Date.now();
      const progress = summarizeReasoningProgress(text);
      if (progress && progress !== lastReasoningProgress) {
        recordRunEvent("agent.reasoning.delta", "running", progress, { progress });
        lastReasoningProgress = progress;
      }
    };
    try {
      const recoverySession = recoveryRun?.session_id ? getSession(recoveryRun.session_id) : null;
      getAgentFactory().fromBinding(task.binding_snapshot);
      if (recoveryRun && (!recoverySession || recoverySession.workspace_id !== dag.workspace_id ||
        recoverySession.metadata.agent_task_id !== task.task_id ||
        recoverySession.metadata.execution_boundary !== this.turnDispatcher.executionBoundary)) {
        throw Object.assign(new Error("The interrupted Agent child Session no longer matches its execution boundary."), {
          code: "agent_dag_recovery_context_mismatch",
        });
      }
      const session = recoverySession || createSession({ workspace_id: dag.workspace_id, title: `[Sub Agent] ${task.title}`, created_by: dag.created_by, autonomy_mode: task.permission_ceiling.autonomy_mode, provider_connection_id: task.binding_snapshot.provider_connection_id, model: task.binding_snapshot.model, agent_id: task.binding_snapshot.agent_id, agent_version: task.binding_snapshot.agent_version, agent_binding_mode: "pinned" });
      // A completed but incomplete turn needs a new correction message in the
      // same child conversation, not a replay of its old completed checkpoint.
      let recoveryCheckpoint = recoverySession ? getLatestTaskCheckpoint(session.session_id, dag.workspace_id) : null;
      const pauseCheckpoint = task.context.pause_checkpoint;
      const explicitPauseResume = Boolean(recoveryCheckpoint && pauseCheckpoint && typeof pauseCheckpoint === "object"
        && Date.parse(String((pauseCheckpoint as Record<string, unknown>).resumed_at || "")) >= Date.parse(recoveryCheckpoint.updated_at));
      const runtimeContinuation = recoveryRun?.agent_run_id === node.metadata.workspace_runtime_resume_run_id;
      if (recoveryCheckpoint?.status === "completed" && recoveryRun !== recoveredDecisionRun && (completionContinuation ||
        runtimeContinuation || toolBudgetContinuation)) recoveryCheckpoint = null;
      if (runtimeContinuation && recoveryCheckpoint?.status === "waiting_human") {
        recoveryCheckpoint = transitionTaskCheckpoint(recoveryCheckpoint, {
          status: "resumable", reason: "workspace_interrupted", detail: "The authorized DAG runtime recovery resumes the original child turn.",
        });
      }
      const explicitBlockedRetry = recoveryCheckpoint?.status === "waiting_human" && ["waiting_approval", "completion_contract_incomplete"].includes(recoveryCheckpoint.reason)
        && Date.parse(String(node.metadata.retried_at || "")) >= Date.parse(recoveryCheckpoint.updated_at);
      if (explicitBlockedRetry && recoveryCheckpoint) {
        // A node retry resumes the conversation, not the pending permission.
        // Tools must request and validate authorization again before writing.
        recoveryCheckpoint = transitionTaskCheckpoint(recoveryCheckpoint, {
          status: "resumable", reason: "manual_resume", autoResumeEligible: false,
          detail: "The user explicitly retried this DAG step; unresolved tool authorization is still required.",
        });
      }
      if (recoveryCheckpoint && ((recoveryCheckpoint.reason === "manual_interrupt" && recoveryRun?.error_code !== "agent_dag_paused") ||
        !["in_progress", "resumable", "completed"].includes(recoveryCheckpoint.status))) {
        throw Object.assign(new Error("The interrupted child checkpoint requires an explicit recovery decision."), {
          code: "agent_dag_recovery_requires_review",
        });
      }
      if (recoveryCheckpoint?.status === "in_progress") {
        recoveryCheckpoint = transitionTaskCheckpoint(recoveryCheckpoint, {
          status: "resumable", reason: "server_restart", detail: "The DAG supervisor reclaimed the interrupted child turn.",
        });
      }
      const recoveredAssistant = recoveryCheckpoint?.status === "completed"
        ? listSessionMessages(session.session_id).find((message) => message.message_id === recoveryCheckpoint!.source_assistant_message_id)
        : null;
      if (recoveryCheckpoint?.status === "completed" && !recoveredAssistant) {
        throw Object.assign(new Error("The completed child checkpoint is missing its durable result."), { code: "agent_dag_recovery_result_missing" });
      }
      subAgentSessionId = session.session_id;
      // Persist the child Session as soon as the Agent starts. The parent Task UI
      // must be able to open a running Agent conversation, not only a completed one.
      agentRun.session_id = subAgentSessionId;
      agentRun.metadata = { ...agentRun.metadata, child_session_id: subAgentSessionId };
      saveAgentRun(agentRun);
      session.hidden = true;
      session.hidden_at = nowIso();
      session.hidden_by = "agent-dag-runner";
      const dagOwnerSession = getSession(dag.session_id);
      const codingWorkspaceOwnerSessionId = typeof dagOwnerSession?.metadata?.coding_workspace_owner_session_id === "string"
        ? dagOwnerSession.metadata.coding_workspace_owner_session_id
        : dag.session_id;
      const executionPurpose = taskExecutionPurpose(node);
      session.metadata = { ...(session.metadata || {}), agent_binding_snapshot: task.binding_snapshot, parent_agent_run_id: agentRun.agent_run_id, parent_session_id: dag.session_id, agent_dag_id: dag.dag_id, agent_task_id: task.task_id, agent_task_role: node.role, parent_execution_purpose: executionPurpose, ...(executionPurpose === "synthesis" ? { orchestration_phase: "reduce" } : {}), orchestration_event_id: orchestrationEvent.event_id, subagent: true, hidden_from_task_list: true, delegation_depth: task.depth, coding_workspace_owner_session_id: codingWorkspaceOwnerSessionId, defer_workspace_finalization: true, execution_boundary: this.turnDispatcher.executionBoundary, turn_dispatcher: this.turnDispatcher.kind, agent_turn_contract_version: this.turnDispatcher.contractVersion, turn_capabilities: this.turnDispatcher.capabilities };
      saveSession(session);
      if (budgetReservation) {
        const dispatchBinding: AgentDagDispatchBinding = budgetReservation.dispatch_binding || {
          reservation_id: budgetReservation.reservation_id,
          agent_run_id: agentRun.agent_run_id,
          child_session_id: session.session_id,
          execution_generation: budgetReservation.execution_generation ?? Number(node.metadata.execution_generation),
          execution_boundary: this.turnDispatcher.executionBoundary,
          checkpoint_id: recoveryCheckpoint?.checkpoint_id || null,
          runtime_job_id: null,
          runtime_run_id: null,
          runtime_node_run_id: null,
          provider_request_key: createHash("sha256").update(`${dag.workspace_id}:${dag.dag_id}:${node.node_id}:${budgetReservation.execution_generation}:${agentRun.agent_run_id}`).digest("hex"),
        };
        if (dispatchBinding.agent_run_id !== agentRun.agent_run_id || dispatchBinding.child_session_id !== session.session_id ||
          dispatchBinding.execution_generation !== budgetReservation.execution_generation) {
          throw Object.assign(new Error("The recovered AgentRun no longer matches its accepted Runtime Worker binding."), { code: "agent_dag_recovery_dispatch_binding_mismatch" });
        }
        budgetDispatchBinding = dispatchBinding;
        agentRun.metadata = { ...agentRun.metadata, dispatch_binding: dispatchBinding };
        saveAgentRun(agentRun);
        const bound = bindAgentDagBudgetReservation({ reservationId: budgetReservation.reservation_id, ownerId: this.ownerId, binding: dispatchBinding });
        const dispatched = dispatchAgentDagBudgetReservation({ reservationId: budgetReservation.reservation_id, ownerId: this.ownerId });
        if (!bound || !dispatched || dispatched.status !== "reserved" || !dispatched.dispatched_at) {
          throw Object.assign(new Error("The durable AgentRun could not be bound to its budget reservation before dispatch."), { code: "agent_dag_budget_dispatch_failed" });
        }
      }
      updateSubAgentSessionLifecycle({
        sessionId: session.session_id,
        status: "running",
        objective: task.objective,
        taskStatus: task.status,
      });
      recordRunEvent(
        "task.assigned",
        "info",
        task.objective,
        { agent_name: task.binding_snapshot.agent_name, role: node.role },
        `task.assigned:${task.task_id}`,
      );
      recordRunEvent(
        "agent.started",
        "running",
        `${task.binding_snapshot.agent_name} started ${task.title}.`,
        { agent_name: task.binding_snapshot.agent_name, model: task.binding_snapshot.model, execution_boundary: this.turnDispatcher.executionBoundary, turn_dispatcher: this.turnDispatcher.kind, agent_turn_contract_version: this.turnDispatcher.contractVersion, turn_capabilities: this.turnDispatcher.capabilities },
        `agent.started:${agentRun.agent_run_id}`,
      );
      const initialProgressPhase = node.role === "reviewer"
        ? "reviewing_upstream_evidence"
        : task.context.review_feedback
          ? "applying_review_feedback"
          : node.depends_on.length
            ? "synthesizing_upstream_results"
            : "collecting_evidence";
      const initialProgressSummary = node.role === "reviewer"
        ? `Reviewing ${Math.max(1, reviewedTaskIds(task, dag, node).length)} upstream result${reviewedTaskIds(task, dag, node).length === 1 ? "" : "s"}.`
        : task.context.review_feedback
          ? "Applying the Reviewer's requested revisions."
          : node.depends_on.length
            ? `Synthesizing ${node.depends_on.length} upstream result${node.depends_on.length === 1 ? "" : "s"}.`
            : "Collecting evidence for the assigned result.";
      recordRunEvent(
        "agent.progress",
        "running",
        initialProgressSummary,
        { phase: initialProgressPhase, evidence_mode: agentEvidenceMode(node.metadata.evidence_mode) },
        `agent.progress:${initialProgressPhase}:${agentRun.agent_run_id}`,
      );
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: session.session_id,
        status: "started",
        summary: `${task.binding_snapshot.agent_name} started ${task.title}.`,
      });
      const stateInput = Object.fromEntries(Object.entries(node.state_input).map(([name, path]) => [name, valueAtPath(dag.state, runtimeNodeStatePath(dag, path))]));
      const missionInputs = isPlainObject(task.context.mission_inputs) ? task.context.mission_inputs : {};
      const inheritedSources = inheritedTaskSources(session, task.context.context_inheritance ?? node.metadata.context_inheritance, allowedTools(dag, task, node));
      const missionContext = taskContextPrompt(dag, task, stateInput, missionInputs, inheritedSources);
      const workspaceScopes = [...new Set(workspaceScopesForSession(session).map((scope) => JSON.stringify(scope)))].map((scope) => JSON.parse(scope));
      const nodeContract = nodeExecutionContractPrompt(dag, task) + (allowedTools(dag, task, node).some((tool) => WRITE_TOOLS.has(tool))
        ? `\n\nFrozen Workspace path permissions (all scopes must allow a path; deny takes precedence):\n${JSON.stringify(workspaceScopes)}\nConfiguration templates such as .env.example follow these same scopes; a frozen **/.env.* deny also blocks templates. Do not retry a denied path or claim it is authorized. Use an allowed non-secret template name such as env.example when no exact filename is required, otherwise request an explicit permission change. Do not place real credentials in templates.` : "");
      const stateContext = "";
      if (task.context.execution_context_snapshot && task.context.execution_context_inline !== true && !allowedTools(dag, task, node).includes("agent_task_context_read")) {
        throw Object.assign(new Error("Large task inputs require the scoped context reader."), { code: "agent_task_context_reader_unavailable" });
      }
      const dependencyBundle = node.role !== "reviewer" && node.depends_on.length
        ? dependencyResultManifestBundle(dag, node)
        : null;
      const dependencyBundleError = dependencyBundle && this.turnDispatcher.executionBoundary === "runtime-worker"
        ? workerDependencyBundleValidationError(dependencyBundle)
        : null;
      if (dependencyBundleError && this.turnDispatcher.capabilities.dependency_result_reader !== true) {
        throw Object.assign(
          new Error(`Runtime Worker cannot consume dependency input: ${dependencyBundleError}.`),
          { code: "agent_dependency_result_inline_invalid", reason: dependencyBundleError },
        );
      }
      const dependencyContext = dependencyBundle
        ? `\n\nDirect dependency manifest (durable Control Plane pins):\nThis is a source manifest, not a semantic summary. Every summary and typed_output body is available through agent_dependency_result_read using its result_id, field and content_digest. text_paths lists exact decoded string paths. Read complete source for semantic analysis; do not infer findings from the deterministic manifest description. A summary marked duplicate_of contains no additional findings: read its typed_output source once, not both representations. Pass a verified source_ref directly to text_file_create.parts for unchanged quotations instead of retyping long source.\n${JSON.stringify(
            projectInheritedDependencyBundle(dependencyBundle, inheritedSources),
          )}`
        : "";
      const effectiveOutputContract = node.role === "reviewer"
        ? reviewerOutputContract(task.expected_output)
        : task.expected_output;
      const executableOutputContract = normalizeContractSchema(effectiveOutputContract);
      const expectedArtifacts = expectedTaskArtifacts(task);
      const requiresStructuredOutput = node.role === "reviewer" || node.state_output.length > 0 ||
        (Array.isArray(executableOutputContract?.required) && executableOutputContract.required.length > 0);
      const outputContract = executableOutputContract && requiresStructuredOutput
        ? `\n\nReturn a JSON object matching this output schema:\n${JSON.stringify(executableOutputContract, null, 2)}`
        : "\n\nReturn the completed work as a normal reply in the requested format. No JSON wrapper or self-review is required.";
      const textDownloadExtension = requiredTextDownloadExtension(task.expected_output, taskFileInstructions(task));
      const requiredSources = dependencySelections(task.expected_output.required_source_inclusions)
        .map((selection) => dependencySelectionSource(session, selection));
      const sourceInclusionContract = requiredSources.length
        ? `\n\nRequired full-source inclusion contract: include every listed source unchanged together in the final downloadable file. These full-field references include the exact original tail; use them directly in text_file_create.parts. Never replace a full reference with a marker-selected excerpt or retype its tail. For semantic analysis read full content unless it is already inherited in frozen task inputs.\n${JSON.stringify(requiredSources.map(({ source, source_ref }) => ({ source, source_ref })))}`
        : "";
      const deliverableContract = sourceInclusionContract + (expectedArtifacts.length
        ? `\n\nExpected deliverables: ${expectedArtifacts.join(", ")}. Create real artifacts when the task and available tools require files; otherwise return auditable result evidence without inventing attachment references.`
        : "") + (textDownloadExtension
        ? `\n\nRequired downloadable file: .${textDownloadExtension}. Call text_file_create with output_name and complete content or ordered parts. Combine new analysis {text} with existing source {source_ref}; the backend inserts exact text without a model copy. mode=complete returns full content AND a full-field source_ref in one call, with optional numbering checks and intentional excerpt references. Use the full reference for complete verbatim inclusion, never a marker-selected excerpt or manually retyped tail. mode=inspect without selectors returns the full reference only when content is already available; pages remain available for larger sources. For structured typed_output use its exact decoded string path, not escaped JSON. Inherited full sources in frozen inputs are already available: reuse their source_ref without another read. Batch necessary reads and prepare every required part before publishing once. Deliberate requested revisions remain possible. Then reference download_url without another report or summary. Inline Markdown or JSON report_file alone is not a persisted file. Do not use DOCX/PDF tools for this text file.`
        : "");
      const reviewedIds = reviewedTaskIds(task, dag, node);
      const reviewedNodes = reviewedIds.flatMap((taskId) => {
        const reviewedNode = dag.nodes.find((candidate) => candidate.task_id === taskId);
        return reviewedNode ? [reviewedNode] : [];
      });
      const reviewedTasks = reviewedIds.flatMap((taskId) => {
        const reviewedTask = getAgentTask(dag.workspace_id, taskId);
        return reviewedTask ? [reviewedTask] : [];
      });
      const reviewerInputs = node.role === "reviewer"
        ? bindReviewerResults(dag, node, reviewedIds)
        : [];
      const acceptanceCriteria = node.role === "reviewer"
        ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.acceptance_criteria || []), ...(task.acceptance_criteria || [])])]
        : task.acceptance_criteria || [];
      const verificationSteps = node.role === "reviewer"
        ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.verification_steps || []), ...(task.verification_steps || [])])]
        : task.verification_steps || [];
      const acceptanceContract = acceptanceCriteria.length || verificationSteps.length
        ? `\n\nAcceptance criteria:\n${acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n\nVerification steps:\n${verificationSteps.map((item, index) => `${index + 1}. ${item}`).join("\n")}`
        : "";
      const reviewFeedback = task.context.review_feedback
        ? `\n\nReviewer feedback from the previous attempt:\n${JSON.stringify(task.context.review_feedback, null, 2)}\nResolve every required revision before returning.`
        : "";
      const businessReworkPrompt = node.rework
        ? `\n\nExplicit business revision policy: ${JSON.stringify({ ...node.rework, allowed_target_node_ids: node.rework.allowed_target_node_ids.map((target) => { const candidate = dag.nodes.find((item) => item.node_id === target); return candidate?.definition_node_id || candidate?.metadata.definition_node_id || target; }) })}\nIf changes are needed, return the selected allowed target IDs in ${node.rework.target_node_ids_path || "the declared output"}, with actionable findings. The scheduler will run those workers and return here for review. Do not call subagent_followup on completed workers or promise unexecuted revisions. Human feedback in review_feedback must be addressed before approval.`
        : "";
      const controlledLoopFeedback = task.context.controlled_loop_feedback
        ? `\n\nControlled loop feedback from the previous iteration:\n${JSON.stringify(task.context.controlled_loop_feedback, null, 2)}\nProduce a materially improved result and satisfy the loop completion condition.`
        : "";
      const completionFeedback = completionFeedbackPrompt(task.context.completion_feedback);
      const remainingBudget = `\n\nNode execution limits: ${Math.max(0, executionToolRoundLimit - resumedToolRounds)} tool rounds in this dispatch and ${dispatchRuntimeSeconds} runtime seconds remain.${task.budget.tool_round_slice ? ` The task has ${Math.max(0, task.budget.max_tool_rounds - resumedToolRounds)} authorized tool rounds remaining across dispatches; the scheduler can continue this same conversation within the shared DAG budget. A dispatch boundary is not a request to shorten or abandon the deliverable.` : ""} Complete the assigned acceptance criteria first. Fetch auxiliary details only when required; identify unavailable optional fields without inventing them. Stop research once required evidence is sufficient. These limits apply across automatic corrections.`;
      const workspaceRecovery = task.context.workspace_recovery
        ? `\n\nPersisted Workspace recovery checkpoint (authoritative Control Plane evidence):\n${JSON.stringify(task.context.workspace_recovery, null, 2)}\nResume from the persisted Workspace state. Do not repeat successful actions listed above. Retry only the failed or unfinished work after its prerequisite is available.`
        : "";
      const instructions = consumeAgentTaskInstructions(session);
      task.context = getAgentTask(dag.workspace_id, task.task_id)?.context || task.context;
      const followupInstruction = instructions.length
        ? `\n\nSubagent instructions:\n${instructions.map((item) => item.instruction).join("\n")}\nPreserve the frozen model route, permissions, and accepted task contract.`
        : "";
      const reviewerEvidence = node.role === "reviewer"
        ? reviewerEvidenceBundle(dag, node, reviewerInputs)
        : null;
      const reviewerDependencyBundle = reviewerEvidence?.review_targets as AgentDependencyResultBundle | undefined;
      const reviewerDependencyBundleError = reviewerDependencyBundle && this.turnDispatcher.executionBoundary === "runtime-worker"
        ? workerDependencyBundleValidationError(reviewerDependencyBundle)
        : null;
      if (reviewerDependencyBundleError && this.turnDispatcher.capabilities.dependency_result_reader !== true) {
        throw Object.assign(
          new Error(`Runtime Worker cannot consume review input: ${reviewerDependencyBundleError}.`),
          { code: "agent_dependency_result_inline_invalid", reason: reviewerDependencyBundleError },
        );
      }
      const reviewerInputDigest = reviewerEvidence
        ? createHash("sha256").update(JSON.stringify(reviewerEvidence)).digest("hex")
        : null;
      if (reviewerEvidence && reviewerInputDigest) {
        node.metadata = {
          ...node.metadata,
          review_input: {
            result_ids: reviewerInputs.map((input) => input.result_id),
            digest: reviewerInputDigest,
            evidence_bytes: jsonByteLength(reviewerEvidence),
            recorded_at: nowIso(),
          },
        };
        saveAgentDag(dag, { recovery: true, fence: activeLeaseFence(dag.dag_id) });
      }
      const upstreamEvidence = reviewerEvidence
        ? `\n\nUpstream execution evidence (durable Control Plane records, not model claims):\n${JSON.stringify(reviewerEvidence)}\n\nReview targets retain exact result pins. Within review_targets, summary or typed_output marked truncated are references, not findings: read that complete producer field with agent_dependency_result_read using result_id, field and content_digest before making a semantic judgment. A summary marked duplicate_of repeats typed_output: read that source once. The execution section is a bounded audit projection; truncated action results and their digests are audit metadata, not dependency-result references or a cross-session read authorization. action_status_counts covers all actions; abbreviated_action_count and omitted_action_count disclose missing details, not failed actions or proof of success. Assess the declared criteria against complete producer results and available source evidence; do not reject solely because a tool body was omitted from this projection.`
        : "";
      const configuredEvidenceMode = agentEvidenceMode(node.metadata.evidence_mode);
      const upstreamEvidenceModes = [...new Set(reviewedNodes.map((reviewedNode) => agentEvidenceMode(reviewedNode.metadata.evidence_mode)))];
      const effectiveReviewEvidenceMode = node.role === "reviewer" && configuredEvidenceMode === "mixed" && upstreamEvidenceModes.length === 1
        ? upstreamEvidenceModes[0]!
        : configuredEvidenceMode;
      const evidenceContract = node.role === "reviewer"
        ? effectiveReviewEvidenceMode === "simulated"
          ? `\n\nEvidence stage: simulated research. Evaluate internal coherence, coverage, labeling of assumptions, and whether the simulated findings satisfy this stage's contract. Do not reject solely because live web citations or current market facts are unavailable. Reject fabricated claims presented as live facts. Put facts that still need live checking in criteria detail or issues, but do not require live verification as a revision unless this node is explicitly the live-verification stage.`
          : effectiveReviewEvidenceMode === "live_verified"
            ? `\n\nEvidence stage: live factual verification. Require auditable current sources or durable tool evidence for factual claims; simulated assumptions alone do not satisfy this stage.`
            : `\n\nEvidence stage: mixed. Distinguish simulated assumptions from live-verified facts and evaluate each against its declared evidence level.`
        : configuredEvidenceMode === "simulated"
          ? `\n\nEvidence mode: simulated. Produce a clearly labeled scenario analysis, identify assumptions, and never present simulated findings as current live facts. List claims that need later factual verification.`
          : configuredEvidenceMode === "live_verified"
            ? `\n\nEvidence mode: live factual verification. Use available research tools and return auditable source identifiers for current factual claims; do not substitute simulated assumptions.`
            : `\n\nUse actual evidence where available and state material uncertainty. Return the useful result naturally; no separate evidence classification or quality verdict is required.`;
      const content = node.role === "reviewer"
        ? `${nodeContract}${missionContext}${stateContext}${outputContract}${deliverableContract}${acceptanceContract}${upstreamEvidence}${reviewFeedback}${businessReworkPrompt}${completionFeedback}${followupInstruction}${evidenceContract}\n\nReturn exactly one raw JSON object with: verdict ('accepted' or 'rejected'), criteria [{name, passed, detail}], issues (an array of strings), and required_revisions (an array of strings). Include every field declared by the output schema using its exact field name. Treat the upstream execution evidence above as authoritative Control Plane evidence. The evidence_snapshot_revision is the bundle assembly version and naturally advances after node completion; do not reject solely because an upstream result cites an earlier revision. Do not use Markdown or add prose before or after the JSON.`
            : `The DAG Proposal has been confirmed and this is an execution turn. Perform the assigned work now; do not return another Proposal or merely announce future work.\n\n${runtimeCapabilityPrompt(dag, task, node)}\n\n${nodeContract}${missionContext}${stateContext}${dependencyContext}${outputContract}${deliverableContract}${acceptanceContract}${reviewFeedback}${businessReworkPrompt}${controlledLoopFeedback}${completionFeedback}${workspaceRecovery}${followupInstruction}${evidenceContract}`;
      const assignmentDigest = createHash("sha256").update(content.replace(completionFeedback, "")).digest("hex");
      const artifactDigest = artifactRecoveryContractDigest(task, node, followupInstruction);
      const prepared = explicitBlockedRetry && recoveryRun && this.turnDispatcher.executionBoundary === "control-plane-in-process"
        ? preparedArtifactAction(session.session_id) : null;
      const resumeArtifactActionId = prepared && recoveryRun && canResumePreparedArtifact({ task, node, previousRun: recoveryRun,
        digest: artifactDigest, action: prepared, steering: followupInstruction }) ? prepared.action_id : undefined;
      const dispatchContent = ordinaryCompletion && completionContinuation && recoveryRun?.metadata.assignment_digest === assignmentDigest
        ? `Continue the unfinished assignment for node ${node.node_id} in this same conversation. The frozen task contract, dependency pins, model route and permissions are unchanged; use the existing messages and receipts instead of repeating completed work.${completionFeedback}${followupInstruction}`
        : content;
      agentRun.metadata = { ...agentRun.metadata, assignment_digest: assignmentDigest, artifact_recovery_contract_digest: artifactDigest,
        ...(resumeArtifactActionId ? { resumed_artifact_action_id: resumeArtifactActionId } : {}),
        assignment_reused: dispatchContent !== content, dispatch_input_bytes: Buffer.byteLength(dispatchContent + remainingBudget, "utf8") };
      agentRun.input_digest = createHash("sha256").update(dispatchContent + remainingBudget).digest("hex");
      saveAgentRun(agentRun);
      if (recoveredAssistant && recoveryRun === recoveredDecisionRun) {
        recordRunEvent("agent.progress", "running", "Reassessing the persisted business decision without another model or tool call.",
          { phase: "business_decision_recovered", result_id: decisionResult!.result_id, source_message_id: recoveredAssistant.message_id },
          `agent.progress:decision-recovered:${agentRun.agent_run_id}`);
      }
      if (!recoveredAssistant) await waitForChildTurnRelease(dag.workspace_id, session.session_id, nodeController.signal);
      let result: ConversationStreamTurnResult = recoveredAssistant
        ? {
          session,
          assistantMessage: recoveredAssistant,
          toolRoundsUsed: recoveryRun === recoveredDecisionRun ? 0 : recoveryCheckpoint?.provider_state?.tool_rounds || recoveryCheckpoint?.long_task_runtime.cumulative_tool_rounds || 0,
        }
         : await abortAwareTurn(nodeController.signal, () => this.turnDispatcher.dispatch({
         sessionId: session.session_id,
         ...(resumeArtifactActionId ? { resumeArtifactActionId } : {}),
         content: dispatchContent + remainingBudget,
         completionContext: completionContextForAgentTask(task, dag, node),
         ...(recoveryCheckpoint?.status === "resumable" ? { resumeLatestUser: true, automaticResume: !explicitBlockedRetry && !explicitPauseResume && !toolBudgetContinuation
           && !(completionContinuation && node.metadata.completion_scheduling_slice === true && task.budget.tool_round_slice
             && resumedToolRounds < task.budget.max_tool_rounds && ["tool_round_limit", "completion_contract_incomplete"].includes(recoveryCheckpoint.reason))
           && recoveryCheckpoint.reason !== "manual_interrupt"
           && !(Date.parse(String(node.metadata.retried_at || "")) >= Date.parse(recoveryCheckpoint.updated_at)) } : {}),
        allowedToolNames: allowedTools(dag, task, node),
        maxToolRounds: executionToolRoundLimit,
        maxOutputTokens: task.budget.max_output_tokens ?? taskOutputTokenBudget(node) ?? undefined,
        accumulatedToolRounds: resumedToolRounds,
        signal: nodeController.signal,
        runtimeBudget,
        onRuntimePhase: (event) => {
          recordRunEvent("agent.progress", "running", "Finalizing from collected evidence before the runtime budget ends.",
            { phase: event.phase, reason: event.reason, trigger: event.trigger, remaining_seconds: event.remaining_seconds },
            `agent.progress:finalizing:${agentRun.agent_run_id}`);
        },
        // Workspace authorization belongs to the Workspace-owning Session.
        // Browser and other child-turn capabilities retain their action-owning
        // child Session, while notification_session_id lets Desktop surface the
        // request through the visible owner Session.
        onDesktopCapability: this.options.desktopCapabilityHandler
          ? (request, signal) => this.options.desktopCapabilityHandler!(
              { ...request, notification_session_id: codingWorkspaceOwnerSessionId,
                ...(request.type === "workspace.authorize" ? { workspace_session_id: codingWorkspaceOwnerSessionId } : {}) },
              signal || nodeController.signal,
            )
          : undefined,
        onStarted: ({ checkpointId }) => {
          recordRunEvent(
            "checkpoint.saved",
            "info",
            "Execution checkpoint saved.",
            { checkpoint_available: Boolean(checkpointId) },
            `checkpoint.saved:${checkpointId}`,
          );
          appendDagNodeEvent({
            dag,
            node,
            type: "checkpoint.saved",
            payload: { checkpoint_id: checkpointId || null, agent_run_id: agentRun.agent_run_id },
            idempotencySuffix: checkpointId || agentRun.agent_run_id,
          });
        },
        ...(budgetReservation && this.turnDispatcher.executionBoundary === "runtime-worker" ? { onRuntimeWorkerAccepted: ({ checkpointId, jobId, runId, nodeRunId }) => {
          assertCurrentDagLease(dag.dag_id);
          assertCurrentWorkflowAuthority(dag.dag_id);
          const fence = activeLeaseFence(dag.dag_id);
          if (!fence || !budgetDispatchBinding) {
            throw Object.assign(new Error("Runtime Worker acceptance has no active DAG dispatch binding."), { code: "agent_dag_budget_dispatch_binding_invalid" });
          }
          const stored = agentRun.metadata.dispatch_binding;
          const identityFields: Array<keyof AgentDagDispatchBinding> = [
            "reservation_id", "agent_run_id", "child_session_id", "execution_generation", "execution_boundary", "provider_request_key",
          ];
          if (!isPlainObject(stored) || identityFields.some((field) => stored[field] !== budgetDispatchBinding![field])) {
            throw Object.assign(new Error("AgentRun dispatch binding no longer matches its reserved generation."), { code: "agent_dag_budget_dispatch_binding_conflict" });
          }
          const enriched = enrichAgentDagBudgetDispatchBinding({
            workspaceId: dag.workspace_id,
            dagId: dag.dag_id,
            reservationId: budgetDispatchBinding.reservation_id,
            ownerId: this.ownerId,
            leaseId: fence.lease_id,
            fencingToken: fence.fencing_token,
            binding: {
              ...budgetDispatchBinding,
              checkpoint_id: checkpointId,
              runtime_job_id: jobId,
              runtime_run_id: runId,
              runtime_node_run_id: nodeRunId,
            },
          });
          if (!enriched?.dispatch_binding) {
            throw Object.assign(new Error("Runtime Worker acceptance could not be persisted on the DAG reservation."), { code: "agent_dag_budget_dispatch_failed" });
          }
          agentRun.metadata = { ...agentRun.metadata, dispatch_binding: enriched.dispatch_binding };
          saveAgentRun(agentRun);
        } } : {}),
        onDelta: (text) => {
          if (!text) return;
          if (node.role === "reviewer") {
            if (!structuredProgressRecorded) {
              structuredProgressRecorded = true;
              recordRunEvent(
                "agent.progress",
                "running",
                "Reviewer is evaluating the upstream evidence against the acceptance contract.",
                { phase: "evaluating_acceptance", evidence_mode: effectiveReviewEvidenceMode },
                `agent.progress:structured-result:${agentRun.agent_run_id}`,
              );
            }
            return;
          }
          deltaBuffer += text;
          partialOutputText = (partialOutputText + text).slice(-40_000);
          if (deltaBuffer.length >= NARRATIVE_DELTA_FLUSH_CHARS || Date.now() - lastDeltaFlushAt >= NARRATIVE_DELTA_FLUSH_MS) flushNarrativeDelta();
        },
        onReasoningDelta: (text) => {
          if (!text) return;
          reasoningBuffer += text;
          if (reasoningBuffer.length >= REASONING_DELTA_FLUSH_CHARS || Date.now() - lastReasoningFlushAt >= REASONING_DELTA_FLUSH_MS) flushReasoningDelta();
        },
        onToolProgress: (progress) => {
          flushNarrativeDelta();
          flushReasoningDelta();
          const eventType = progress.status === "running"
            ? "tool.started"
            : progress.status === "pending_approval"
              ? "tool.waiting_approval"
              : progress.status === "succeeded"
                ? "tool.completed"
                : "tool.failed";
          const eventStatus = progress.status === "running"
            ? "running"
            : progress.status === "pending_approval"
              ? "waiting"
              : progress.status === "succeeded"
                ? "succeeded"
                : "failed";
          recordRunEvent(
            eventType,
            eventStatus,
            progress.summary || `${progress.tool_name} ${progress.status}.`,
            {
              action_id: progress.action_id,
              tool_name: progress.tool_name,
              risk_level: progress.risk_level,
              tool_status: progress.status,
            },
            `tool:${progress.action_id}:${progress.status}`,
          );
        },
      }));
      // A Supervisor may have reclaimed the lease while the provider turn was
      // in flight. Do not let a stale attempt commit its result into the new
      // execution generation.
      assertCurrentDagLease(dag.dag_id);
      assertCurrentWorkflowAuthority(dag.dag_id);
      flushNarrativeDelta();
      flushReasoningDelta();
      usedToolRounds = Math.max(0, (result.toolRoundsUsed || 0) - resumedToolRounds);
      workspaceRuntimeFailure = workspaceRuntimeFailureForSession(session.session_id);
      const humanInputActionIds = result.providerEvidence?.human_input_action_ids;
      if (humanInputActionIds?.length) {
        runJsonStorageTransaction(() => {
        node.status = "blocked";
        task.status = "blocked";
        node.metadata = { ...node.metadata, human_input_session_id: session.session_id, human_input_resume_run_id: agentRun.agent_run_id,
          human_input_action_ids: humanInputActionIds, tool_budget_consumed_rounds: resumedToolRounds + usedToolRounds, error_code: null, error_message: null };
        agentRun.status = "waiting_human";
        agentRun.finished_at = nowIso();
        saveAgentRun(agentRun);
        saveAgentTask(task);
        appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { reason: "waiting_input", session_id: session.session_id,
          request_ids: humanInputActionIds }, idempotencySuffix: agentRun.agent_run_id });
        // A sibling completion can replace the DAG's node objects while this
        // turn is in flight. Persist both mirrors before the scheduler refreshes.
        const activeNode = dag.nodes.find((candidate) => candidate.node_id === node.node_id);
        if (activeNode && activeNode !== node) Object.assign(activeNode, node);
        this.saveDag(dag);
        });
        return;
      }
      assertChildTurnDidNotFail(result, session.session_id, dag.workspace_id);
      delete node.metadata.human_input_resume_run_id;
      delete node.metadata.human_input_action_ids;
      if (nodeController.signal.aborted || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "cancelled") {
        throw Object.assign(new Error("Agent DAG was cancelled."), { code: "agent_dag_cancelled" });
      }
      let summary = resultText(result);
      const allowsReviewerWireRepair = (turn: ConversationStreamTurnResult): boolean => turn.providerEvidence?.finish_reason === "stop"
        && !turn.providerEvidence.continuation_limit_reached && !turn.providerEvidence.tool_round_limit_reached
        && !turn.providerEvidence.budget_limit_reached && !turn.providerEvidence.budget_limit_reason;
      let reviewerOutput = node.role === "reviewer" ? parseReviewerOutput(summary, allowsReviewerWireRepair(result), executableOutputContract) : null;
      if (node.role === "reviewer" && !reviewerOutput) {
        const correction = await abortAwareTurn(nodeController.signal, () => this.turnDispatcher.dispatch({
          sessionId: session.session_id,
          completionContext: completionContextForAgentTask(task, dag, node),
          content: `Your previous Reviewer response did not match the required wire format. Return the same verdict again as exactly one raw JSON object matching this schema, with no Markdown fence, introduction, explanation, tool request, or trailing text:\n${JSON.stringify(executableOutputContract, null, 2)}\nEvery issues and required_revisions item must be a JSON string, never an object. Include every required field using its exact field name.`,
          allowedToolNames: [],
          maxToolRounds: executionToolRoundLimit,
          maxOutputTokens: task.budget.max_output_tokens ?? taskOutputTokenBudget(node) ?? undefined,
          accumulatedToolRounds: resumedToolRounds + usedToolRounds,
          signal: nodeController.signal,
          onDelta: () => {},
        }));
        assertCurrentDagLease(dag.dag_id);
        assertCurrentWorkflowAuthority(dag.dag_id);
        usedToolRounds = Math.max(usedToolRounds, (correction.toolRoundsUsed || 0) - resumedToolRounds);
        summary = resultText(correction);
        result = correction;
        reviewerOutput = parseReviewerOutput(summary, allowsReviewerWireRepair(correction), executableOutputContract);
        if (!reviewerOutput) {
          throw Object.assign(new Error("Reviewer must return exactly one valid JSON object without Markdown or trailing text."), { code: "reviewer_output_invalid" });
        }
      }
      if (reviewerOutput?.repaired || reviewerOutput?.extracted) {
        assertContractValue(reviewerOutput.output, executableOutputContract, "Reviewer repaired output");
        const wireRepair = { kind: reviewerOutput.repaired ? "missing_terminal_array_close" : reviewerOutput.extractionKind!, source_message_id: result.assistantMessage.message_id, original_digest: createHash("sha256").update(summary).digest("hex"), recorded_at: nowIso() };
        node.metadata = { ...node.metadata, reviewer_wire_repair: wireRepair };
        appendDagNodeEvent({ dag, node, type: "node.output.captured", payload: wireRepair, idempotencySuffix: `wire-repair:${agentRun.agent_run_id}` });
      }
      const toolBudgetReached = resumedToolRounds + usedToolRounds >= executionToolRoundLimit;
      const parsedSummary = parseJsonObject(summary) || (node.rework ? parseTerminalJsonObject(summary) : null);
      recordRunEvent(
        "agent.progress",
        "running",
        "Recording the returned result and execution receipts.",
        { phase: "validating_output", evidence_mode: effectiveReviewEvidenceMode },
        `agent.progress:validating-output:${agentRun.agent_run_id}`,
      );
      const eventResult = reviewerOutput?.output || parsedSummary;
      recordRunEvent(
        "agent.message.completed",
        "succeeded",
        "Agent returned its result.",
        {
          structured_result: Boolean(eventResult),
          ...(eventResult ? { result: eventResult } : { text: summary }),
        },
        `agent.message.completed:${agentRun.agent_run_id}`,
      );
      const nodeSessionIds = nodeExecutionSessionIds(dag, node);
      const artifacts = [
        ...artifactReferences(session.session_id, agentRun.agent_run_id),
        ...workspaceFileArtifacts(conversationWorkspaceSessionId(session), agentRun.agent_run_id, node.task_id, nodeSessionIds),
      ];
      const structuredOutput = reviewerOutput?.output || parsedSummary || (executableOutputContract ? parseExpectedOutput(summary, task.expected_output) : null) || { text: summary };
      assertExecutionEvidence(task, nodeSessionIds, structuredOutput);
      const verdict = reviewerOutput?.verdict || null;
      const accepted = verdict?.verdict !== "rejected";
      const output = { session_id: session.session_id, ...structuredOutput, ...(verdict ? { review: verdict } : {}) };
      const completionAssessment = assessNodeCompletion({
        result,
        task,
        summary,
        structuredOutput,
        artifacts,
        sessionIds: nodeSessionIds,
        evidenceMode: effectiveReviewEvidenceMode,
        node,
        dag,
      });
      const dispatchBudgetReached = toolBudgetReached && !completionAssessment.satisfied;
      const toolBudgetExhausted = dispatchBudgetReached && resumedToolRounds + usedToolRounds >= task.budget.max_tool_rounds;
      if (toolBudgetExhausted && !completionAssessment.failed) {
        completionAssessment.satisfied = false;
        completionAssessment.issues.push(`Agent Task reached its ${executionToolRoundLimit}-round allocated tool budget.`);
      }
      const transportInterrupted = isProviderTransportInterruption(result.providerEvidence);
      const transportInterruptions = transportInterrupted
        ? Math.max(0, Number(node.metadata.transport_interruption_count || 0)) + 1
        : 0;
      const transportBackoff = this.options.transportRetryBackoffSeconds ?? TRANSPORT_RETRY_BACKOFF_SECONDS;
      const transportRetryExhausted = transportInterruptions > transportBackoff.length;
      const schedulingSliceReached = ordinaryCompletion && Boolean(task.budget.tool_round_slice)
        && dispatchBudgetReached && result.providerEvidence?.tool_round_limit_reached === true
        && !completionAssessment.failed
        && (!completionAssessment.blocked || completionAssessment.recoverable_web_evidence_gap === true)
        && !workspaceRuntimeFailure && !result.providerEvidence.repeated_tool_call_limit_reached
        && result.providerEvidence.finish_reason !== "content_filter"
        && !result.providerEvidence.budget_limit_reached && !result.providerEvidence.budget_limit_reason
        && resumedToolRounds + usedToolRounds < task.budget.max_tool_rounds;
      const completionCheckpoint = getLatestTaskCheckpoint(session.session_id, dag.workspace_id);
      if (!completionAssessment.satisfied && !completionAssessment.failed && !schedulingSliceReached
        && completionCheckpoint?.status === "resumable" && !completionCheckpoint.auto_resume_eligible) {
        // A recoverable observation is not authority to resume an ineligible
        // checkpoint. Persist the existing decision Gate before another run.
        completionAssessment.blocked = true;
        completionAssessment.checkpoint_resume_required = true;
        completionAssessment.issues.push("The saved checkpoint requires an explicit recovery decision before continuing.");
      }
      const previousCompletionAttempts = Math.max(0, Number(node.metadata.completion_attempts || 0));
      const completionAttempts = schedulingSliceReached || transportInterrupted && !transportRetryExhausted
        ? previousCompletionAttempts
        : previousCompletionAttempts + 1;
      const canCorrectOutput = (schedulingSliceReached || completionAssessment.recovery_strategy === "change_source"
        || !(result.providerEvidence?.completion_contract?.failed_action_ids?.length)
        || Boolean(completionAssessment.recoverable_observations?.length)
        || citationOnlyCompletionIssue(completionAssessment))
        && result.providerEvidence?.finish_reason !== "content_filter"
        && !result.providerEvidence?.budget_limit_reached && !result.providerEvidence?.budget_limit_reason;
      const maxCompletionAttempts = completionAttemptLimit(dag, node, task, canCorrectOutput);
      // No-progress detection for ordinary completion retries. An unsatisfied
      // attempt that repeats the exact same declared output and the exact same
      // missing deliverables is not making business progress; consecutive
      // repeats should stop early and escalate to a human gate rather than
      // burning the whole completion-attempt budget. A transport interruption
      // with zero tool rounds is a network blip, not business no-progress, so
      // it must not advance the streak.
      const outputDigest = createHash("sha256").update(JSON.stringify(structuredOutput)).digest("hex");
      const progressKey = taskBusinessProgressKey({ missingArtifacts: completionAssessment.missing_artifacts,
        issues: completionAssessment.issues, qualityIssues: completionAssessment.quality_issues, artifacts,
        acceptance: completionAssessment.acceptance,
        actionEvidence: conversationActionsAcross(nodeSessionIds) });
      const previousProgressKey = typeof node.metadata.completion_last_progress_key === "string"
        ? node.metadata.completion_last_progress_key
        : null;
      const unsatisfiedRepeatable = !completionAssessment.satisfied
        && !completionAssessment.failed
        && !completionAssessment.blocked;
      const noProgressCount = unsatisfiedRepeatable && !transportInterrupted && !schedulingSliceReached
        && previousProgressKey !== null && previousProgressKey === progressKey
        ? Math.max(0, Number(node.metadata.completion_no_progress_count || 0)) + 1
        : 0;
      const noProgressThreshold = completionNoProgressLimit(dag, node, task);
      // Without a web tool another attempt cannot bring back web evidence: ask
      // at once instead of spending the remaining attempts (docs/146 U-23).
      const completionLimitReason: "completion_attempt_limit" | "no_progress" | "provider_unavailable" | "missing_web_tools" | "tool_budget" | null = schedulingSliceReached ? null : toolBudgetExhausted && !completionAssessment.failed
        ? "tool_budget" : unsatisfiedRepeatable
        ? completionAssessment.web_tools_unavailable ? "missing_web_tools" : (transportInterrupted
            ? transportRetryExhausted ? "provider_unavailable" : null
            : noProgressCount >= noProgressThreshold
              ? "no_progress"
              : completionAttempts >= maxCompletionAttempts
                ? "completion_attempt_limit"
                : null)
        : null;
      const transportRetryAt = transportInterrupted && !transportRetryExhausted
        ? new Date(Date.now() + Math.max(0, Number(transportBackoff[transportInterruptions - 1] || 0)) * 1_000).toISOString()
        : null;
      const completionOutcome: "completed" | "repeat" | "limit" | "blocked" | "failed" = completionAssessment.satisfied
        ? "completed"
        : completionAssessment.failed
          ? "failed"
        : completionLimitReason === "tool_budget"
          ? "limit"
        : completionAssessment.blocked && !(schedulingSliceReached && completionAssessment.recoverable_web_evidence_gap)
          ? "blocked"
          : completionLimitReason
            ? "limit"
            : "repeat";
      task.context = getAgentTask(dag.workspace_id, task.task_id)?.context || task.context;
      // Coordination steering that this attempt never read must not reopen a
      // result that already satisfied its contract: the re-run can only match
      // it or do worse (session 8wnm9r re-ran an accepted Beijing report into
      // a human gate). Explicit follow-ups still get their own attempt.
      const steeringSuperseded = ordinaryCompletion && completionOutcome === "completed" && supersedeCoordinationSteering(task);
      const followupPending = pendingAgentTaskInstructions(task).length > 0;
      const loopConfig = controlledLoopConfig(node);
      const iterationRuntimeSeconds = Math.max(1, Math.ceil((Date.now() - startedAt) / 1_000));
      const measuredUsage = loopUsage(result, content, summary, task);
      usedTokens = measuredUsage.tokens;
      usedEstimatedCostUsd = measuredUsage.estimatedCostUsd;
      const sessionAggregate = getTaskCheckpointSessionAggregate(session.session_id, dag.workspace_id);
      if (sessionAggregate) {
        const aggregateUsage = projectedAgentRunUsage({ ...agentRun, session_id: session.session_id }, dag.session_id);
        if (aggregateUsage) {
          usedTokens = aggregateUsage.total_tokens;
          usedEstimatedCostUsd = aggregateUsage.estimated_cost_usd || 0;
        }
      }
      const loopActions = loopConfig ? listConversationActions(session.session_id) : [];
      if (loopConfig?.side_effect_policy === "require_idempotency") {
        const unsafeAction = loopActions.find((action) => (action.risk_level === "T2" || action.risk_level === "T3") && !action.idempotency_key);
        if (unsafeAction) {
          throw Object.assign(new Error(`Controlled loop side effect ${unsafeAction.tool_name} has no stable idempotency key.`), { code: "loop_side_effect_idempotency_required" });
        }
      }
      const previousLoopState = controlledLoopState(node);
      // Attempt-local transport fields such as the child session id change on
      // every revision and must not count as business progress.
      agentRun.output_digest = outputDigest;
      const actionSignatureCounts = { ...previousLoopState.action_signature_counts };
      for (const action of loopActions) {
        const signature = `${action.tool_name}:${action.arguments_digest}`;
        actionSignatureCounts[signature] = (actionSignatureCounts[signature] || 0) + 1;
      }
      const conditionState = { ...structuredClone(dag.state), ...output, output };
      projectNodeStateOutput({ ...dag, state: conditionState }, node, output);
      const loopProgressKey = loopConfig ? createHash("sha256").update(JSON.stringify({
        evidence: progressKey,
        condition_value: valueAtPath(conditionState, loopConfig.until.path),
      })).digest("hex") : progressKey;
      const loopState: ControlledLoopRuntimeState = {
        iteration: previousLoopState.iteration + 1,
        tokens: previousLoopState.tokens + usedTokens,
        estimated_cost_usd: Number((previousLoopState.estimated_cost_usd + usedEstimatedCostUsd).toFixed(8)),
        runtime_seconds: previousLoopState.runtime_seconds + iterationRuntimeSeconds,
        tool_rounds: previousLoopState.tool_rounds + usedToolRounds,
        no_progress_count: !transportInterrupted && previousLoopState.last_progress_key === loopProgressKey ? previousLoopState.no_progress_count + 1 : 0,
        repeated_tool_call_count: Math.max(0, ...Object.values(actionSignatureCounts).map((count) => count - 1)),
        last_output_digest: outputDigest,
        last_progress_key: loopProgressKey,
        action_signature_counts: actionSignatureCounts,
        limit_reason: null,
      };
      const loopSatisfied = loopConfig ? completionAssessment.satisfied && (evaluateCondition(loopConfig.until, conditionState, dag)
        || Boolean(node.rework && evaluateCondition(node.rework.when, conditionState, dag))) : true;
      const loopLimitReason = loopConfig && !loopSatisfied ? controlledLoopLimit(loopConfig, loopState) : null;
      loopState.limit_reason = loopLimitReason;
      const loopOutcome: "none" | "completed" | "repeat" | "limit" = !loopConfig
        ? "none"
        : loopSatisfied
          ? "completed"
          : loopLimitReason
            ? "limit"
            : "repeat";
      const continuationOutcome: "completed" | "repeat" | "limit" | "blocked" | "failed" = workspaceRuntimeFailure
        ? "blocked"
        : completionOutcome === "failed" || completionOutcome === "blocked" || completionOutcome === "limit"
          ? completionOutcome
          : followupPending
            ? "repeat"
          : loopConfig
            ? loopOutcome === "none" ? "completed" : loopOutcome
            : completionOutcome;
      captureDagNodeEvidence({ dag, node, kind: "output", value: { output, artifact_refs: artifacts } });
      runJsonStorageTransaction(() => {
      task.status = continuationOutcome === "repeat"
        ? "queued"
        : continuationOutcome === "failed"
          ? "failed"
        : continuationOutcome === "limit" || continuationOutcome === "blocked"
          ? "blocked"
          : accepted ? "completed" : "blocked";
      node.status = task.status;
      node.metadata = {
        ...node.metadata,
        completion_attempts: completionAttempts,
        max_completion_attempts: maxCompletionAttempts,
        completion_contract_satisfied: completionAssessment.satisfied,
        completion_scheduling_slice: schedulingSliceReached,
        completion_contract_issues: completionAssessment.issues,
        completion_quality_issues: completionAssessment.quality_issues,
        completion_missing_artifacts: completionAssessment.missing_artifacts,
        completion_no_progress_count: noProgressCount,
        completion_last_progress_key: progressKey,
        ...(completionAssessment.acceptance ? { research_acceptance: completionAssessment.acceptance } : {}),
        ...(completionAssessment.recovery_strategy ? { completion_recovery_strategy: completionAssessment.recovery_strategy } : {}),
        ...(steeringSuperseded ? { coordination_steering_superseded: true } : {}),
        ...(completionLimitReason ? { completion_limit_reason: completionLimitReason } : {}),
        ...(ordinaryCompletion || completionLimitReason === "tool_budget" ? { tool_budget_consumed_rounds: resumedToolRounds + usedToolRounds } : {}),
        ...(ordinaryCompletion && continuationOutcome === "repeat" ? { completion_resume_run_id: agentRun.agent_run_id } : {}),
        ...(continuationOutcome === "repeat" ? { next_execution_origin: "revision" } : {}),
        transport_interruption_count: transportInterruptions,
        ...(continuationOutcome === "repeat" && transportRetryAt
          ? { retry_not_before: transportRetryAt, retry_reason: "provider_interrupted" }
          : {}),
      };
      if (continuationOutcome === "completed") {
        delete node.metadata.error_code;
        delete node.metadata.error_message;
        delete node.metadata.tool_budget_resume_run_id;
        delete node.metadata.workspace_runtime_resume_run_id;
        delete node.metadata.tool_budget_consumed_rounds;
        delete node.metadata.completion_resume_run_id;
      }
      const { workspace_recovery: _workspaceRecovery, ...taskContextWithoutRecovery } = task.context;
      task.context = completionAssessment.satisfied
        ? { ...taskContextWithoutRecovery, completion_feedback: null }
        : {
            ...task.context,
            completion_feedback: {
              attempt: completionAttempts,
              max_attempts: maxCompletionAttempts,
              issues: completionAssessment.issues,
              missing_artifacts: completionAssessment.missing_artifacts,
              ...(completionAssessment.recoverable_observations?.length ? { recoverable_observations: completionAssessment.recoverable_observations } : {}),
          previous_output: output,
            },
          };
      if (workspaceRuntimeFailure) {
        task.context = {
          ...task.context,
          workspace_recovery: {
            reason: "workspace_runtime_unavailable",
            instruction: "Resume from persisted Workspace state. Do not repeat successful actions; continue with the failed command after the runtime is available.",
            ...workspaceRuntimeFailure,
          },
        };
      }
      if (loopConfig) {
        node.metadata = {
          ...node.metadata,
          controlled_loop: loopState,
          loop_condition_satisfied: loopSatisfied,
          loop_last_output: output,
          ...(loopOutcome === "repeat" && continuationOutcome === "repeat" ? { next_execution_origin: "revision" } : {}),
        };
        task.context = {
          ...task.context,
          controlled_loop_feedback: {
            iteration: loopState.iteration,
            previous_output: output,
            completion_condition: loopConfig.until,
          },
        };
      }
      if (node.role === "reviewer") node.metadata = {
        ...node.metadata,
        review_verdict: verdict!.verdict,
        review: verdict,
        evidence_stage: effectiveReviewEvidenceMode,
        evidence_stage_status: accepted ? (effectiveReviewEvidenceMode === "simulated" ? "simulation_accepted" : "verified") : "rejected",
        requires_live_verification: effectiveReviewEvidenceMode === "simulated" && reviewedNodes.some((reviewedNode) => reviewedNode.metadata.requires_live_verification === true),
      };
      // An AgentRun represents one bounded attempt. The node owns the durable
      // continuation/waiting state, while each finished attempt remains an
      // immutable audit record.
      agentRun.status = continuationOutcome === "failed"
        ? "failed"
        : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
          ? "waiting_human"
          : "completed";
      agentRun.error_code = continuationOutcome === "failed"
        ? "agent_reported_failure"
        : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
          ? "agent_reported_blocked"
          : null;
      agentRun.error_message = agentRun.error_code ? completionAssessment.issues.join(" ").slice(0, 2_000) : null;
      agentRun.session_id = session.session_id;
      agentRun.finished_at = nowIso();
      saveAgentRun(agentRun);
      saveAgentTask(task, { recovery: continuationOutcome === "repeat" });
      updateSubAgentSessionLifecycle({
        sessionId: session.session_id,
        status: continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting_human"
            : "completed",
        objective: task.objective,
        summary,
        taskStatus: task.status,
      });
      const executionEvidence = executionEvidenceForSession(session.session_id);
      const savedResult = saveAgentResult({
        task_id: task.task_id,
        agent_run_id: agentRun.agent_run_id,
        producer_node_id: node.node_id,
        producer_task_id: task.task_id,
        status: completionAssessment.satisfied ? "completed" : completionAssessment.failed ? "failed" : "blocked",
        summary,
        output,
        artifact_refs: artifacts,
        evidence_refs: completionAssessment.satisfied ? nodeEvidenceRefs(dag, node) : [],
        verification: {
          status: completionAssessment.satisfied
            ? node.role === "reviewer" || !node.reviewer_node_id ? "verified" : "unverified"
            : "rejected",
          reviewer_agent_run_id: node.role === "reviewer" ? agentRun.agent_run_id : null,
          evidence: node.role === "reviewer"
            ? { review: verdict, execution: executionEvidence, review_input: node.metadata.review_input || null, completion_contract: completionAssessment, evidence_mode: effectiveReviewEvidenceMode, requires_live_verification: node.metadata.requires_live_verification === true }
            : { execution: executionEvidence, completion_contract: completionAssessment, verification_scope: "execution_contract", independent_review: false },
        },
        error_code: completionAssessment.satisfied
          ? null
          : workspaceRuntimeFailure?.failed_action.error_code || (completionAssessment.failed ? "agent_reported_failure" : "agent_task_incomplete"),
        state_revision: dag.state_revision,
      });
      if (node.status === "completed" || node.role === "reviewer" && node.rework && completionAssessment.satisfied) {
        node.metadata = { ...node.metadata, completed_result_id: savedResult.result_id };
      } else if (continuationOutcome === "limit") {
        // The human decision must resolve the exact bounded attempt that
        // produced this result; a later result must never become the pin.
        node.metadata = {
          ...node.metadata,
          ...(loopOutcome === "limit" && completionOutcome !== "limit"
            ? {
              loop_decision_result_id: savedResult.result_id,
              loop_decision_execution_generation: Number(agentRun.metadata.execution_generation || 0),
            }
            : {
              completion_decision_result_id: savedResult.result_id,
              completion_decision_execution_generation: Number(agentRun.metadata.execution_generation || 0),
            }),
        };
      }
      for (const artifact of artifacts) {
        recordRunEvent(
          "artifact.created",
          "succeeded",
          `${artifact.name || "Artifact"} is ready.`,
          { artifact_id: artifact.artifact_id, name: artifact.name, kind: artifact.kind, uri: artifact.uri },
          `artifact.created:${artifact.artifact_id}`,
        );
      }
      const nextState = structuredClone(dag.state);
      const nextDag = { ...dag, state: nextState };
      assignAtPath(nextState, `nodes.${node.node_id}`, { summary, output, artifact_refs: artifacts });
      projectNodeStateOutput(nextDag, node, output);
      dag.state = nextState;
      dag.state_revision += 1;
      if (node.role === "reviewer" && completionAssessment.satisfied) {
        for (const input of reviewerInputs) {
          const reviewedNode = dag.nodes.find((candidate) => candidate.node_id === input.node_id);
          const currentBinding = isPlainObject(node.metadata.review_result_bindings)
            && isPlainObject(node.metadata.review_result_bindings[input.task_id])
            ? node.metadata.review_result_bindings[input.task_id] as Record<string, unknown>
            : null;
          const reviewedResult = listAgentResults(input.task_id).find((candidate) => candidate.result_id === input.result_id) || null;
          if (!reviewedNode || !currentBinding || !reviewedResult) {
            throw Object.assign(new Error(`Reviewer target ${input.result_id} is unavailable before verification write-back.`), {
              code: "agent_review_result_unavailable",
            });
          }
          const identity = validateDependencyResultBinding({
            binding: currentBinding,
            result: reviewedResult,
            expectedNode: reviewedNode,
            expectedTaskId: input.task_id,
            context: "review",
          });
          if (identity.result_digest !== input.result_digest
            || identity.state_revision !== input.state_revision
            || identity.producer_node_id !== input.producer_node_id
            || identity.producer_task_id !== input.producer_task_id) {
            throw resultBindingError(`Reviewer target ${input.result_id} changed after evidence was captured.`, "agent_review_result_binding_mismatch");
          }
          verifyAgentTaskResult(input.task_id, agentRun.agent_run_id, {
            review: verdict,
            result_id: savedResult.result_id,
            review_input: node.metadata.review_input || null,
            reviewed_result_id: input.result_id,
          }, accepted, input.result_id);
        }
      }
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: completionAssessment.satisfied ? "task.result" : "task.progress", fromAgentRunId: agentRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `${completionAssessment.satisfied ? "task.result" : "task.incomplete"}:${agentRun.agent_run_id}`, payload: { summary, result_id: savedResult.result_id, completion_outcome: continuationOutcome, completion_issues: completionAssessment.issues, quality_issues: completionAssessment.quality_issues }, artifactRefs: artifacts });
      recordRunEvent(
        "handoff.returned",
        continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting"
            : "succeeded",
        continuationOutcome === "repeat"
          ? `${task.binding_snapshot.agent_name} returned a partial result; another execution attempt was scheduled.`
          : continuationOutcome === "failed"
          ? `${task.binding_snapshot.agent_name} returned a failed result to the Orchestrator.`
          : accepted
          ? `${task.binding_snapshot.agent_name} returned the result to the Orchestrator.`
          : `${task.binding_snapshot.agent_name} returned a result that needs revision.`,
        { artifact_count: artifacts.length, accepted, loop_outcome: loopOutcome, completion_outcome: continuationOutcome, iteration: loopState.iteration, completion_issues: completionAssessment.issues, quality_issues: completionAssessment.quality_issues },
        `handoff.returned:${agentRun.agent_run_id}`,
      );
      recordRunEvent(
        continuationOutcome === "failed" ? "agent.failed" : "agent.completed",
        continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "limit" || continuationOutcome === "blocked" || !accepted
            ? "waiting"
            : "succeeded",
        continuationOutcome === "repeat"
          ? schedulingSliceReached
            ? `${task.title}: saved this scheduling slice; continuing the same Agent conversation within its authorized budget.`
            : transportRetryAt
            ? `${task.title}: the model service did not respond. Retrying automatically (${transportInterruptions}/${transportBackoff.length}).`
            : `${task.title} is incomplete; continuation attempt ${completionAttempts + 1}/${maxCompletionAttempts} was scheduled.`
          : continuationOutcome === "failed"
            ? `${task.title} failed: ${completionAssessment.issues.join(" ")}`
            : accepted && completionAssessment.satisfied
              ? `${task.title} completed.`
              : `${task.title} needs revision.`,
        { artifact_count: artifacts.length, accepted, loop_outcome: loopOutcome, completion_outcome: continuationOutcome, iteration: loopState.iteration, completion_issues: completionAssessment.issues, quality_issues: completionAssessment.quality_issues },
        `agent.completed:${agentRun.agent_run_id}`,
      );
      if (loopConfig) {
        appendDagNodeEvent({ dag, node, type: "loop.iteration.completed", payload: { agent_run_id: agentRun.agent_run_id, iteration: loopState.iteration, execution_origin: agentRun.execution_origin, condition_satisfied: loopSatisfied, metrics: loopState } });
      }
      if (workspaceRuntimeFailure) {
        ensureWorkspaceRuntimeGate(this, dag, node, task, workspaceRuntimeFailure, "execution_blocked");
        appendDagNodeEvent({
          dag,
          node,
          type: "node.waiting_human",
          payload: {
            agent_run_id: agentRun.agent_run_id,
            child_session_id: session.session_id,
            reason: "workspace_runtime_unavailable",
            error_code: workspaceRuntimeFailure.failed_action.error_code,
            successful_action_count: workspaceRuntimeFailure.successful_actions.length,
          },
          idempotencySuffix: workspaceRuntimeFailure.failed_action.action_id,
        });
      } else if (loopOutcome === "repeat" && continuationOutcome === "repeat") {
        appendDagNodeEvent({ dag, node, type: "loop.iteration.scheduled", payload: { next_iteration: loopState.iteration + 1, execution_origin: "revision" } });
      } else if (loopOutcome === "limit" && continuationOutcome === "limit" && completionOutcome !== "limit") {
        const gate = createAgentDagGate({
          dag,
          node,
          task,
          config: {
            gate_type: "input",
            category: LOOP_LIMIT_GATE_CATEGORY,
            prompt: `This repeating step stopped at its ${String(loopLimitReason).replaceAll("_", " ")} limit. Run more rounds, keep what it has produced so far, or stop here.`,
            input_schema: { type: "object", properties: { decision: { enum: ["continue", "accept_partial", "stop"] }, max_iterations: { type: "integer", minimum: loopState.iteration + 1 } }, required: ["decision"] },
            auto_resume: true,
          },
        });
        node.metadata = { ...node.metadata, loop_limit_gate_id: gate.gate_id };
        appendDagNodeEvent({ dag, node, type: "loop.limit.reached", payload: { gate_id: gate.gate_id, reason: loopLimitReason, iteration: loopState.iteration, metrics: loopState } });
        appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: loopLimitReason } });
      } else if (schedulingSliceReached && continuationOutcome === "repeat") {
        appendDagNodeEvent({ dag, node, type: "node.execution.slice_completed", payload: {
          agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id,
          consumed_tool_rounds: resumedToolRounds + usedToolRounds, max_tool_rounds: task.budget.max_tool_rounds,
          reason: "scheduling_slice", execution_origin: "revision",
        }, idempotencySuffix: agentRun.agent_run_id });
      } else if (continuationOutcome === "repeat") {
        appendDagNodeEvent({ dag, node, type: "node.completion.incomplete", payload: { agent_run_id: agentRun.agent_run_id, attempt: completionAttempts, max_attempts: maxCompletionAttempts, issues: completionAssessment.issues, missing_artifacts: completionAssessment.missing_artifacts } });
        appendDagNodeEvent({ dag, node, type: "node.completion.retry_scheduled", payload: { next_attempt: completionAttempts + 1, max_attempts: maxCompletionAttempts, execution_origin: "revision", ...(transportRetryAt ? { reason: "provider_interrupted", retry_at: transportRetryAt, transport_interruptions: transportInterruptions, max_transport_retries: transportBackoff.length } : {}) } });
      } else if (continuationOutcome === "limit") {
        const noProgress = completionLimitReason === "no_progress";
        const providerUnavailable = completionLimitReason === "provider_unavailable";
        const missingWebTools = completionLimitReason === "missing_web_tools";
        const retryWebTools = missingWebTools ? agentWebTools(task) : [];
        // The prompt is shown to the user as-is: say what happened in plain
        // words; the internal completion issues stay on the event for audit.
        const openWork = (completionAssessment.missing_artifacts.length
          ? ` Still missing: ${completionAssessment.missing_artifacts.join(", ")}.`
          : "") + completionGateExplanation(completionAssessment.issues, summary);
        const gate = createAgentDagGate({
          dag,
          node,
          task,
          config: {
            gate_type: "input",
            category: COMPLETION_CONTRACT_GATE_CATEGORY,
            prompt: completionLimitReason === "tool_budget"
              ? `This step reached its ${task.budget.max_tool_rounds}-round tool budget. Completed work and files are saved. Continue with four more tool rounds, keep the partial result, or stop here.`
              : missingWebTools
              ? retryWebTools.length
                ? `This step has to search the web, but it was started without web tools, so another attempt the same way cannot work. Retry gives it its Agent's web tools (${retryWebTools.join(", ")}); you can also keep what it has so far, or stop here.`
                : "This step has to search the web, but neither the step nor its Agent has a web tool. Keep what it has so far or stop here, then give the step an Agent with web_search and web_fetch."
              : providerUnavailable
              ? `The model service stopped responding on this step. My Mate retried ${transportBackoff.length} ${transportBackoff.length === 1 ? "time" : "times"} and nothing was lost. Retry when the service is back, or stop here.`
              : noProgress
                ? `This step made no new progress on its last attempts.${openWork} Retry it, keep what it has produced so far, or stop here.`
                : `This step still has unfinished work after ${completionAttempts} attempts.${openWork} Retry it, keep what it has produced so far, or stop here.`,
            input_schema: {
              type: "object",
              properties: {
                // Offer only the choices that make sense: after an interruption
                // with no completed work there is nothing partial to keep.
                decision: { enum: providerUnavailable ? ["continue", "stop"] : missingWebTools && !retryWebTools.length ? ["accept_partial", "stop"] : ["continue", "accept_partial", "stop"] },
                max_completion_attempts: { type: "integer", minimum: completionAttempts + 1 },
                ...(completionLimitReason === "tool_budget" ? { max_tool_rounds: { type: "integer", minimum: task.budget.max_tool_rounds + 1 } } : {}),
              },
              required: ["decision"],
            },
            auto_resume: true,
          },
        });
        node.metadata = { ...node.metadata, completion_limit_gate_id: gate.gate_id };
        appendDagNodeEvent({ dag, node, type: "node.completion.limit_reached", payload: { gate_id: gate.gate_id, attempt: completionAttempts, max_attempts: maxCompletionAttempts, issues: completionAssessment.issues, limit_reason: completionLimitReason ?? "completion_attempt_limit", ...(providerUnavailable ? { transport_interruptions: transportInterruptions } : {}) } });
        appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, reason: providerUnavailable ? "provider_unavailable" : missingWebTools ? "missing_web_tools" : noProgress ? "completion_no_progress" : "completion_attempt_limit" } });
      } else if (continuationOutcome === "blocked") {
        // If the turn was actually defeated by missing Workspace write
        // authorization (not by semantic incompleteness), convert the dead
        // blocked state into a resolvable workspace_authorization Gate.
        const workspaceAuthorizationFailed = !workspaceWriteAuthorizedForDag(dag) &&
          nodeNeedsWorkspaceAuthorization(dag, node) &&
          listConversationActions(session.session_id).some((action) =>
            typeof action.error_code === "string" && WORKSPACE_AUTHORIZATION_ERROR_CODES.has(action.error_code)
          );
        if (workspaceAuthorizationFailed) {
          const recovery = workspaceFailureForSession(session.session_id, WORKSPACE_AUTHORIZATION_ERROR_CODES);
          if (recovery) {
            task.context = {
              ...task.context,
              workspace_recovery: {
                reason: "workspace_authorization_required",
                instruction: "Resume from persisted Workspace state after authorization. Do not repeat successful actions.",
                ...recovery,
              },
            };
            saveAgentTask(task, { recovery: true });
          }
          ensureWorkspaceAuthorizationGate(this, dag, node, task, "execution_blocked");
        } else {
          // A semantic block is a real recovery decision, not an invisible
          // waiting state. Persist a Gate so the user can retry after the
          // evidence channel recovers, accept the recorded partial result, or
          // stop the branch. Without this Gate the scheduler intentionally
          // holds dependants, but the UI has no action that can release it.
          const gate = createAgentDagGate({
            dag,
            node,
            task,
            config: {
              gate_type: "input",
              category: completionAssessment.artifact_authorization ? ARTIFACT_AUTHORIZATION_GATE_CATEGORY : COMPLETION_CONTRACT_GATE_CATEGORY,
              prompt: completionRecoveryPrompt(completionAssessment, completionAttempts),
              input_schema: {
                type: "object",
                properties: { decision: { enum: ["continue", "accept_partial", "stop"] } },
                required: ["decision"],
              },
              auto_resume: true,
            },
          });
          node.metadata = {
            ...node.metadata,
            completion_limit_gate_id: gate.gate_id,
            completion_decision_result_id: savedResult.result_id,
            completion_decision_execution_generation: Number(agentRun.metadata.execution_generation || 0),
            recovery_reason: completionRecoveryReason(completionAssessment),
            recovery_retryable: true,
          };
          appendDagNodeEvent({ dag, node, type: "node.waiting_human", payload: { gate_id: gate.gate_id, gate_type: gate.gate_type, prompt: gate.prompt, agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, reason: "completion_contract_blocked", recovery_reason: completionRecoveryReason(completionAssessment), issues: completionAssessment.issues } });
        }
      } else if (continuationOutcome === "failed") {
        appendDagNodeEvent({
          dag,
          node,
          type: "node.failed",
          payload: { agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, reason: "agent_reported_failure", issues: completionAssessment.issues },
        });
      } else {
        appendDagNodeEvent({
          dag,
          node,
          type: accepted ? "node.completed" : "node.waiting_human",
          payload: { agent_run_id: agentRun.agent_run_id, child_session_id: session.session_id, accepted, artifact_count: artifacts.length },
        });
      }
      const activeNode = dag.nodes.find((candidate) => candidate.node_id === node.node_id);
      if (activeNode && activeNode !== node) Object.assign(activeNode, node);
      Object.assign(dag, this.saveDag(dag, { recovery: continuationOutcome === "repeat" }));
      });
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: session.session_id,
        status: continuationOutcome === "failed"
          ? "failed"
          : continuationOutcome === "repeat"
            ? schedulingSliceReached ? "started" : "incomplete"
            : continuationOutcome === "limit" || continuationOutcome === "blocked"
              ? "waiting_human"
              : "completed",
        summary: continuationOutcome === "repeat"
          ? schedulingSliceReached
            ? `${task.title}: saved this scheduling slice; continuing the same Agent conversation within its authorized budget.`
            : transportRetryAt
            ? `${task.title}: the model service did not respond. Retrying automatically (${transportInterruptions}/${transportBackoff.length}).`
            : `${task.title} is incomplete; continuation attempt ${completionAttempts + 1}/${maxCompletionAttempts} was scheduled.`
          : summary,
      });
      if (continuationOutcome === "completed" && accepted) await this.options.onNodeCompleted?.({
        sessionId: session.session_id,
        dagId: dag.dag_id,
        nodeId: node.node_id,
        summary,
        reviewerAccepted: node.role === "reviewer" && accepted,
      });
    } catch (error) {
      flushNarrativeDelta();
      flushReasoningDelta();
      const message = error instanceof Error ? error.message : "Sub Agent execution failed.";
      const taskControlCode = signalCode(nodeController.signal);
      if (taskControlCode === "subagent_task_paused" || taskControlCode === "subagent_task_cancelled") {
        const latest = getAgentDag(dag.workspace_id, dag.dag_id);
        if (latest) {
          const existingNodes = new Map(dag.nodes.map((candidate) => [candidate.node_id, candidate]));
          const nodes = latest.nodes.map((candidate) => Object.assign(existingNodes.get(candidate.node_id) || candidate, candidate));
          Object.assign(dag, latest, { nodes });
        }
        const controlledTask = getAgentTask(dag.workspace_id, task.task_id);
        if (controlledTask) Object.assign(task, controlledTask);
        agentRun.status = taskControlCode === "subagent_task_cancelled" ? "cancelled" : "waiting_human";
        agentRun.error_code = taskControlCode;
        agentRun.error_message = message;
        agentRun.finished_at = nowIso();
        saveAgentRun(agentRun, { recovery: true });
        if (subAgentSessionId) updateSubAgentSessionLifecycle({ sessionId: subAgentSessionId, status: agentRun.status, objective: task.objective, summary: message, taskStatus: task.status });
        await this.emitNodeActivity(dag, node, task, { agentRunId: agentRun.agent_run_id, childSessionId: subAgentSessionId, status: taskControlCode === "subagent_task_cancelled" ? "cancelled" : "waiting_human", summary: message });
        return;
      }
      const paused = isManualPauseSignal(dagSignal) || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "paused";
      if (paused) {
        const pausedDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (pausedDag?.status === "paused") Object.assign(dag, pausedDag);
        // The durable pause transition has already returned the task/node to
        // the queued frontier.  Keep this bounded attempt auditable as an
        // interruption, without overwriting the frontier as cancelled/failed.
        agentRun.status = "waiting_human";
        agentRun.error_code = "agent_dag_paused";
        agentRun.error_message = message.slice(0, 2_000);
        agentRun.finished_at = nowIso();
        agentRun.metadata = {
          ...agentRun.metadata,
          interruption: { kind: "manual_pause", paused_at: nowIso() },
        };
        saveAgentRun(agentRun);
        if (subAgentSessionId) {
          updateSubAgentSessionLifecycle({
            sessionId: subAgentSessionId,
            status: "waiting_human",
            objective: task.objective,
            summary: "Task paused and saved for resume.",
            taskStatus: "queued",
          });
        }
        recordRunEvent(
          "agent.progress",
          "waiting",
          `${task.title} paused and saved for resume.`,
          { interruption: "manual_pause", error_code: "agent_dag_paused" },
          `agent.paused:${agentRun.agent_run_id}`,
        );
        await this.emitNodeActivity(dag, node, task, {
          agentRunId: agentRun.agent_run_id,
          childSessionId: subAgentSessionId,
          status: "waiting_human",
          summary: `${task.title} paused and saved for resume.`,
        });
        return;
      }
      const dagAbortCode = signalCode(dagSignal);
      const ownerLossCode = dagAbortCode === "agent_dag_lease_lost" || dagAbortCode === "agent_dag_authority_lost"
        ? dagAbortCode
        : (error as { code?: string })?.code === "agent_dag_lease_lost" || (error as { code?: string })?.code === "agent_dag_authority_lost"
          ? (error as { code: "agent_dag_lease_lost" | "agent_dag_authority_lost" }).code
          : null;
      const leaseLost = ownerLossCode === "agent_dag_lease_lost";
      const cancelled = dagAbortCode === "agent_dag_cancelled" || (error as { code?: string })?.code === "agent_dag_cancelled" || getAgentDag(dag.workspace_id, dag.dag_id)?.status === "cancelled";
      if (ownerLossCode) {
        ownershipLost = true;
        // Recovery owns the durable transition for the interrupted attempt.
        // The stale Runner must not mark its node failed or write its old
        // AgentRun after the Supervisor has moved the frontier to replay.
        throw Object.assign(new Error(ownerLossCode === "agent_dag_lease_lost"
          ? "Agent DAG execution lease was lost."
          : "Agent DAG workflow authority was lost."), {
          code: ownerLossCode,
          recoverable: true,
        });
      }
      if (cancelled) {
        const cancelledDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (cancelledDag?.status === "cancelled") Object.assign(dag, cancelledDag);
      }
      if (!cancelled && signalCode(nodeController.signal) === RUNTIME_BUDGET_ABORT_CODE) {
        flushNarrativeDelta();
        await pauseNodeForRuntimeBudget(this, {
          dag, node, task, agentRun, childSessionId: subAgentSessionId, partialText: partialOutputText,
          budgetSeconds: dispatchRuntimeSeconds, usedSeconds: Math.ceil((Date.now() - startedAt) / 1000),
          recordRunEvent,
        });
        await this.emitNodeActivity(dag, node, task, {
          agentRunId: agentRun.agent_run_id,
          childSessionId: subAgentSessionId,
          status: "waiting_human",
          summary: `${task.title} reached its runtime budget and is waiting for a decision.`,
        });
        return;
      }
      workspaceRuntimeFailure ||= subAgentSessionId ? workspaceRuntimeFailureForSession(subAgentSessionId) : null;
      const errorWorkspaceCode = typeof (error as { workspace_error_code?: unknown })?.workspace_error_code === "string"
        ? String((error as { workspace_error_code: string }).workspace_error_code)
        : null;
      const runtimeBlocked = !cancelled && Boolean(workspaceRuntimeFailure || (errorWorkspaceCode && RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES.has(errorWorkspaceCode)));
      if (!workspaceRuntimeFailure && runtimeBlocked && errorWorkspaceCode) {
        workspaceRuntimeFailure = {
          failed_action: {
            action_id: typeof (error as { action_id?: unknown })?.action_id === "string" ? String((error as { action_id: string }).action_id) : agentRun.agent_run_id,
            tool_name: "workspace_run_command",
            error_code: errorWorkspaceCode,
          },
          successful_actions: [],
        };
      }
      const failure = classifyAgentDagExecutionFailure({
        cancelled,
        workspaceRuntimeErrorCode: runtimeBlocked ? workspaceRuntimeFailure!.failed_action.error_code : null,
        timedOut: !cancelled && !leaseLost && nodeController.signal.aborted,
        error: leaseLost ? dagSignal.reason : error,
      });
      const failureErrorCode = failure.errorCode;
      const providerBlocked = failure.disposition === "provider_configuration";
      // Another Runner may have completed this node while this stale attempt
      // was unwinding its provider/error path.  Do not overwrite that durable
      // terminal result with a late failure; adopt the persisted projection and
      // let the owner continue the DAG.
      const persistedDagAfterFailure = getAgentDag(dag.workspace_id, dag.dag_id);
      const persistedNodeAfterFailure = persistedDagAfterFailure?.nodes.find((candidate) => candidate.node_id === node.node_id);
      const persistedTaskAfterFailure = getAgentTask(dag.workspace_id, task.task_id);
      if (persistedNodeAfterFailure && persistedTaskAfterFailure &&
        ["completed", "skipped"].includes(persistedTaskAfterFailure.status) &&
        (node.status !== persistedTaskAfterFailure.status || task.status !== persistedTaskAfterFailure.status)) {
        Object.assign(dag, persistedDagAfterFailure);
        ownershipLost = true;
        return;
      }
      captureDagNodeEvidence({ dag, node, kind: "output", value: { error_code: failureErrorCode, message, cancelled, provider_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked } });
      runJsonStorageTransaction(() => {
      task.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed";
      node.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed";
      node.metadata = {
        ...node.metadata,
        error_code: failureErrorCode,
        error_message: message.slice(0, 2_000),
        ...(providerBlocked ? {
          blocked_reason: "provider_configuration",
          provider_configuration_block: {
            error_code: failureErrorCode,
            message: message.slice(0, 2_000),
            blocked_at: nowIso(),
          },
        } : {}),
      };
      if (runtimeBlocked && workspaceRuntimeFailure) {
        ensureWorkspaceRuntimeGate(this, dag, node, task, workspaceRuntimeFailure, "execution_error");
      } else if (providerBlocked) {
        ensureProviderConfigurationGate(this, dag, node, task, failureErrorCode, message);
      }
      agentRun.status = cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed";
      agentRun.error_code = failureErrorCode;
      agentRun.error_message = message.slice(0, 2_000);
      agentRun.finished_at = providerBlocked || runtimeBlocked ? null : nowIso();
      saveAgentRun(agentRun);
      saveAgentTask(task);
      if (subAgentSessionId) {
        updateSubAgentSessionLifecycle({
          sessionId: subAgentSessionId,
          status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed",
          objective: task.objective,
          summary: message,
          taskStatus: task.status,
        });
      }
      recordRunEvent(
        cancelled ? "agent.cancelled" : providerBlocked || runtimeBlocked ? "agent.progress" : "agent.failed",
        cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting" : "failed",
        cancelled ? `${task.title} was cancelled.` : providerBlocked ? `${task.title} is waiting for Provider configuration.` : runtimeBlocked ? `${task.title} is waiting for the isolated Workspace runtime.` : message,
        { error_code: agentRun.error_code, provider_configuration_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked },
        `${cancelled ? "agent.cancelled" : providerBlocked ? "agent.provider_blocked" : runtimeBlocked ? "agent.workspace_runtime_blocked" : "agent.failed"}:${agentRun.agent_run_id}`,
      );
      saveAgentResult({ task_id: task.task_id, agent_run_id: agentRun.agent_run_id, producer_node_id: node.node_id, producer_task_id: task.task_id, status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "blocked" : "failed", summary: message, output: subAgentSessionId ? { session_id: subAgentSessionId } : {}, artifact_refs: [], verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { provider_configuration_blocked: providerBlocked, workspace_runtime_blocked: runtimeBlocked } }, error_code: agentRun.error_code });
      appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: task.task_id, messageType: cancelled ? "task.cancel" : providerBlocked || runtimeBlocked ? "task.blocked" : "task.failed", fromAgentRunId: agentRun.agent_run_id, toAgentRunId: parentRun?.agent_run_id || null, correlationId: task.task_id, causationId: null, idempotencyKey: `${cancelled ? "task.cancel" : providerBlocked ? "task.provider_blocked" : runtimeBlocked ? "task.workspace_runtime_blocked" : "task.failed"}:${agentRun.agent_run_id}`, payload: { error_code: agentRun.error_code, message, reason: providerBlocked ? "provider_configuration" : runtimeBlocked ? "workspace_runtime_unavailable" : undefined }, artifactRefs: [] });
      appendDagNodeEvent({ dag, node, type: providerBlocked || runtimeBlocked ? "node.waiting_human" : "node.failed", payload: { agent_run_id: agentRun.agent_run_id, error_code: agentRun.error_code, cancelled, message, reason: providerBlocked ? "provider_configuration" : runtimeBlocked ? "workspace_runtime_unavailable" : undefined } });
      const activeNode = dag.nodes.find((candidate) => candidate.node_id === node.node_id);
      if (activeNode && activeNode !== node) Object.assign(activeNode, node);
      this.saveDag(dag);
      });
      await this.emitNodeActivity(dag, node, task, {
        agentRunId: agentRun.agent_run_id,
        childSessionId: subAgentSessionId,
        status: cancelled ? "cancelled" : providerBlocked || runtimeBlocked ? "waiting_human" : "failed",
        summary: message,
      });
    } finally {
      clearTimeout(timeout);
      if (this.taskControllers.get(task.task_id) === nodeController) this.taskControllers.delete(task.task_id);
      dagSignal.removeEventListener("abort", cancelNode);
      if (isManualPauseSignal(dagSignal)) {
        const pausedDag = getAgentDag(dag.workspace_id, dag.dag_id);
        if (pausedDag?.status === "paused" || pausedDag?.status === "ready") {
          Object.assign(dag, pausedDag);
        }
        return;
      }
      if (ownershipLost || signalCode(dagSignal) === "agent_dag_lease_lost" || signalCode(dagSignal) === "agent_dag_authority_lost") {
        const persisted = getAgentDag(dag.workspace_id, dag.dag_id);
        if (persisted) Object.assign(dag, persisted);
      } else {
        const attemptRuntimeSeconds = Math.ceil((Date.now() - startedAt) / 1000);
        dag.budget_usage.runtime_seconds += attemptRuntimeSeconds;
        if (ordinaryCompletion) {
          node.metadata.completion_runtime_consumed_seconds = consumedRuntimeSeconds + attemptRuntimeSeconds;
        }
        if (!projectedAgentRunUsage(agentRun, dag.session_id) && (usedTokens > 0 || usedToolRounds > 0)) {
          const evidence = agentRun.metadata.usage_summary && typeof agentRun.metadata.usage_summary === "object"
            ? agentRun.metadata.usage_summary as Record<string, unknown>
            : {};
          agentRun.metadata = {
            ...agentRun.metadata,
            usage_summary: {
              ...evidence,
              source: "provider_evidence_fallback",
              input_tokens: Math.max(0, usedTokens),
              reported_input_tokens: 0,
              estimated_input_tokens: Math.max(0, usedTokens),
              output_tokens: 0,
              total_tokens: Math.max(0, usedTokens),
              tool_rounds: Math.max(0, usedToolRounds),
              input_token_accounting: "estimated",
              estimated_cost_usd: usedEstimatedCostUsd > 0 ? usedEstimatedCostUsd : null,
              cost_status: usageCostStatus(usedTokens, usedEstimatedCostUsd > 0 ? usedEstimatedCostUsd : null),
            } satisfies AgentRunUsageProjection,
          };
          saveAgentRun(agentRun, { recovery: agentRun.status !== "running" });
        }
        reconcileAgentDagUsage(dag);
        dag.updated_at = nowIso();
        this.saveDag(dag);
      }
    }
  }
}
