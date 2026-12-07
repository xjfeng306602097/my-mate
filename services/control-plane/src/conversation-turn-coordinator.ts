import { randomUUID } from "node:crypto";
import { lifecycleEvent, withSessionLifecycleTrace } from "./lifecycle-tracing.js";
import { conversationRequestDigest, getConversationInbox, revalidateInboxContext } from "./conversation-inbox-store.js";
import {
  acquireConversationTurnLease,
  assertConversationTurnLeaseFence,
  releaseConversationTurnLease,
  renewConversationTurnLease,
  resolveConversationTurnLeaseTtlMs,
  subscribeConversationTurnCancellation,
} from "./conversation-turn-lease-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { finalizeConversationCodingTransaction } from "./conversation-coding-workspace.js";
import { projectConversationCompletionContext } from "./conversation-capability-projection.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import { runWithRequestContext } from "./request-security.js";
import { getSession, saveSession } from "./session-store.js";
import { getAgentVersion, getPublishedAgentVersion } from "./agent-runtime-store.js";
import { waitForConversationResume } from "./conversation-resume-backoff.js";
import { assertScheduledExecutionScope, scheduledConversationPolicy } from "./user-schedule-runtime.js";
import type { SessionRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from './app.js';
import type { AgentTurnDispatcher, AgentTurnExecutionBoundary } from './agent-turn-dispatcher.js';

export interface ConversationTurnResumeDirective {
  automatic_resume: true;
  next_input: ConversationStreamTurnInput;
  /** Wait before the next attempt (transient model-service failures only). */
  retry_delay_ms?: number;
}

export function isOrchestrationSession(session: SessionRecord): boolean {
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  return metadata.subagent === true || metadata.orchestration_reduce === true;
}

export function createConversationTurnCoordinator(dependencies: {
  runAttempt: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult | ConversationTurnResumeDirective>;
  requiredBoundary: () => AgentTurnExecutionBoundary;
  workerDispatcher: () => AgentTurnDispatcher | null | undefined;
  captureCoordination: (session: SessionRecord) => void;
  consumeCoordination: (input: ConversationStreamTurnInput, content: string) => Promise<ConversationStreamTurnResult>;
  afterTurn: (input: ConversationStreamTurnInput, session: SessionRecord) => void;
  onScheduledTurnStateChanged?: (sessionId: string) => void;
}) {
async function runSessionConversationTurn(
    input: ConversationStreamTurnInput,
  ): Promise<ConversationStreamTurnResult> {
    let nextInput = input;
    let authoritativeResumeAttempts = 0;
    while (true) {
      nextInput.signal?.throwIfAborted();
      const latestSession = getSession(input.sessionId);
      if (!latestSession) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
      const latestCheckpoint = getLatestTaskCheckpoint(input.sessionId, latestSession.workspace_id);
      authoritativeResumeAttempts = Math.max(
        authoritativeResumeAttempts,
        latestCheckpoint?.resume_attempts || 0,
      );
      if (nextInput.automaticResume && latestCheckpoint?.status !== "resumable") {
        throw Object.assign(new Error("The persisted checkpoint is no longer resumable."), {
          code: "task_checkpoint_not_resumable",
        });
      }

      const policy = nextInput !== input ? scheduledConversationPolicy(latestSession, nextInput) : null;
      const outcome = policy
        ? await runWithRequestContext(policy.context, () => dependencies.runAttempt(policy.input))
        : await dependencies.runAttempt(nextInput);
      if (!("automatic_resume" in outcome)) return outcome;

      const reloadedSession = getSession(input.sessionId);
      if (!reloadedSession) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
      const reloadedCheckpoint = getLatestTaskCheckpoint(input.sessionId, reloadedSession.workspace_id);
      if (!reloadedCheckpoint || reloadedCheckpoint.status !== "resumable") {
        throw Object.assign(new Error("The persisted checkpoint changed before automatic resume."), {
          code: "task_checkpoint_not_resumable",
        });
      }
      authoritativeResumeAttempts = Math.max(
        authoritativeResumeAttempts,
        reloadedCheckpoint.resume_attempts,
      );
      const nextResumeAttempt = authoritativeResumeAttempts + 1;
      if (nextResumeAttempt > reloadedCheckpoint.max_resume_attempts) {
        throw Object.assign(new Error("Task checkpoint resume budget was exhausted."), {
          code: "task_checkpoint_resume_limit",
        });
      }
      authoritativeResumeAttempts = nextResumeAttempt;
      await waitForConversationResume(outcome.retry_delay_ms || 0, input.signal);
      if (input.signal?.aborted && (!input.turnLease || assertConversationTurnLeaseFence(input.turnLease))) {
        const reason = input.signal.reason;
        const code = reason && typeof reason === "object" && "code" in reason ? String(reason.code) : "conversation_interrupted";
        const checkpoint = getLatestTaskCheckpoint(input.sessionId, reloadedSession.workspace_id);
        if (checkpoint?.status === "resumable") {
          const timedOut = code === "agent_task_timeout";
          transitionTaskCheckpoint(checkpoint, { status: timedOut ? "failed" : "resumable",
            reason: timedOut ? "unrecoverable_error" : checkpoint.reason, autoResumeEligible: false,
            errorCode: code, errorMessage: reason instanceof Error ? reason.message : "Task interrupted during retry backoff." });
          if (timedOut) {
            const session = getSession(input.sessionId);
            if (session) { session.status = "failed"; saveSession(session); }
          }
        }
      }
      input.signal?.throwIfAborted();
      nextInput = outcome.next_input;
    }
  }

async function streamAuthorizedSessionConversationTurn(
    input: ConversationStreamTurnInput,
    session: SessionRecord,
  ): Promise<ConversationStreamTurnResult> {
    return withSessionLifecycleTrace(session, "invoke_agent My Mate", async span => {
      const result = await streamAuthorizedSessionConversationTurnImpl(input, session);
      span.setAttribute("my_mate.outcome", result.session.status);
      return result;
    }, {
      "my_mate.turn_request_id": input.turnRequestId || "", "my_mate.resumed": input.resumeLatestUser === true,
      "my_mate.dag_id": String(session.metadata?.agent_dag_id || ""), "my_mate.agent_run_id": String(session.metadata?.parent_agent_run_id || ""),
    });
  }

async function streamAuthorizedSessionConversationTurnImpl(
    input: ConversationStreamTurnInput,
    session: SessionRecord,
  ): Promise<ConversationStreamTurnResult> {
    const coordinationEntry = input.turnRequestId?.startsWith("dag-coordination:")
      ? getConversationInbox(session.workspace_id || "default", session.session_id, input.turnRequestId)
      : null;
    if (!coordinationEntry && !isOrchestrationSession(session)) dependencies.captureCoordination(session);
    const ownsLease = !input.turnLease;
    const lease = input.turnLease || acquireConversationTurnLease({
      workspaceId: session.workspace_id || "default",
      sessionId: input.sessionId,
      ownerId: input.turnOwnerId || `conversation:${process.pid}:${randomUUID()}`,
      requestId: input.turnRequestId || null,
    });
    if (!lease) {
      throw Object.assign(new Error("Another Conversation turn is already running for this Task."), {
        code: "conversation_turn_in_progress",
      });
    }
    if (!assertConversationTurnLeaseFence(lease)) {
      if (ownsLease) releaseConversationTurnLease(lease);
      throw Object.assign(new Error("Conversation turn lease was fenced before execution started."), {
        code: "conversation_turn_lease_fenced",
      });
    }
    const leaseAbort = new AbortController();
    const inputSignal = input.signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([input.signal, leaseAbort.signal])
      : input.signal || leaseAbort.signal;
    const ttlMs = resolveConversationTurnLeaseTtlMs();
    let activeTurnLease = lease;
    const heartbeat = setInterval(() => {
      const renewed = renewConversationTurnLease(activeTurnLease, ttlMs);
      if (renewed === null) {
        leaseAbort.abort(Object.assign(new Error("Conversation turn lease was lost."), {
          code: "conversation_turn_lease_fenced",
        }));
        return;
      }
      activeTurnLease = renewed;
      if (renewed.cancel_requested_at && !leaseAbort.signal.aborted) {
        // A Workspace command already executing in Docker may only observe
        // this signal when the bounded command returns (maximum 900 seconds).
        leaseAbort.abort(Object.assign(
          new Error(renewed.cancel_reason || "Task stopped by the user."),
          { code: "conversation_manual_interrupt" },
        ));
      }
    }, Math.max(1_000, Math.floor(ttlMs / 3)));
    heartbeat.unref?.();
    let unsubscribeCancellation = () => {};
    try {
      unsubscribeCancellation = subscribeConversationTurnCancellation(lease, current => {
        if (!leaseAbort.signal.aborted) leaseAbort.abort(Object.assign(new Error(current.cancel_reason || "Task stopped by the user."), { code: "conversation_manual_interrupt" }));
      });
      inputSignal.throwIfAborted();
      // Cancellation may settle after policy resolution but before this lease
      // is acquired. Recheck under the lease so that old authorization cannot
      // start a new turn after an abandonment has closed the checkpoint.
      if (session.metadata.schedule_invocation === true) assertScheduledExecutionScope(getSession(session.session_id) || session);
      if (coordinationEntry) {
        const context = revalidateInboxContext(coordinationEntry.context, session.session_id);
        if (coordinationEntry.command.content !== input.content ||
            coordinationEntry.request_digest !== conversationRequestDigest(coordinationEntry.command)) {
          throw new Error("DAG coordination payload changed after acceptance.");
        }
        return await runWithRequestContext(context, () => dependencies.consumeCoordination({ ...input, turnLease: lease, signal: inputSignal }, coordinationEntry.command.content!));
      }
      const sourceUserRequest = input.resumeLatestUser
        ? [...listSessionMessages(input.sessionId)].reverse().find((message) =>
            message.role === "user" && message.kind === "text" && !message.content.steering_request_id && typeof message.content?.text === "string"
          )?.content.text
        : input.content;
      const workerCompletionContext = input.completionContext || projectConversationCompletionContext({
        message: typeof sourceUserRequest === "string" ? sourceUserRequest : "",
        mode: session.metadata?.subagent === true ? "delegated" : "direct",
        requiresDag: false,
        callerAllowedToolNames: input.allowedToolNames,
      });
      const guardedInput: ConversationStreamTurnInput = {
        ...input,
        completionContext: workerCompletionContext,
        turnLease: lease,
        // Interactive Turns carry the WebSocket command request_id; background
        // Turns (Agent DAG, schedules, checkpoint recovery without an explicit
        // id) fall back to the Turn lease identity so persisted actions can
        // still be grouped with the Turn that produced them.
        turnRequestId: input.turnRequestId?.trim() || lease.request_id || lease.lease_id,
        signal: inputSignal,
        onStarted: input.onStarted ? async (started) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onStarted!(started);
        } : undefined,
        onRuntimeWorkerAccepted: input.onRuntimeWorkerAccepted ? async (accepted) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onRuntimeWorkerAccepted!(accepted);
        } : undefined,
        onPhase: async (phase) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          lifecycleEvent("my_mate.phase", { "my_mate.phase": phase.phase });
          await input.onPhase?.(phase);
        },
        onDelta: async (delta) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onDelta(delta);
        },
        onReasoningDelta: input.onReasoningDelta ? async (text) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onReasoningDelta!(text);
        } : undefined,
        onToolProgress: input.onToolProgress ? async (progress) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onToolProgress!(progress);
        } : undefined,
        onDesktopCapability: input.onDesktopCapability ? async (request, capabilitySignal) => {
          if (!assertConversationTurnLeaseFence(lease)) throw Object.assign(new Error("Conversation turn lease was fenced."), { code: "conversation_turn_lease_fenced" });
          await input.onDesktopCapability!(request, capabilitySignal ? AbortSignal.any([inputSignal, capabilitySignal]) : inputSignal);
        } : undefined,
      };
      const binding = session.metadata.agent_binding_snapshot;
      let requiresHarnessWorker = isPlainObject(binding) && isPlainObject(binding.runtime_policy) && binding.runtime_policy.executor === "deepseek-harness";
      if (!binding && typeof session.metadata.agent_id === "string") {
        // Draft sessions can predate verification. Select the published executor before the first dispatch.
        const version = typeof session.metadata.agent_version === "number"
          ? getAgentVersion(session.metadata.agent_id, session.metadata.agent_version, session.workspace_id)
          : getPublishedAgentVersion(session.metadata.agent_id, session.workspace_id);
        requiresHarnessWorker = version?.runtime_policy.executor === "deepseek-harness";
      }
      if (requiresHarnessWorker || dependencies.requiredBoundary() === "runtime-worker" || session.metadata.execution_boundary === "runtime-worker") {
        const workerDispatcher = dependencies.workerDispatcher();
        if (!workerDispatcher) {
          throw Object.assign(new Error("The persisted turn requires a Runtime Worker dispatcher."), {
            code: "runtime_worker_recovery_dispatcher_unavailable",
          });
        }
        return await workerDispatcher.dispatch(guardedInput);
      }
      return await runSessionConversationTurn(guardedInput);
    } finally {
      unsubscribeCancellation();
      clearInterval(heartbeat);
      try {
        // Ensure a carried-over coding transaction reopened for this reply is
        // never left stuck in "active" (409 workspace_change_set_updating) if
        // the turn exited via manual stop, timeout, or unhandled exception.
        const latestSession = getSession(input.sessionId) || session;
        finalizeConversationCodingTransaction(latestSession, { carriedOnly: true });
      } catch (error) {
        console.error(`Failed to seal carried coding transaction for ${input.sessionId}:`, error);
      }
      if (ownsLease) releaseConversationTurnLease(lease);
      if (!inputSignal.aborted) setImmediate(() => dependencies.afterTurn(input, session));
    }
  }
  async function streamSessionConversationTurn(input: ConversationStreamTurnInput): Promise<ConversationStreamTurnResult> {
    const session = getSession(input.sessionId);
    if (!session) throw Object.assign(new Error("Mission not found."), { code: "not_found" });
    const policy = scheduledConversationPolicy(session, input);
    if (!policy) return streamAuthorizedSessionConversationTurn(input, session);
    const synchronize = () => {
      try { dependencies.onScheduledTurnStateChanged?.(input.sessionId); }
      catch (error) { console.error("Schedule state synchronization deferred:", error); }
    };
    try {
      return await runWithRequestContext(policy.context, () => streamAuthorizedSessionConversationTurn({ ...policy.input,
        onStarted: async started => { synchronize(); await policy.input.onStarted?.(started); } }, session));
    } finally { synchronize(); }
  }
  return { streamSessionConversationTurn };
}
