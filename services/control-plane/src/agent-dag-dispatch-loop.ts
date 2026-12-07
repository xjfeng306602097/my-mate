// Owned DAG dispatch loop: lease, frontier scheduling, concurrency and wakeups.
import type { AgentDagRunnerHost } from "./agent-dag-host.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { appendAgentMessage, assertAgentDagGraphAcyclic, assertAgentDagReworkPolicies, cancelAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, reconcileInterruptedAgentDagNodes, recoverInterruptedAgentDags, saveAgentDag, saveAgentTask } from "./agent-orchestration-store.js";
import { createAgentRun, listAgentRuns, saveAgentRun } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { isQuorumAbsorbedFailure } from "./agent-dag-quorum-policy.js";
import { artifactWorkerErrorCodeForDag, hasPendingArtifactWorkerPreflightBlock, runDagArtifactWorkerPreflight } from "./agent-dag-artifact-preflight.js";
import { runJsonStorageTransaction } from "./storage-backend.js";
import { withWorkflowRuntimeRelationalTransaction } from "./relational/workflow/primary-store.js";
import type { AgentDagRecord } from "./types.js";
import { nowIso } from "./utils.js";
import { releaseWorkflowAuthorityClaim, renewWorkflowAuthorityClaim, type WorkflowAuthorityClaim } from "./workflow-authority-store.js";
import { recordDagExecution, recordDagRecovery } from "./control-plane-metrics.js";
import { taskToolRoundAllocation } from "./agent-task-execution-policy.js";
import { estimateAgentTaskCost, estimateAgentTaskTokenBudget } from "./agent-execution-cost.js";
import { dagCompletionIssues } from "./agent-dag-acceptance.js";
import { AgentDagBudgetReservation, reserveAgentDagBudget, commitAgentDagBudgetReservation, releaseAgentDagBudgetReservation, reconcileDispatchedAgentDagBudgetReservations, renewAgentDagBudgetReservations } from "./agent-dag-budget-store.js";
import { waitForRetryWindow } from "./agent-dag-completion.js";
import { appendAgentDagEvent } from "./agent-dag-event-store.js";
import { fanoutConcurrency, latestMainAgentRun, rootSessionIdForDag } from "./agent-dag-fanout.js";
import { computeFrontier } from "./agent-dag-frontier.js";
import { workspaceAuthorizationHoldApplies, ensureWorkspaceAuthorizationGate, blockAmbiguousDispatches, ensureReviewRejectionGates, applyResolvedHumanGates, hasActionableWaitingHumanWakeup } from "./agent-dag-gates.js";
import { AgentDagExecutionLease, renewAgentDagLease, releaseAgentDagLease } from "./agent-dag-lease-store.js";
import { pendingBusinessRework, applyBusinessRework, requeueRetryableFailures, requeueRejectedReviews } from "./agent-dag-recovery.js";
import { assignAtPath, reconcileCompletedNodeState, evaluateCondition, persistResolvedRoutes, explicitRouteState, unmatchedRouteSources, retryNotBefore } from "./agent-dag-routing.js";
import { WORKSPACE_AUTHORIZATION_GATE_CATEGORY, activeLeaseByDagId, activeAuthorityByDagId, activeControllerByDagId, MAX_RENEW_FAILURES, signalCode, activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { appendDagNodeEvent, dependenciesSatisfied, dependenciesResolved, requiresAgentExecution, unsupportedDependencyReaderNodeIds } from "./agent-dag-scheduler.js";
import { nodeNeedsWorkspaceAuthorization } from "./agent-dag-task-context.js";
import { projectedAgentRunUsage, reconcileAgentDagUsage } from "./agent-dag-usage-loop.js";

export async function runOwnedDag(host: AgentDagRunnerHost, input: { workspaceId: string; dagId: string }, dag: AgentDagRecord,
  lease: AgentDagExecutionLease, authority: WorkflowAuthorityClaim): Promise<Record<string, unknown>> {
  host.running.add(dag.dag_id);
  host.activeDags.set(dag.dag_id, dag);
  const controller = new AbortController();
  host.controllers.set(dag.dag_id, controller);
  activeControllerByDagId.set(dag.dag_id, controller);
  let activeLease: AgentDagExecutionLease | null = lease;
  let activeAuthority: WorkflowAuthorityClaim | null = authority;
  let finishedDagStatus: AgentDagRecord["status"] | null = null;
  host.activeLeases.set(dag.dag_id, activeLease);
  host.activeAuthorities.set(dag.dag_id, activeAuthority);
  activeLeaseByDagId.set(dag.dag_id, activeLease);
  activeAuthorityByDagId.set(dag.dag_id, activeAuthority);
  let renewFailures = 0;
  const heartbeat = setInterval(() => {
    if (!activeLease) return;
    const renewed = renewAgentDagLease(activeLease, host.leaseTtlMs);
    if (renewed.ok) {
      activeLease = renewed.lease;
      renewFailures = 0;
      host.activeLeases.set(dag.dag_id, activeLease);
      activeLeaseByDagId.set(dag.dag_id, activeLease);
    } else if (renewed.reason === "mismatch") {
      // A newer owner fenced or released this lease. Fatal: abort the run
      // (and any in-flight provider round) without waiting for more ticks.
      renewFailures = MAX_RENEW_FAILURES;
    } else {
      // The lease file could not be read (transient I/O). A single miss is
      // not proof of loss — only abort after consecutive failures.
      renewFailures += 1;
    }
    if (activeLease?.cancel_requested_at && !controller.signal.aborted) {
      const reason = activeLease.cancel_reason || "Agent DAG cancellation requested.";
      const cancelled = cancelAgentDag(dag.workspace_id, dag.dag_id, reason, {
        fenceForDag: (dagId) => dagId === dag.dag_id && activeLease
          ? { lease_id: activeLease.lease_id, fencing_token: activeLease.fencing_token }
          : undefined,
      });
      Object.assign(dag, cancelled);
      controller.abort(Object.assign(new Error(reason), { code: "agent_dag_cancelled" }));
    }
    // Reservations guard remaining in-flight budget and must remain live for
    // the same fenced owner while sibling nodes are still running.
    if (activeLease) renewAgentDagBudgetReservations({ dagId: dag.dag_id, ownerId: host.ownerId, ttlMs: host.leaseTtlMs });
    if (renewFailures >= MAX_RENEW_FAILURES && !controller.signal.aborted) {
      controller.abort(Object.assign(new Error("Agent DAG execution lease was lost."), {
        code: "agent_dag_lease_lost",
        recoverable: true,
      }));
    }
    if (activeAuthority) {
      const renewedAuthority = renewWorkflowAuthorityClaim(activeAuthority, host.leaseTtlMs);
      if (renewedAuthority.ok) {
        activeAuthority = renewedAuthority.claim;
        host.activeAuthorities.set(dag.dag_id, activeAuthority);
        activeAuthorityByDagId.set(dag.dag_id, activeAuthority);
      } else if (renewedAuthority.reason === "mismatch") {
        controller.abort(Object.assign(new Error("Workflow authority claim was lost."), {
          code: "agent_dag_authority_lost",
          recoverable: true,
        }));
      }
    }
  }, Math.max(50, Math.floor(host.leaseTtlMs / 3)));
  // Refresh after acquiring workflow authority, which can perform synchronous
  // storage work. Keep the heartbeat referenced until this run is drained.
  const initialRenew = renewAgentDagLease(activeLease, host.leaseTtlMs);
  if (initialRenew.ok) {
    activeLease = initialRenew.lease;
    host.activeLeases.set(dag.dag_id, activeLease);
    activeLeaseByDagId.set(dag.dag_id, activeLease);
  } else {
    controller.abort(Object.assign(new Error("Agent DAG execution lease was lost during startup."), {
      code: "agent_dag_lease_lost",
      recoverable: true,
    }));
  }
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    const unsupportedReaderNodes = unsupportedDependencyReaderNodeIds(dag, host.turnDispatcher);
    if (unsupportedReaderNodes.length) {
      throw Object.assign(new Error(`Agent turn dispatcher ${host.turnDispatcher.kind} cannot read pinned dependency results for node(s): ${unsupportedReaderNodes.join(", ")}.`), {
        code: "agent_dependency_result_reader_capability_unavailable",
        dispatcher_kind: host.turnDispatcher.kind,
        execution_boundary: host.turnDispatcher.executionBoundary,
        node_ids: unsupportedReaderNodes,
      });
    }
    const budgetRecovery = activeLease
      ? reconcileDispatchedAgentDagBudgetReservations({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          ownerId: host.ownerId,
          leaseId: activeLease.lease_id,
          fencingToken: activeLease.fencing_token,
          ttlMs: host.leaseTtlMs,
        })
      : undefined;
    if (budgetRecovery?.unknown_reservation_ids.length) {
      blockAmbiguousDispatches(host, dag, budgetRecovery.unknown_reservation_ids);
      return { ok: true, dag_id: dag.dag_id, status: "waiting_human", recovery_pending: true, reservation_ids: budgetRecovery.unknown_reservation_ids };
    }
    const reattachReservationIds = new Set(budgetRecovery?.reattach_reservation_ids || []);
    // This Runner holds the lease and has dispatched nothing yet, so a node
    // still marked running or accepted belongs to an owner that is gone
    // (its lease can expire between the recovery scan and this takeover).
    // Settle or requeue it now: left alone it never enters the frontier and
    // its dependants were failed as a scheduler deadlock (agent_dag_f96d1b42).
    if (activeLease && dag.nodes.some((node) => node.status === "running" || node.status === "accepted")) {
      const orphanLease = activeLease;
      runJsonStorageTransaction(() => {
        const orphaned = reconcileInterruptedAgentDagNodes({ dag, lease: orphanLease, reattachReservationIds });
        if (!orphaned.changed) return;
        dag.revision += 1;
        dag.updated_at = nowIso();
        Object.assign(dag, saveAgentDag(dag, {
          recovery: true,
          terminalEvidence: orphaned.terminalEvidence,
          fence: { lease_id: orphanLease.lease_id, fencing_token: orphanLease.fencing_token },
        }));
      });
      recordDagRecovery("lease_lost");
    }
    // Existing persisted records may predate durable graph validation. Fail
    // them once rather than repeatedly releasing the lease with no frontier.
    assertAgentDagGraphAcyclic(dag);
    assertAgentDagReworkPolicies(dag);
    reconcileCompletedNodeState(dag);
    reconcileAgentDagUsage(dag);
    if (
      dag.status === "waiting_human" &&
      Boolean(dag.blocking_reason) &&
      !hasActionableWaitingHumanWakeup(dag) &&
      hasPendingArtifactWorkerPreflightBlock(dag)
    ) {
      return {
        ok: true,
        dag_id: dag.dag_id,
        status: dag.status,
        nodes: dag.nodes,
        state: dag.state,
        state_revision: dag.state_revision,
        budget_usage: dag.budget_usage,
      };
    }
    runJsonStorageTransaction(() => {
      let mainAgentRun = latestMainAgentRun(dag);
      const historicalReviewRepair = dag.nodes.some((node) => node.metadata.historical_review_repair !== undefined);
      if (!mainAgentRun || ["completed", "cancelled", "failed"].includes(mainAgentRun.status)) {
        const priorMainAgentRunId = mainAgentRun?.agent_run_id || null;
        mainAgentRun = createAgentRun({
          workspaceId: dag.workspace_id,
          kind: "conversation",
          bindingSnapshot: dag.orchestrator_binding,
          sessionId: dag.session_id,
          workflowRunId: dag.dag_id,
          nodeRunId: null,
          parentAgentRunId: null,
          executionOrigin: priorMainAgentRunId ? "revision" : "initial",
          metadata: {
            agent_dag_id: dag.dag_id,
            root_orchestrator: true,
            provider_invocation: false,
            delegation_depth: dag.delegation_depth,
            ...(priorMainAgentRunId ? { supersedes_agent_run_id: priorMainAgentRunId } : {}),
            ...(priorMainAgentRunId && historicalReviewRepair ? { historical_review_repair_parent_run_id: priorMainAgentRunId } : {}),
          },
        });
      } else if (mainAgentRun.status === "waiting_human") {
        mainAgentRun.status = "running";
        mainAgentRun.finished_at = null;
        mainAgentRun.error_code = null;
        mainAgentRun.error_message = null;
        saveAgentRun(mainAgentRun);
      }
      dag.status = "running";
      dag.blocking_reason = null;
      dag.updated_at = nowIso();
      host.saveDag(dag);
    });
    let budgetLimitReason: string | null = null;
    let deadlockReason: string | null = null;
    let pricingAdmissionBlocked = false;
    let costAdmissionBlocked = false;
    const dagDeadlineMs = Date.now() + Math.max(
      0,
      dag.policy.max_runtime_seconds - dag.budget_usage.runtime_seconds,
    ) * 1_000;
    while (true) {
      await yieldToEventLoop();
      if (controller.signal.aborted) {
        const interrupted = getAgentDag(dag.workspace_id, dag.dag_id);
        if (interrupted?.status === "paused" || interrupted?.status === "cancelled") {
          Object.assign(dag, interrupted);
          break;
        }
        throw controller.signal.reason;
      }
      if (dag.nodes.length === 0) {
        deadlockReason = "The DAG has no executable nodes. Add tasks before starting execution.";
        break;
      }
      await applyResolvedHumanGates(host, dag);
      runJsonStorageTransaction(() => {
        applyBusinessRework(host, dag);
        host.saveDag(dag, { recovery: true });
      });
      const artifactPreflight = await runDagArtifactWorkerPreflight(host, dag);
      if (artifactPreflight.blocked) {
        break;
      }
      if (Date.now() >= dagDeadlineMs) {
        budgetLimitReason = "The DAG exhausted its runtime budget before all required work completed.";
        break;
      }
      if (dag.policy.max_cost_usd != null
        && dag.budget_usage.cost_status === "complete"
        && dag.budget_usage.estimated_cost_usd >= dag.policy.max_cost_usd
        && dag.nodes.some((node) => node.status === "queued" && requiresAgentExecution(node))) {
        budgetLimitReason = "The DAG reached its USD cost ceiling before all required work completed.";
        break;
      }
      const routeEvents = persistResolvedRoutes(dag);
      const frontier = computeFrontier({
        nodes: dag.nodes,
        now: Date.now(),
        routeState: (node) => explicitRouteState(dag, node, routeEvents),
        dependenciesResolved: (node) => dependenciesResolved(dag, node),
        dependenciesSatisfied: (node) => dependenciesSatisfied(dag, node),
        retryNotBefore,
      });
      const dependencySkipped = frontier.dependencySkipped;
      for (const node of dependencySkipped) {
        const task = getAgentTask(dag.workspace_id, node.task_id);
        const unmatchedRoutes = unmatchedRouteSources(dag, node, routeEvents);
        const skippedReason = unmatchedRoutes.length
          ? "upstream_route_not_selected"
          : "dependency_not_satisfied";
        node.status = "skipped";
        node.metadata = {
          ...node.metadata,
          skipped_reason: skippedReason,
          skipped_at: nowIso(),
          ...(unmatchedRoutes.length
            ? {
              route_failure: true,
              route_source_node_ids: unmatchedRoutes.map((event) => event.payload.source_node_id),
              route_event_ids: unmatchedRoutes.map((event) => event.event_id),
            }
            : {}),
        };
        if (task) { task.status = "skipped"; saveAgentTask(task); }
        appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: node.task_id, messageType: "task.progress", correlationId: node.task_id, idempotencyKey: `task.skipped:${node.node_id}`, payload: { state: "skipped", reason: skippedReason, ...(unmatchedRoutes.length ? { route_source_node_ids: unmatchedRoutes.map((event) => event.payload.source_node_id) } : {}) }, artifactRefs: [] });
        appendDagNodeEvent({ dag, node, type: "node.skipped", payload: { reason: skippedReason, ...(unmatchedRoutes.length ? { route_source_node_ids: unmatchedRoutes.map((event) => event.payload.source_node_id), route_event_ids: unmatchedRoutes.map((event) => event.event_id) } : {}) }, idempotencySuffix: String(dag.state_revision) });
      }
      const candidates = frontier.candidates;
      const waitingForRetry = frontier.waitingForRetry;
      const availableCandidates = frontier.availableCandidates;
      const skipped = availableCandidates.filter((candidate) => candidate.kind !== "condition" && candidate.kind !== "branch" && !evaluateCondition(candidate.condition, dag.state, dag));
      for (const node of skipped) {
        const task = getAgentTask(dag.workspace_id, node.task_id);
        node.status = "skipped";
        node.metadata = { ...node.metadata, skipped_reason: "condition_false", skipped_at: nowIso() };
        if (task) { task.status = "skipped"; saveAgentTask(task); }
        appendAgentMessage({ workspaceId: dag.workspace_id, dagId: dag.dag_id, taskId: node.task_id, messageType: "task.progress", correlationId: node.task_id, idempotencyKey: `task.skipped:${node.node_id}`, payload: { state: "skipped", reason: "condition_false" }, artifactRefs: [] });
        appendDagNodeEvent({ dag, node, type: "node.skipped", payload: { reason: "condition_false" }, idempotencySuffix: String(dag.state_revision) });
      }
      const ready = availableCandidates.filter((node) => node.status === "queued");
      if (!ready.length) {
        if (skipped.length || dependencySkipped.length) continue;
        if (waitingForRetry.length) {
          const nextRetryAt = Math.min(...waitingForRetry.map(retryNotBefore));
          try {
            await waitForRetryWindow(Math.max(0, nextRetryAt - Date.now()), controller.signal);
          } catch (error) {
            const refreshed = getAgentDag(dag.workspace_id, dag.dag_id);
            if (refreshed?.status === "cancelled" || refreshed?.status === "paused") {
              Object.assign(dag, refreshed);
              break;
            }
            throw error;
          }
          continue;
        }
        // A blocked node with a durable pending human gate deliberately
        // prevents its dependants from entering the frontier.  That is a
        // waiting state, not a scheduler deadlock: failing the dependants
        // here used to turn every human-gated DAG into a terminal failure
        // before the user could answer the gate.
        const hasPendingGate = listAgentDagGates(dag.workspace_id, dag.dag_id)
          .some((gate) => gate.status === "pending");
        const hasUnroutedBlock = dag.nodes.some((node) =>
          node.status === "blocked" && node.metadata.block_routed !== true,
        );
        if (hasPendingGate || hasUnroutedBlock) break;
        // Work another writer still marks as in flight is not a deadlock;
        // the next run reconciles it under this DAG's lease.
        if (dag.nodes.some((node) => node.status === "running" || node.status === "accepted")) break;
        const stranded = dag.nodes.filter((node) => node.status === "queued");
        if (stranded.length) {
          deadlockReason = `No schedulable frontier remains for queued node(s): ${stranded.map((node) => node.node_id).join(", ")}.`;
          for (const node of stranded) {
            node.status = "failed";
            node.metadata = { ...node.metadata, failure_code: "agent_dag_deadlock", failure_message: deadlockReason, failed_at: nowIso() };
            const task = getAgentTask(dag.workspace_id, node.task_id);
            if (task && !["completed", "failed", "cancelled"].includes(task.status)) {
              task.status = "failed";
              saveAgentTask(task);
            }
          }
        }
        break;
      }
      // Workspace write pre-flight: hold ready nodes that need sandboxed
      // writes while the Workspace-owning Session lacks a sandbox-write
      // binding. A pending workspace_authorization Gate keeps the hold
      // resolvable; the DAG drops into waiting_human when the whole frontier
      // is held instead of burning a doomed execution turn.
      let runnable = ready;
      if (workspaceAuthorizationHoldApplies(host, dag)) {
        const held = ready.filter((node) => nodeNeedsWorkspaceAuthorization(dag, node));
        if (held.length) {
          for (const node of held) {
            const task = getAgentTask(dag.workspace_id, node.task_id);
            if (!task) continue;
            const alreadyPending = listAgentDagGates(dag.workspace_id, dag.dag_id).some((gate) =>
              gate.node_id === node.node_id && gate.status === "pending" && gate.category === WORKSPACE_AUTHORIZATION_GATE_CATEGORY
            );
            if (!alreadyPending) ensureWorkspaceAuthorizationGate(host, dag, node, task, "write_frontier");
          }
          runJsonStorageTransaction(() => {
            dag.updated_at = nowIso();
            host.saveDag(dag);
          });
          runnable = ready.filter((node) => !held.includes(node));
          if (!runnable.length) break;
        }
      }
      const remainingRuns = dag.policy.max_total_agent_runs - dag.budget_usage.agent_runs;
      const remainingToolRounds = Math.max(0, dag.policy.max_total_tool_rounds - dag.budget_usage.tool_rounds);
      const remainingTokens = dag.policy.max_total_tokens == null
        ? Infinity : Math.max(0, dag.policy.max_total_tokens - dag.budget_usage.tokens);
      const maxConcurrency = Math.max(0, Math.min(dag.policy.max_concurrency, remainingRuns));

      // Work-conserving scheduling (P2-A): drain the ready frontier through a
      // small pool instead of a wave/barrier, so a slot freed by a fast node is
      // back-filled immediately rather than waiting for the slowest in-flight
      // node.  Constraints mirror the old batch builder: only agent-backed
      // nodes count against `maxConcurrency`, fanout sources keep a per-source
      // concurrency cap, and each agent-backed node reserves its task's
      // tool-round budget up front. A fatal node rejection stops backfill,
      // aborts its siblings, and drains their cleanup before the Runner may
      // release the DAG lease.
      host.saveDag(dag, { recovery: true });
      const pending = [...runnable];
      const admittedNodeIds = new Set(pending.map((node) => node.node_id));
      let scheduledAny = false;
      let budgetAdmissionBlocked = false;
      let tokenAdmissionBlocked = false;
       await new Promise<void>((resolve, reject) => {
        let finished = false;
        let stopping = false;
        let firstError: unknown;
        let activeCount = 0;
        let activeAgentCount = 0;
        let reconciling = false;
        let reconcileRequested = false;
        let poolAgentRuns = remainingRuns;
        let poolToolRounds = remainingToolRounds;
        let poolTokens = remainingTokens;
        let poolCostUsd = dag.policy.max_cost_usd == null
          ? null
          : Math.max(0, dag.policy.max_cost_usd - Math.max(0, dag.budget_usage.estimated_cost_usd));
        pricingAdmissionBlocked = dag.policy.max_cost_usd != null && dag.budget_usage.agent_runs > 0 && dag.budget_usage.cost_status !== "complete";
        costAdmissionBlocked = false;
        const activeFanoutCounts = new Map<string, number>();
        const poolController = new AbortController();
        const poolSignal = AbortSignal.any([controller.signal, poolController.signal]);

        const refreshReadyFrontier = () => {
          const latest = getAgentDag(dag.workspace_id, dag.dag_id);
          if (!latest) return;
          const existingNodes = new Map(dag.nodes.map((node) => [node.node_id, node]));
          const nodes = latest.nodes.map((node) => {
            const existing = existingNodes.get(node.node_id);
            return existing ? Object.assign(existing, node) : node;
          });
          Object.assign(dag, latest, { nodes });
          if (dag.nodes.some((node) => pendingBusinessRework(host, dag, node))) return;
          const latestRoutes = persistResolvedRoutes(dag);
          const latestFrontier = computeFrontier({
            nodes: dag.nodes,
            now: Date.now(),
            routeState: (node) => explicitRouteState(dag, node, latestRoutes),
            dependenciesResolved: (node) => dependenciesResolved(dag, node),
            dependenciesSatisfied: (node) => dependenciesSatisfied(dag, node),
            retryNotBefore,
          });
          for (const candidate of latestFrontier.availableCandidates) {
            if (candidate.status !== "queued" || admittedNodeIds.has(candidate.node_id)) continue;
            if (candidate.kind !== "condition" && candidate.kind !== "branch" && !evaluateCondition(candidate.condition, dag.state, dag)) continue;
            if (workspaceAuthorizationHoldApplies(host, dag) && nodeNeedsWorkspaceAuthorization(dag, candidate)) continue;
            pending.push(candidate);
            admittedNodeIds.add(candidate.node_id);
          }
        };

        const releaseSlot = (requiresAgent: boolean, fanout: { sourceNodeId: string; limit: number } | null) => {
          activeCount -= 1;
          if (requiresAgent) activeAgentCount -= 1;
          if (fanout) activeFanoutCounts.set(fanout.sourceNodeId, Math.max(0, (activeFanoutCounts.get(fanout.sourceNodeId) || 0) - 1));
        };
        const finishWhenDrained = () => {
          if (finished || activeCount !== 0 || reconciling) return;
          finished = true;
          host.wakeups.delete(dag.dag_id);
          if (stopping) reject(firstError);
          else resolve();
        };
        const stopPool = (error: unknown) => {
          if (!stopping) {
            stopping = true;
            firstError = error;
            poolController.abort(error);
          }
        };
        const scheduleNext = () => {
          if (finished || stopping) return;
          refreshReadyFrontier();
          let idx = -1;
          let reservation: AgentDagBudgetReservation | null | undefined;
          // A reservation is acquired in the same synchronous scheduling
          // turn as the slot assignment. SQLite's write transaction makes
          // this admission atomic across runner processes.
          while (idx < 0 && pending.length) {
            reservation = null;
            const candidateIdx = pending.findIndex((node) => {
            const current = dag.nodes.find((candidate) => candidate.node_id === node.node_id);
            if (dag.nodes.some((source) => pendingBusinessRework(host, dag, source))) return false;
            if (!current || current.status !== "queued" || Date.now() >= dagDeadlineMs || controller.signal.aborted) return false;
            if (retryNotBefore(current) > Date.now() || (current.kind !== "condition" && current.kind !== "branch" && !evaluateCondition(current.condition, dag.state, dag))) return false;
            const route = explicitRouteState(dag, current, persistResolvedRoutes(dag));
            if (route.explicit ? !route.satisfied : !dependenciesSatisfied(dag, current)) return false;
            const requiresAgent = requiresAgentExecution(node);
            if (requiresAgent && activeAgentCount >= maxConcurrency) return false;
            if (requiresAgent && poolAgentRuns <= 0) return false;
            const fanout = fanoutConcurrency(node);
            if (fanout && (activeFanoutCounts.get(fanout.sourceNodeId) || 0) >= fanout.limit) return false;
             const candidateTask = requiresAgent ? getAgentTask(dag.workspace_id, node.task_id) : null;
             if (candidateTask && candidateTask.budget.max_tool_rounds > 0 && poolToolRounds <= 0) return false;
             const estimatedTokens = candidateTask ? estimateAgentTaskTokenBudget(candidateTask) : 0;
             if (estimatedTokens > poolTokens) {
               tokenAdmissionBlocked = true;
               return false;
             }
             const estimatedCost = candidateTask ? estimateAgentTaskCost(candidateTask) : null;
             if (requiresAgent && dag.policy.max_cost_usd != null) {
               if (pricingAdmissionBlocked || estimatedCost?.estimated_cost_usd == null) {
                 pricingAdmissionBlocked = true;
                 return false;
               }
               if (poolCostUsd !== null && estimatedCost.estimated_cost_usd > poolCostUsd) {
                 costAdmissionBlocked = true;
                 return false;
               }
             }
             const reserved = requiresAgent
               ? Math.min(candidateTask ? taskToolRoundAllocation(candidateTask, Number(node.metadata.tool_budget_consumed_rounds || 0)) : 0, poolToolRounds)
              : 0;
            if (reserved > poolToolRounds) return false;
            return true;
            });
            if (candidateIdx < 0) break;
            const candidate = pending[candidateIdx]!;
            const requiresAgent = requiresAgentExecution(candidate);
            if (requiresAgent) {
               const candidateTask = getAgentTask(dag.workspace_id, candidate.task_id);
               const requestedToolRounds = Math.min(candidateTask ? taskToolRoundAllocation(candidateTask, Number(candidate.metadata.tool_budget_consumed_rounds || 0)) : 0, poolToolRounds);
               const requestedTokens = candidateTask ? estimateAgentTaskTokenBudget(candidateTask) : 0;
               const estimatedCost = candidateTask ? estimateAgentTaskCost(candidateTask) : null;
               const priorGeneration = Number(candidate.metadata.execution_generation || 0);
              const reattachReservationId = `dag_budget_${dag.dag_id}_${candidate.node_id}_${priorGeneration}`;
              const generation = reattachReservationIds.has(reattachReservationId) ? priorGeneration : priorGeneration + 1;
              reservation = reserveAgentDagBudget({
                workspaceId: dag.workspace_id,
                dagId: dag.dag_id,
                ownerId: host.ownerId,
                idempotencyKey: `node:${candidate.node_id}:generation:${generation}`,
                reservationId: `dag_budget_${dag.dag_id}_${candidate.node_id}_${generation}`,
                nodeId: candidate.node_id,
                executionGeneration: generation,
                 reserved: {
                   agent_runs: 1,
                   tool_rounds: requestedToolRounds,
                   tokens: requestedTokens,
                   ...(estimatedCost?.estimated_cost_usd == null ? {} : { cost_usd: estimatedCost.estimated_cost_usd }),
                 },
                usage: dag.budget_usage,
                 limits: {
                   agent_runs: dag.policy.max_total_agent_runs,
                   tool_rounds: dag.policy.max_total_tool_rounds,
                   runtime_seconds: dag.policy.max_runtime_seconds,
                   tokens: dag.policy.max_total_tokens,
                   ...(dag.policy.max_cost_usd == null ? {} : { cost_usd: dag.policy.max_cost_usd }),
                 },
                ttlMs: Math.max(30_000, (candidateTask?.budget.max_runtime_seconds || 60) * 1_000 + 30_000),
              });
              if (reservation === null) {
                pending.splice(candidateIdx, 1);
                budgetAdmissionBlocked = true;
                continue;
              }
            }
            idx = candidateIdx;
          }
          if (idx < 0) return;
          const [scheduledNode] = pending.splice(idx, 1);
          // A sibling can complete between initial frontier discovery and
          // this back-fill slot. Completion refreshes dag.nodes from the
          // durable snapshot, so execute the current node object rather
          // than the detached queued-frontier reference.
          const node = dag.nodes.find((candidate) => candidate.node_id === scheduledNode.node_id) || scheduledNode;
          const nodeReservation = reservation;
          const requiresAgent = requiresAgentExecution(node);
          const fanout = fanoutConcurrency(node);
          const reserved = requiresAgent
            ? Math.min(taskToolRoundAllocation(getAgentTask(dag.workspace_id, node.task_id)!, Number(node.metadata.tool_budget_consumed_rounds || 0)), poolToolRounds)
            : 0;
          const scheduledTask = requiresAgent ? getAgentTask(dag.workspace_id, node.task_id) : null;
          const reservedTokens = nodeReservation?.reserved.tokens ?? (scheduledTask ? estimateAgentTaskTokenBudget(scheduledTask) : 0);
          const reservedCostUsd = nodeReservation?.reserved.cost_usd ?? (scheduledTask ? estimateAgentTaskCost(scheduledTask)?.estimated_cost_usd : null) ?? 0;
          const previousRuns = requiresAgent ? listAgentRuns(dag.workspace_id).filter((run) =>
            run.workflow_run_id === dag.dag_id && run.node_run_id === node.node_id) : [];
          const previousRunIds = new Set(previousRuns.map((run) => run.agent_run_id));
          const previousSessionUsage = new Map(previousRuns.filter((run) => run.session_id).map((run) => [
            run.session_id!, {
              usage: projectedAgentRunUsage(run, dag.session_id),
              actions: listConversationActions(run.session_id!).length,
            },
          ]));
          if (requiresAgent) activeAgentCount += 1;
          if (requiresAgent) poolAgentRuns -= 1;
          if (fanout) activeFanoutCounts.set(fanout.sourceNodeId, (activeFanoutCounts.get(fanout.sourceNodeId) || 0) + 1);
          poolToolRounds -= reserved;
          if (requiresAgent) {
            poolTokens -= reservedTokens;
            if (poolCostUsd !== null) poolCostUsd -= reservedCostUsd;
          }
          scheduledAny = true;
          activeCount += 1;
          void host.executeNode(dag, node, poolSignal, dagDeadlineMs, nodeReservation, reserved).then(
            () => {
              let settlementError: unknown = null;
              if (requiresAgent) {
                try {
                  const run = listAgentRuns(dag.workspace_id).find((candidate) =>
                    candidate.workflow_run_id === dag.dag_id && candidate.node_run_id === node.node_id &&
                    (!previousRunIds.has(candidate.agent_run_id) || candidate.agent_run_id === nodeReservation?.dispatch_binding?.agent_run_id));
                  const usage = run?.metadata?.usage_summary && typeof run.metadata.usage_summary === "object"
                    && !Array.isArray(run.metadata.usage_summary)
                    ? run.metadata.usage_summary as Record<string, unknown>
                    : null;
                  const baseline = run?.session_id && !previousRunIds.has(run.agent_run_id)
                    ? previousSessionUsage.get(run.session_id) : undefined;
                  const dispatchUsage = (field: "tool_rounds" | "total_tokens" | "estimated_cost_usd", fallback: number): number => {
                    if (!run) return 0;
                    const reported = usage?.[field];
                    const prior = usage?.source === "session_checkpoint_aggregate" && baseline?.usage?.source === "session_checkpoint_aggregate"
                      ? baseline.usage[field] : 0;
                    if (typeof reported === "number" && Number.isFinite(reported) && typeof prior === "number" &&
                      Number.isFinite(prior) && prior >= 0 && reported >= prior) return reported - prior;
                    return fallback;
                  };
                  const actionRounds = run?.session_id ? Math.max(0, listConversationActions(run.session_id).length - (baseline?.actions || 0)) : 0;
                  const actual = {
                    agent_runs: run ? 1 : 0,
                    tool_rounds: Math.max(dispatchUsage("tool_rounds", nodeReservation?.reserved.tool_rounds ?? reserved), actionRounds),
                    tokens: dispatchUsage("total_tokens", reservedTokens),
                    cost_usd: dispatchUsage("estimated_cost_usd", reservedCostUsd),
                    runtime_seconds: run?.started_at && run.finished_at
                      ? Math.max(0, Math.ceil((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1_000))
                      : 0,
                  };
                  if (nodeReservation) {
                    const committed = commitAgentDagBudgetReservation({ reservationId: nodeReservation.reservation_id, ownerId: host.ownerId, actual });
                    if (!committed) throw Object.assign(new Error("Budget reservation settlement was not accepted."), { code: "agent_dag_budget_settlement_failed" });
                  }
                  poolToolRounds += reserved - actual.tool_rounds;
                  poolTokens += reservedTokens - actual.tokens;
                  if (poolCostUsd !== null) poolCostUsd += reservedCostUsd - actual.cost_usd;
                } catch (error) {
                  settlementError = error;
                }
              }
              releaseSlot(requiresAgent, fanout);
              admittedNodeIds.delete(node.node_id);
              if (settlementError) stopPool(settlementError);
              if (!stopping) {
                reconcile();
              }
              finishWhenDrained();
            },
            (error) => {
              let settlementError: unknown = null;
              const ownerLost = (error as { code?: unknown })?.code === "agent_dag_lease_lost" ||
                (error as { code?: unknown })?.code === "agent_dag_authority_lost";
              // An owner-loss rejection can arrive after the Runtime Worker
              // accepted the durable turn. Keep its reservation for the
              // replacement lease to reconcile instead of erasing that
              // receipt and permitting a duplicate dispatch.
              if (nodeReservation && !ownerLost) {
                try {
                  const released = releaseAgentDagBudgetReservation({ reservationId: nodeReservation.reservation_id, ownerId: host.ownerId, reason: "node_execution_rejected" });
                  if (!released) throw Object.assign(new Error("Budget reservation release was not accepted."), { code: "agent_dag_budget_settlement_failed" });
                } catch (releaseError) {
                  settlementError = releaseError;
                }
              }
              releaseSlot(requiresAgent, fanout);
              stopPool(settlementError || error);
              finishWhenDrained();
            },
          );
          scheduleNext();
        };

        const reconcile = () => {
          if (finished || stopping) return;
          reconcileRequested = true;
          if (reconciling) return;
          reconciling = true;
          void (async () => {
            try {
              do {
                reconcileRequested = false;
                host.pendingWakeups.delete(dag.dag_id);
                refreshReadyFrontier();
                await applyResolvedHumanGates(host, dag);
                if (!stopping && !controller.signal.aborted) scheduleNext();
              } while (reconcileRequested && !stopping && !controller.signal.aborted);
            } catch (error) {
              stopPool(error);
            } finally {
              reconciling = false;
              finishWhenDrained();
            }
          })();
        };
        host.wakeups.set(dag.dag_id, reconcile);
        reconcile();
      });

      if (!scheduledAny) {
        budgetLimitReason = budgetAdmissionBlocked
          ? "The DAG budget is currently reserved by another runner or in-flight node."
          : pricingAdmissionBlocked
            ? "The DAG cannot safely admit work because exact pricing is unavailable for the selected route or prior usage."
            : costAdmissionBlocked
              ? "The next Agent Task would exceed the DAG USD cost ceiling."
              : tokenAdmissionBlocked
                ? "The DAG token ceiling is too small for the next required Agent Task."
                : remainingRuns <= 0
                  ? "The DAG exhausted its AgentRun budget before all required work completed."
                  : remainingToolRounds <= 0
                    ? "The DAG exhausted its tool-round budget before all required work completed."
                    : "No queued node fits within the remaining DAG execution budget.";
        break;
      }
      const retried = runJsonStorageTransaction(() => {
        const changed = requeueRetryableFailures(host, dag);
        if (changed) {
          dag.updated_at = nowIso();
          host.saveDag(dag, { recovery: true });
        }
        return changed;
      });
      if (retried) continue;
      const reworked = runJsonStorageTransaction(() => {
        const changed = requeueRejectedReviews(host, dag);
        if (changed) {
          dag.updated_at = nowIso();
          host.saveDag(dag, { recovery: true });
        }
        return changed;
      });
      if (reworked) continue;
      const refreshed = getAgentDag(dag.workspace_id, dag.dag_id);
      if (refreshed?.status === "cancelled" || refreshed?.status === "paused") { Object.assign(dag, refreshed); break; }
      if (dag.nodes.some((node) => pendingBusinessRework(host, dag, node))) continue;
      // Agent/tool budgets stop further provider-backed work, but a queued
      // control node (for example an End node restored from skipped during a
      // retry) consumes neither. Let it settle the graph before stopping.
      const queuedControlNodeRemains = dag.nodes.some((node) => node.status === "queued" && !requiresAgentExecution(node));
      const tokenBudgetExhausted = dag.policy.max_total_tokens != null && dag.budget_usage.tokens >= dag.policy.max_total_tokens;
      const costBudgetExhausted = dag.policy.max_cost_usd != null && dag.budget_usage.cost_status === "complete" && dag.budget_usage.estimated_cost_usd >= dag.policy.max_cost_usd;
      if (!queuedControlNodeRemains && (dag.budget_usage.agent_runs >= dag.policy.max_total_agent_runs || dag.budget_usage.tool_rounds >= dag.policy.max_total_tool_rounds || dag.budget_usage.runtime_seconds >= dag.policy.max_runtime_seconds || tokenBudgetExhausted || costBudgetExhausted)) {
        budgetLimitReason = dag.budget_usage.agent_runs >= dag.policy.max_total_agent_runs
          ? "The DAG exhausted its AgentRun budget before all required work completed."
          : dag.budget_usage.tool_rounds >= dag.policy.max_total_tool_rounds
            ? "The DAG exhausted its tool-round budget before all required work completed."
            : dag.budget_usage.runtime_seconds >= dag.policy.max_runtime_seconds
              ? "The DAG exhausted its runtime budget before all required work completed."
              : tokenBudgetExhausted
                ? "The DAG exhausted its token budget before all required work completed."
                : "The DAG reached its USD cost ceiling before all required work completed.";
        break;
      }
    }
    persistResolvedRoutes(dag);
    // Reconcile a late stale-runner failure before deriving the DAG terminal
    // status. A newer Runner may have durably completed the task while this
    // in-memory snapshot still carries the older failed node projection.
    for (const node of dag.nodes) {
      if (!["failed", "blocked", "cancelled"].includes(node.status)) continue;
      const durableTask = getAgentTask(dag.workspace_id, node.task_id);
      if (durableTask && ["completed", "skipped"].includes(durableTask.status)) {
        const durableResult = durableTask.status === "completed" && typeof node.metadata.completed_result_id !== "string"
          ? [...listAgentResults(node.task_id)].reverse().find((item) =>
              item.status === "completed" || (item.status === "partial" && Boolean(item.verification?.evidence?.partial_acceptance)),
            ) || null
          : null;
        node.status = durableTask.status;
        node.metadata = {
          ...node.metadata,
          ...(durableResult ? {
            completed_result_id: durableResult.result_id,
            ...(durableResult.status === "partial" ? { completion_partial_accepted: true } : {}),
          } : {}),
          stale_runner_reconciled_at: nowIso(),
        };
      }
    }
    const routeFailureNodes = dag.nodes.filter((node) => node.metadata.route_failure === true);
    const routeFailureReason = routeFailureNodes.length
      ? `No outgoing route matched the completed upstream node for ${routeFailureNodes.map((node) => node.name).join(", ")}.`
      : null;
    const quorumAbsorbedFailureIds = dag.nodes
      .filter((node) => node.status === "failed" && node.metadata.failure_routed !== true && isQuorumAbsorbedFailure(dag, node))
      .map((node) => node.node_id);
    if (quorumAbsorbedFailureIds.length) {
      assignAtPath(dag.state, "_control.quorum_coverage", {
        absorbed_failed_node_ids: quorumAbsorbedFailureIds,
        recorded_at: nowIso(),
      });
    }
    const quorumAbsorbedSet = new Set(quorumAbsorbedFailureIds);
    const hasFailed = dag.nodes.some((node) =>
      node.status === "failed" && node.metadata.failure_routed !== true && !quorumAbsorbedSet.has(node.node_id),
    );
    const allTerminal = dag.nodes.length > 0 && dag.nodes.every((node) => ["completed", "skipped", "failed", "cancelled", "blocked"].includes(node.status));
    const hasBlocked = dag.nodes.some((node) => node.status === "blocked" && node.metadata.block_routed !== true);
    ensureReviewRejectionGates(host, dag);
    const hasPendingHumanGate = listAgentDagGates(dag.workspace_id, dag.dag_id).some((gate) => gate.status === "pending");
    const reviewerNodes = dag.nodes.filter((node) => node.role === "reviewer");
    const reviewerSatisfied = reviewerNodes.length
      ? reviewerNodes.every((node) => node.status === "completed" && node.metadata.review_verdict === "accepted")
      : !dag.policy.require_reviewer;
    const completionIssues = allTerminal && !hasFailed && !hasBlocked && !hasPendingHumanGate
      ? dagCompletionIssues(dag)
      : [];
    const costLimitBlocked = Boolean(budgetLimitReason) && (pricingAdmissionBlocked || costAdmissionBlocked || dag.policy.max_cost_usd != null && dag.budget_usage.cost_status !== "complete");
    const costAction = costLimitBlocked ? (dag.policy.cost_action || "confirm") : null;
    const costStopRequested = costAction === "stop" && !(
      allTerminal && reviewerSatisfied && !hasFailed && !hasBlocked && !hasPendingHumanGate && !completionIssues.length
    );
    const budgetBlocksRemainingWork = Boolean(budgetLimitReason) && !(
      allTerminal && reviewerSatisfied && !hasFailed && !hasBlocked && !hasPendingHumanGate && !completionIssues.length
    );
    if (budgetBlocksRemainingWork && budgetLimitReason) {
      assignAtPath(dag.state, "_control.budget_limit", {
        status: costStopRequested ? "failed" : "waiting_human",
        reason: budgetLimitReason,
        ...(costAction ? { cost_action: costAction } : {}),
        usage: dag.budget_usage,
        policy: dag.policy,
        checked_at: nowIso(),
      });
      dag.state_revision += 1;
      const eventNode = dag.nodes.find((node) => node.status === "queued") || dag.nodes[0] || null;
      if (eventNode) {
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: eventNode.node_id,
          stateRevision: dag.state_revision,
          type: costStopRequested ? "run.failed" : "node.waiting_human",
          idempotencyKey: `dag.budget_limit:${dag.budget_usage.agent_runs}:${dag.budget_usage.tool_rounds}:${dag.budget_usage.runtime_seconds}`,
          payload: { scope: "dag", code: costStopRequested ? "agent_dag_cost_limit_stopped" : "agent_dag_budget_exhausted", reason: budgetLimitReason, ...(costAction ? { cost_action: costAction } : {}), budget_usage: dag.budget_usage },
        });
      }
    }
    // A failure ends the DAG only when nothing else can still happen. With a
    // pending Gate, a blocked node, or queued work held back by the budget,
    // the DAG waits for that decision; it used to be marked failed with live
    // work and an unanswerable Gate under it (agent_dag_5d241dd1, 1906041d).
    // The failure is reported once the remaining work has settled. A
    // deadlock or a cost stop is final by definition.
    const openWorkRemains = hasPendingHumanGate || hasBlocked ||
      (budgetBlocksRemainingWork && dag.nodes.some((node) => node.status === "queued"));
    const failureDeferred = !deadlockReason && !costStopRequested && openWorkRemains;
    const executionFailureReason = deadlockReason || (failureDeferred ? null : routeFailureReason);
    if (executionFailureReason) {
      const code = deadlockReason
        ? dag.nodes.length === 0 ? "agent_dag_empty" : "agent_dag_deadlock"
        : "agent_dag_route_unmatched";
      assignAtPath(dag.state, "_control.execution_failure", { code, message: executionFailureReason, ...(routeFailureNodes.length ? { node_ids: routeFailureNodes.map((node) => node.node_id) } : {}) });
      dag.state_revision += 1;
      const eventNode = dag.nodes[0] || null;
      if (eventNode) {
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: eventNode.node_id,
          stateRevision: dag.state_revision,
          type: "run.failed",
          idempotencyKey: `dag.failure:${dag.revision}:${code}`,
          payload: { scope: "dag", code, message: executionFailureReason, ...(routeFailureNodes.length ? { node_ids: routeFailureNodes.map((node) => node.node_id) } : {}) },
        });
      }
    }
    if (completionIssues.length) {
      assignAtPath(dag.state, "_control.completion_contract", {
        status: "blocked",
        issues: completionIssues,
        checked_at: nowIso(),
      });
      dag.state_revision += 1;
      const eventNode = dag.nodes.find((node) => node.status === "completed") || dag.nodes[0] || null;
      if (eventNode) {
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: eventNode.node_id,
          stateRevision: dag.state_revision,
          type: "node.completion.incomplete",
          idempotencyKey: `dag.completion_contract_blocked:${dag.revision}:${completionIssues.join("|")}`,
          payload: { scope: "dag", code: "agent_dag_completion_contract_incomplete", issues: completionIssues },
        });
      }
    }
    if (!(["cancelled", "paused"] as const).includes(dag.status as "cancelled" | "paused")) {
       dag.status = executionFailureReason || (hasFailed && !failureDeferred) || costStopRequested
        ? "failed"
        : hasPendingHumanGate || hasBlocked || completionIssues.length || budgetBlocksRemainingWork || (allTerminal && !reviewerSatisfied)
          ? "waiting_human"
          : allTerminal && reviewerSatisfied ? "completed" : "running";
    }
    if (dag.status === "waiting_human") {
      const gate = listAgentDagGates(dag.workspace_id, dag.dag_id).find((candidate) => candidate.status === "pending");
      const code = gate?.category === WORKSPACE_AUTHORIZATION_GATE_CATEGORY ? "workspace_authorization"
          : gate?.gate_type === "input" ? "input_required"
            : gate ? "approval_required"
              : budgetBlocksRemainingWork ? "budget_exhausted"
              : completionIssues.length ? "completion_contract"
                : hasBlocked ? "runtime_unavailable" : "unknown";
      const artifactWorkerErrorCode = artifactWorkerErrorCodeForDag(dag);
      dag.blocking_reason = {
        code,
        message: gate?.prompt || budgetLimitReason || (completionIssues.length
          ? "The DAG completion contract is not satisfied."
          : "The DAG requires human review before it can continue."),
        required_action: gate?.prompt || (budgetBlocksRemainingWork
          ? "Increase the DAG budget or remove unfinished work, then resume."
          : "Review the pending Agent result and resume the DAG."),
        retryable: true,
        resume_token: `${dag.dag_id}:${dag.revision}:${dag.state_revision}`,
        details: { pending_gate_id: gate?.gate_id || null, budget_usage: dag.budget_usage,
          budget_limit: budgetLimitReason, completion_issues: completionIssues,
          ...(artifactWorkerErrorCode ? { artifact_worker_error_code: artifactWorkerErrorCode } : {}) },
      };
    } else {
      dag.blocking_reason = null;
    }
    const finalizeTerminalState = () => {
      reconcileAgentDagUsage(dag);
      dag.updated_at = nowIso();
      host.saveDag(dag);
      const terminalMainAgentRun = latestMainAgentRun(dag);
      if (terminalMainAgentRun) {
        const finalDagStatus = dag.status as AgentDagRecord["status"];
        terminalMainAgentRun.status = finalDagStatus === "waiting_human"
          ? "waiting_human"
          : finalDagStatus === "completed"
            ? "completed"
          : finalDagStatus === "cancelled"
              ? "cancelled"
              : finalDagStatus === "paused"
                ? "waiting_human"
              : finalDagStatus === "failed"
                ? "failed"
                : "running";
        terminalMainAgentRun.finished_at = ["completed", "failed", "cancelled"].includes(terminalMainAgentRun.status)
          ? nowIso()
          : null;
        saveAgentRun(terminalMainAgentRun);
      }
      if (["completed", "failed", "cancelled"].includes(dag.status)) {
        const terminalEventType = dag.status === "completed"
          ? "run.completed"
          : dag.status === "failed"
            ? "run.failed"
            : "run.cancelled";
        appendAgentDagEvent({
          workspaceId: dag.workspace_id,
          dagId: dag.dag_id,
          nodeId: dag.dag_id,
          stateRevision: dag.state_revision,
          type: terminalEventType,
          payload: { status: dag.status, budget_usage: dag.budget_usage, node_count: dag.nodes.length },
          idempotencyKey: `${terminalEventType}:${dag.revision}:${dag.state_revision}`,
          fence: activeLeaseFence(dag.dag_id),
        });
      }
      return true;
    };
    // Relational primary needs the DAG snapshot, root AgentRun, and terminal
    // event under one fenced SQLite transaction. File JSON keeps its
    // equivalent all-or-nothing storage transaction.
    if (withWorkflowRuntimeRelationalTransaction(finalizeTerminalState) !== true) {
      runJsonStorageTransaction(finalizeTerminalState);
    }
    if (dag.status === "completed" || dag.status === "failed" || dag.status === "cancelled") {
      recordDagExecution(dag.status);
      finishedDagStatus = dag.status;
    }
    return { ok: true, dag_id: dag.dag_id, status: dag.status, nodes: dag.nodes, state: dag.state, state_revision: dag.state_revision, budget_usage: dag.budget_usage };
  } catch (error) {
    const errorCode = typeof (error as { code?: unknown })?.code === "string"
      ? String((error as { code: string }).code)
      : "";
    if (signalCode(controller.signal) !== "agent_dag_lease_lost" && signalCode(controller.signal) !== "agent_dag_authority_lost" && errorCode !== "agent_dag_lease_lost" && errorCode !== "agent_dag_lease_fenced" && errorCode !== "agent_dag_authority_lost") throw error;
    recoverInterruptedAgentDags(input.workspaceId);
    recordDagRecovery("lease_lost");
    const recovered = getAgentDag(input.workspaceId, input.dagId);
    return {
      ok: true,
      dag_id: dag.dag_id,
      status: recovered?.status || "running",
      lease_lost: true,
      recovery_pending: recovered?.status === "ready" || recovered?.status === "running",
    };
  } finally {
    clearInterval(heartbeat);
    const currentLease = activeLeaseByDagId.get(dag.dag_id);
    if (currentLease && currentLease.lease_id === activeLease?.lease_id && currentLease.fencing_token === activeLease?.fencing_token) {
      activeLeaseByDagId.delete(dag.dag_id);
    }
    if (host.activeLeases.get(dag.dag_id)?.lease_id === activeLease?.lease_id) host.activeLeases.delete(dag.dag_id);
    if (activeLease) releaseAgentDagLease(activeLease);
    const currentAuthority = activeAuthorityByDagId.get(dag.dag_id);
    if (currentAuthority && currentAuthority.claim_id === activeAuthority?.claim_id && currentAuthority.fencing_token === activeAuthority?.fencing_token) {
      activeAuthorityByDagId.delete(dag.dag_id);
    }
    if (host.activeAuthorities.get(dag.dag_id)?.claim_id === activeAuthority?.claim_id) host.activeAuthorities.delete(dag.dag_id);
    if (activeAuthority) releaseWorkflowAuthorityClaim(activeAuthority, "agent_dag_run_finished");
    host.running.delete(dag.dag_id);
    if (host.activeDags.get(dag.dag_id) === dag) host.activeDags.delete(dag.dag_id);
    host.wakeups.delete(dag.dag_id);
    const pendingWakeup = host.pendingWakeups.delete(dag.dag_id);
    host.controllers.delete(dag.dag_id);
    if (activeControllerByDagId.get(dag.dag_id) === controller) activeControllerByDagId.delete(dag.dag_id);
    if (finishedDagStatus) {
      try {
        await host.options.onDagFinished?.({
          workspaceId: dag.workspace_id,
          sessionId: rootSessionIdForDag(dag),
          dagId: dag.dag_id,
          status: finishedDagStatus,
        });
      } catch (error) {
        host.reportBackgroundRunError(error, input);
      }
    }
    const resumeRequested = host.resumeAfterStop.delete(dag.dag_id);
    if (resumeRequested || pendingWakeup) {
      const latest = getAgentDag(input.workspaceId, input.dagId);
      const shouldWake = Boolean(
        latest && (
          latest.status === "ready" ||
          (pendingWakeup && latest.status === "running") ||
          (pendingWakeup && latest.status === "waiting_human" && hasActionableWaitingHumanWakeup(latest, dag))
        ),
      );
      if (shouldWake) {
        host.resumeInBackground({ workspaceId: input.workspaceId, dagId: input.dagId });
      }
    }
  }
}

