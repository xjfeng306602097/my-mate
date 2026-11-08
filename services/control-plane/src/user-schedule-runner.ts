import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { ConversationStreamTurnInput, ConversationStreamTurnResult } from "./app.js";
import { getRequestAuthContext, runWithoutRequestContext, runWithRequestContext } from "./request-security.js";
import { createSession, getSession, saveSession } from "./session-store.js";
import { dueUserSchedules, findLegacyUserScheduleRun, getUserSchedule, nextScheduleRunAt, saveUserSchedule,
  type UserScheduleRecord, type UserScheduleRunRecord } from "./user-schedule-store.js";
import { scheduledConversationToolNames } from "./conversation-tools.js";
import { createAgentRun } from "./agent-runtime-store.js";
import { getLatestTaskCheckpoint, transitionTaskCheckpoint } from "./task-checkpoint-store.js";
import { acquireConversationTurnLease, releaseConversationTurnLease, requestConversationTurnCancellation } from "./conversation-turn-lease-store.js";
import { completeConversationAction, listConversationActions, saveConversationAction } from "./conversation-action-store.js";
import { acknowledgeScheduleNotification, claimScheduleExecution, enqueueScheduleExecution, getScheduleExecution, listScheduleExecutions, pendingScheduleNotifications, renewScheduleExecution, requestScheduleExecutionCancellation, retainScheduleExecutionStore, saveScheduleExecution, type ScheduleExecution } from "./user-schedule-execution-store.js";
import { assertScheduledProviderBinding, authorizeScheduledExecution, effectiveScheduleAutonomy as effectiveAutonomy, notifyScheduledExecution, scheduledExecutionStatus, synchronizeScheduleAgentRun } from "./user-schedule-runtime.js";

type TurnHandler = (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
async function abortableTurn(turn: Promise<ConversationStreamTurnResult>, signal: AbortSignal): Promise<ConversationStreamTurnResult> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([turn, interrupted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

export class UserScheduleRunner {
  private readonly owner = randomUUID();
  private readonly active = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  private pending: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  constructor(private readonly options: { turnHandler: TurnHandler; now?: () => Date; concurrency?: number }) {}
  private now(): Date { return (this.options.now || (() => new Date()))(); }

  async runDue(limit = 10): Promise<UserScheduleRunRecord[]> {
    if (this.stopped) return [];
    this.reconcile();
    const now = this.now();
    const accepted: UserScheduleRunRecord[] = [];
    for (const schedule of dueUserSchedules(now, limit)) {
      const scheduledFor = schedule.next_run_at || now.toISOString();
      const legacy = findLegacyUserScheduleRun(schedule.workspace_id, schedule.schedule_id, scheduledFor);
      const entry = enqueueScheduleExecution({ schedule, scheduledFor, occurrenceKey: `due:${scheduledFor}`, context: null, legacyRun: legacy || undefined, now });
      accepted.push(entry.run);
      // Admission consumes this slot independently of execution duration.
      // Missed slots coalesce into one run instead of a startup replay storm.
      schedule.next_run_at = schedule.recurrence.kind === "once" ? null
        : schedule.recurrence.kind === "interval"
          ? new Date(Date.parse(scheduledFor) + (Math.floor(Math.max(0, now.getTime() - Date.parse(scheduledFor)) / (schedule.recurrence.interval_minutes * 60_000)) + 1) * schedule.recurrence.interval_minutes * 60_000).toISOString()
          : nextScheduleRunAt({ recurrence: schedule.recurrence, timezone: schedule.timezone, after: now });
      if (schedule.recurrence.kind === "once") schedule.enabled = false;
      saveUserSchedule(schedule);
    }
    this.kick();
    return accepted;
  }

  async runNow(schedule: UserScheduleRecord, requestId: string = randomUUID()): Promise<UserScheduleRunRecord> {
    if (this.stopped) throw new Error("SCHEDULE_RUNNER_STOPPED");
    if (!requestId.trim() || requestId.length > 200) throw new Error("SCHEDULE_REQUEST_ID_INVALID");
    const entry = enqueueScheduleExecution({ schedule, scheduledFor: this.now().toISOString(), occurrenceKey: `manual:${requestId}`,
      context: getRequestAuthContext(), now: this.now() });
    this.kick();
    return entry.run;
  }

  cancel(workspaceId: string, scheduleId: string, runId: string, reason = "Task cancelled by the user."): UserScheduleRunRecord {
    const entry = requestScheduleExecutionCancellation(workspaceId, scheduleId, runId, reason);
    if (!entry) throw new Error("SCHEDULE_RUN_NOT_FOUND");
    if (entry.phase !== "settled") {
      this.reconcile([entry]);
      this.kick();
    }
    return getScheduleExecution(workspaceId, runId)!.run;
  }

  private signalCancellation(entry: ScheduleExecution): void {
    this.active.get(entry.run.run_id)?.controller.abort(Object.assign(new Error("SCHEDULE_EXECUTION_CANCELLED"), { code: "schedule_execution_cancelled" }));
    const session = entry.run.session_id ? getSession(entry.run.session_id) : null;
    if (session?.metadata.schedule_run_id === entry.run.run_id && session.workspace_id === entry.run.workspace_id) {
      requestConversationTurnCancellation({ workspaceId: entry.run.workspace_id, sessionId: session.session_id,
        reason: entry.run.cancel_reason || "Scheduled task cancelled by the user." });
    }
  }

  private settleCancellation(entry: ScheduleExecution): void {
    this.signalCancellation(entry);
    // A claimed owner keeps its capacity and heartbeat until its turn settles.
    if (entry.phase === "claimed") return;
    const session = entry.run.session_id ? getSession(entry.run.session_id) : null;
    const linked = session?.metadata.schedule_run_id === entry.run.run_id && session.workspace_id === entry.run.workspace_id;
    const lease = linked ? acquireConversationTurnLease({ workspaceId: entry.run.workspace_id, sessionId: session.session_id,
      ownerId: `schedule-cancel:${this.owner}`, requestId: `cancel:${entry.run.run_id}` }) : null;
    if (linked && !lease) return;
    try {
      if (linked) {
        const checkpoint = getLatestTaskCheckpoint(session.session_id, entry.run.workspace_id);
        if (checkpoint && ["in_progress", "resumable", "waiting_human"].includes(checkpoint.status)) {
          transitionTaskCheckpoint(checkpoint, { status: "superseded", reason: "manual_interrupt", autoResumeEligible: false,
            detail: entry.run.cancel_reason, nextAction: "This execution was cancelled. Start a new task to do further work." });
        }
        for (const action of listConversationActions(session.session_id)) {
          if (action.human_input && ["waiting", "deferred", "queued"].includes(action.human_input.state)) {
            action.human_input.state = "superseded"; action.human_input.error = "The scheduled execution was cancelled.";
            saveConversationAction(action);
          }
          if (action.status === "pending_approval") completeConversationAction({ action,
            result: { ok: false, message: "The scheduled execution was cancelled before approval." }, errorCode: "schedule_execution_cancelled" });
        }
        // Preserve already-terminal conversation evidence (for example a failed
        // interrupted turn); the execution and checkpoint record the abandonment.
        if (!["completed", "failed", "cancelled"].includes(session.status)) {
          session.status = "cancelled"; saveSession(session);
        }
      }
      if (saveScheduleExecution(entry, { phase: "settled", run: { ...entry.run, status: "cancelled", finished_at: this.now().toISOString(),
        next_attempt_at: null, error_code: null, error_message: null } })) this.projectLastRun(entry);
    } finally { if (lease) releaseConversationTurnLease(lease); }
  }

  private kick(): void {
    if (this.pending || this.stopped) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      try { runWithoutRequestContext(() => this.pump()); } catch (error) { console.error("Schedule queue dispatch deferred:", error); }
    }, 1);
  }

  private pump(): void {
    if (this.stopped) return;
    const releaseBatch = retainScheduleExecutionStore();
    try {
      const concurrency = Math.max(1, Math.min(8, this.options.concurrency || 3));
      // Start one job per event-loop turn so session setup cannot monopolize
      // HTTP acknowledgments or socket progress for a whole batch.
      if (this.active.size < concurrency) {
        const entry = claimScheduleExecution(this.owner, concurrency, this.now());
        if (!entry) return;
        const controller = new AbortController();
        const releaseJob = retainScheduleExecutionStore();
        const promise = this.execute(entry, controller).catch(error => console.error("Schedule settlement deferred:", error)).finally(() => {
          this.active.delete(entry.run.run_id);
          releaseJob();
          this.kick();
        });
        this.active.set(entry.run.run_id, { promise, controller });
        if (this.active.size < concurrency) this.kick();
      }
      this.flushNotifications();
    } finally { releaseBatch(); }
  }

  /** Approvals and future retries remain durable while current work drains. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.pending) { clearTimeout(this.pending); this.pending = null; }
      this.pump();
      if (!this.active.size) break;
      await Promise.all([...this.active.values()].map(item => item.promise));
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pending) clearTimeout(this.pending);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pending = null;
    for (const item of this.active.values()) item.controller.abort(new Error("SCHEDULE_RUNNER_STOPPED"));
  }

  reconcileSession(sessionId: string): void {
    const session = getSession(sessionId);
    const entry = session && typeof session.metadata.schedule_run_id === "string"
      ? getScheduleExecution(session.workspace_id || "default", session.metadata.schedule_run_id) : null;
    if (!entry || entry.run.session_id !== sessionId) return;
    this.reconcile([entry]);
    this.kick();
  }

  private projectLastRun(entry: ScheduleExecution): void {
    const run = entry.run, current = getUserSchedule(run.workspace_id, run.schedule_id);
    if (current && run.started_at && (!current.last_run_at || run.started_at >= current.last_run_at)) {
      saveUserSchedule({ ...current, last_run_at: run.started_at, last_run_status: run.status });
    }
  }

  private reconcile(entries?: ScheduleExecution[]): void {
    for (const entry of entries || listScheduleExecutions({ activeOnly: true })) {
      if (entry.run.cancel_requested_at && entry.phase !== "settled") { this.settleCancellation(entry); continue; }
      if (entry.phase !== "observing") continue;
      const status = scheduledExecutionStatus(entry);
      const checkpoint = entry.run.session_id ? getLatestTaskCheckpoint(entry.run.session_id, entry.run.workspace_id) : null;
      const assistantId = checkpoint?.source_assistant_message_id || entry.run.assistant_message_id;
      if (status !== entry.run.status || assistantId !== entry.run.assistant_message_id) {
        const terminal = ["completed", "failed", "cancelled"].includes(status);
        const run = { ...entry.run, status, assistant_message_id: assistantId, finished_at: terminal ? this.now().toISOString() : null,
          error_code: status === "recovery_required" || status === "failed" ? entry.run.error_code : null,
          error_message: status === "recovery_required" || status === "failed" ? entry.run.error_message : null };
        if (saveScheduleExecution(entry, { run, phase: terminal ? "settled" : "observing" })) {
          this.projectLastRun(entry);
        }
      }
    }
    this.flushNotifications(entries?.[0]);
  }

  private flushNotifications(scope?: ScheduleExecution): void {
    for (const entry of pendingScheduleNotifications(scope ? { workspaceId: scope.run.workspace_id, runId: scope.run.run_id } : undefined)) {
      synchronizeScheduleAgentRun(entry);
      notifyScheduledExecution(entry);
      acknowledgeScheduleNotification(entry);
    }
  }

  private async execute(entry: ScheduleExecution, controller: AbortController): Promise<void> {
    const schedule = entry.schedule;
    const turnState: { promise: Promise<ConversationStreamTurnResult> | null; settled: boolean } = { promise: null, settled: false };
    const heartbeat = setInterval(() => {
      try { if (!renewScheduleExecution(entry)) controller.abort(new Error("SCHEDULE_LEASE_LOST")); }
      catch { controller.abort(new Error("SCHEDULE_LEASE_UNAVAILABLE")); }
    }, 5_000);
    heartbeat.unref();
    const cancellation = setInterval(() => {
      try {
        const current = getScheduleExecution(entry.run.workspace_id, entry.run.run_id);
        if (current?.run.cancel_requested_at) {
          entry.run.cancel_requested_at = current.run.cancel_requested_at;
          entry.run.cancel_reason = current.run.cancel_reason;
          controller.abort(Object.assign(new Error("SCHEDULE_EXECUTION_CANCELLED"), { code: "schedule_execution_cancelled" }));
        }
      } catch { controller.abort(new Error("SCHEDULE_LEASE_UNAVAILABLE")); }
    }, 1_000);
    cancellation.unref();
    const deadline = setTimeout(() => controller.abort(new Error("SCHEDULE_EXECUTION_TIMEOUT")), schedule.concurrency_policy.max_runtime_seconds * 1_000);
    deadline.unref();
    try {
      const current = getUserSchedule(schedule.workspace_id, schedule.schedule_id);
      const context = authorizeScheduledExecution(schedule, entry.context);
      const autonomy = effectiveAutonomy(schedule.permission_snapshot.autonomy_mode,
        effectiveAutonomy(current?.autonomy_mode ?? schedule.autonomy_mode, effectiveAutonomy(schedule.agent_binding_snapshot?.autonomy_ceiling || schedule.autonomy_mode, schedule.autonomy_mode)));
      const result = await runWithRequestContext(context, async () => {
        assertScheduledProviderBinding(schedule);
        let session = entry.run.session_id ? getSession(entry.run.session_id) : schedule.task_mode === "resume_task" && schedule.session_id ? getSession(schedule.session_id) : null;
        if (schedule.task_mode === "resume_task" && !session) throw new Error("SCHEDULE_SESSION_NOT_FOUND");
        if (session && ((session.workspace_id || "default") !== schedule.workspace_id || session.archived)) throw new Error("SCHEDULE_SESSION_SCOPE_INVALID");
        if (!session) session = createSession({ workspace_id: schedule.workspace_id, title: schedule.task_title || schedule.name,
          created_by: schedule.created_by, autonomy_mode: autonomy, provider_connection_id: schedule.provider_connection_id || undefined,
          model: schedule.model || undefined, agent_id: schedule.agent_binding_snapshot?.agent_id, agent_version: schedule.agent_binding_snapshot?.agent_version, agent_binding_mode: "pinned" });
        session.metadata = { ...session.metadata, autonomy_mode: effectiveAutonomy(session.metadata.autonomy_mode || autonomy, autonomy),
          schedule_invocation: true, schedule_id: schedule.schedule_id, schedule_run_id: entry.run.run_id,
          ...(schedule.agent_binding_snapshot ? { agent_binding_snapshot: schedule.agent_binding_snapshot,
            conversation_provider_connection_id: schedule.agent_binding_snapshot.provider_connection_id, conversation_model: schedule.agent_binding_snapshot.model } : {}) };
        saveSession(session);
        entry.run = { ...entry.run, session_id: session.session_id };
        if (!saveScheduleExecution(entry, { run: entry.run })) throw new Error("SCHEDULE_LEASE_LOST");
        if (schedule.agent_binding_snapshot && !entry.run.agent_run_id) {
          const run = createAgentRun({ workspaceId: schedule.workspace_id, kind: "schedule", bindingSnapshot: schedule.agent_binding_snapshot,
            sessionId: session.session_id, scheduleId: schedule.schedule_id, scheduleRunId: entry.run.run_id, attempt: entry.run.attempt });
          entry.run.agent_run_id = run.agent_run_id;
        }
        controller.signal.throwIfAborted();
        if (!saveScheduleExecution(entry, { dispatched: true })) throw new Error("SCHEDULE_LEASE_LOST");
        turnState.promise = this.options.turnHandler({ sessionId: session.session_id, content: schedule.prompt,
          turnRequestId: entry.run.run_id, signal: controller.signal,
          providerConnectionId: schedule.agent_binding_snapshot ? undefined : schedule.provider_connection_id || undefined,
          model: schedule.agent_binding_snapshot ? undefined : schedule.model || undefined,
          allowedToolNames: scheduledConversationToolNames(schedule.workspace_id, autonomy), onDelta: () => {} })
          .finally(() => { turnState.settled = true; });
        return await abortableTurn(turnState.promise, controller.signal);
      });
      controller.signal.throwIfAborted();
      if (result.session.session_id !== entry.run.session_id || result.assistantMessage.session_id !== entry.run.session_id) {
        throw Object.assign(new Error("The turn returned evidence for a different session."), { code: "schedule_result_identity_mismatch" });
      }
      entry.run.assistant_message_id = result.assistantMessage.message_id;
      const status = scheduledExecutionStatus(entry);
      const terminal = ["completed", "failed", "cancelled"].includes(status);
      entry.run = { ...entry.run, status, finished_at: terminal ? this.now().toISOString() : null, error_code: null, error_message: null };
      if (!saveScheduleExecution(entry, { run: entry.run, phase: terminal ? "settled" : "observing" })) return;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Scheduled task failed.";
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "schedule_execution_failed";
      const retryable = !entry.dispatched && /^(?:EAGAIN|EBUSY|EIO|SQLITE_BUSY|SQLITE_LOCKED|ECONNRESET|ETIMEDOUT)$/u.test(code);
      const retry = !this.stopped && retryable && (entry.run.attempt || 1) < schedule.retry_policy.max_attempts;
      const nextAttemptAt = retry ? new Date(this.now().getTime() + Math.min(3_600, schedule.retry_policy.backoff_seconds * 2 ** ((entry.run.attempt || 1) - 1)) * 1_000).toISOString() : null;
      const cancelled = getScheduleExecution(entry.run.workspace_id, entry.run.run_id)?.run.cancel_requested_at;
      entry.run = { ...entry.run, status: cancelled ? "running" : retry ? "queued" : entry.dispatched ? "recovery_required" : "failed",
        next_attempt_at: nextAttemptAt, error_code: controller.signal.aborted ? controller.signal.reason?.message || code : code,
        error_message: message.slice(0, 2_000), finished_at: retry || entry.dispatched ? null : this.now().toISOString() };
      const draining = controller.signal.aborted && turnState.promise && !turnState.settled;
      if (!saveScheduleExecution(entry, { run: entry.run, phase: draining ? "claimed" : cancelled ? "observing" : retry ? "queued" : entry.dispatched ? "observing" : "settled", availableAt: nextAttemptAt || undefined })) return;
      if (draining) {
        // A non-cooperative tool still owns a worker slot and its heartbeat.
        // Surface recovery immediately, then release capacity only after it stops.
        this.flushNotifications();
        await turnState.promise?.catch(() => {});
        if (!saveScheduleExecution(entry, { phase: "observing" })) return;
      }
      if (retry && !this.retryTimer) {
        this.retryTimer = setTimeout(() => { this.retryTimer = null; this.kick(); }, Math.max(1, Date.parse(nextAttemptAt!) - this.now().getTime()));
        this.retryTimer.unref();
      }
    } finally {
      clearInterval(heartbeat); clearInterval(cancellation); clearTimeout(deadline);
    }
    if (entry.run.cancel_requested_at) this.reconcile([entry]);
    this.flushNotifications();
    this.projectLastRun(entry);
  }
}

export function installUserScheduleRunner(app: Express, turnHandler: TurnHandler): UserScheduleRunner {
  const runner = new UserScheduleRunner({ turnHandler, concurrency: Number(process.env.MY_MATE_SCHEDULE_CONCURRENCY) || 3 });
  app.locals.runDueUserSchedules = (limit = 10) => runner.runDue(limit);
  app.locals.stopUserSchedules = () => runner.stop();
  return runner;
}
