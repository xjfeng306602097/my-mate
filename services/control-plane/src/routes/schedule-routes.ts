import type { Express, Request, Response } from "express";
import {
  createUserSchedule,
  deleteUserSchedule,
  getUserSchedule,
  listUserScheduleRuns,
  listUserSchedules,
  updateUserSchedule,
  type ScheduleRecurrence,
} from "../user-schedule-store.js";
import type { UserScheduleRunner } from "../user-schedule-runner.js";
import { getScheduleExecution } from "../user-schedule-execution-store.js";

export interface ScheduleRouteDependencies {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  sessionExists(sessionId: string): boolean;
  requestActor(req: Request): string;
  userScheduleRunner: Pick<UserScheduleRunner, "runNow" | "cancel">;
}

function scheduleRecurrenceBody(value: unknown): ScheduleRecurrence {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("SCHEDULE_RECURRENCE_INVALID");
  }
  const body = value as Record<string, unknown>;
  if (body.kind === "once") return { kind: "once", run_at: String(body.run_at || "") };
  if (body.kind === "interval") return { kind: "interval", interval_minutes: Number(body.interval_minutes) };
  if (body.kind === "cron") return { kind: "cron", expression: String(body.expression || "") };
  throw new Error("SCHEDULE_RECURRENCE_INVALID");
}

function scheduleTriggerBody(value: unknown): ScheduleRecurrence {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const body = value as Record<string, unknown>;
    if (body.kind === "once_at") return { kind: "once", run_at: String(body.run_at || "") };
    if (body.kind === "once_after") {
      const seconds = Number(body.delay_seconds);
      if (!Number.isFinite(seconds) || seconds < 1) throw new Error("SCHEDULE_RUN_AT_INVALID");
      return { kind: "once", run_at: new Date(Date.now() + seconds * 1000).toISOString() };
    }
    if (body.kind === "interval" && body.interval_seconds !== undefined) {
      const seconds = Number(body.interval_seconds);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("SCHEDULE_INTERVAL_INVALID");
      return { kind: "interval", interval_minutes: Math.ceil(seconds / 60) };
    }
    if (body.kind === "cron") return { kind: "cron", expression: String(body.expression || "") };
  }
  return scheduleRecurrenceBody(value);
}

function sendScheduleError(res: Response, error: unknown): Response {
  const message = error instanceof Error ? error.message : "Schedule operation failed.";
  if (message === "SCHEDULE_NOT_FOUND" || message === "SCHEDULE_SESSION_NOT_FOUND" || message === "SCHEDULE_RUN_NOT_FOUND") {
    return res.status(404).json({ code: message.toLocaleLowerCase(), message });
  }
  if (message === "SCHEDULE_ALREADY_RUNNING") {
    return res.status(409).json({ code: "schedule_already_running", message });
  }
  return res.status(400).json({ code: "invalid_schedule", message });
}

export function registerScheduleRoutes(app: Express, dependencies: ScheduleRouteDependencies): void {
  app.get("/api/schedules", (_req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    return res.json({ items: listUserSchedules(workspaceId) });
  });

  app.post("/api/schedules", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const taskMode = req.body?.task_mode === "resume_task" ? "resume_task" : "new_task";
      const sessionId = typeof req.body?.session_id === "string" ? req.body.session_id.trim() : null;
      if (taskMode === "resume_task" && (!sessionId || !dependencies.sessionExists(sessionId))) {
        throw new Error("SCHEDULE_SESSION_NOT_FOUND");
      }
      const schedule = createUserSchedule({
        workspaceId,
        name: String(req.body?.name || ""),
        prompt: String(req.body?.prompt || ""),
        taskMode,
        sessionId,
        taskTitle: typeof req.body?.task_title === "string" ? req.body.task_title : null,
        autonomyMode: req.body?.autonomy_mode,
        providerConnectionId: typeof req.body?.provider_connection_id === "string" ? req.body.provider_connection_id : null,
        model: typeof req.body?.model === "string" ? req.body.model : null,
        agentId: typeof req.body?.agent_id === "string" ? req.body.agent_id : null,
        agentVersion: Number.isInteger(req.body?.agent_version) ? req.body.agent_version : null,
        timezone: String(req.body?.timezone || ""),
        recurrence: scheduleTriggerBody(req.body?.trigger_spec || req.body?.recurrence),
        enabled: req.body?.enabled !== false,
        createdBy: dependencies.requestActor(req),
        retryPolicy: req.body?.retry_policy,
        concurrencyPolicy: req.body?.concurrency_policy,
      });
      return res.status(201).json(schedule);
    } catch (error) {
      return sendScheduleError(res, error);
    }
  });

  app.patch("/api/schedules/:scheduleId", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const scheduleId = dependencies.getSingleParam(req.params.scheduleId);
      const current = scheduleId ? getUserSchedule(workspaceId, scheduleId) : null;
      if (!current) throw new Error("SCHEDULE_NOT_FOUND");
      const taskMode = req.body?.task_mode === undefined ? undefined : req.body.task_mode === "resume_task" ? "resume_task" : "new_task";
      const sessionId = req.body?.session_id === undefined ? undefined : typeof req.body.session_id === "string" ? req.body.session_id : null;
      if (taskMode === "resume_task" && (!sessionId || !dependencies.sessionExists(sessionId))) throw new Error("SCHEDULE_SESSION_NOT_FOUND");
      const updated = updateUserSchedule(current, {
        ...(typeof req.body?.name === "string" ? { name: req.body.name } : {}),
        ...(typeof req.body?.prompt === "string" ? { prompt: req.body.prompt } : {}),
        ...(taskMode ? { task_mode: taskMode } : {}), ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(req.body?.task_title !== undefined ? { task_title: typeof req.body.task_title === "string" ? req.body.task_title : null } : {}),
        ...(req.body?.autonomy_mode === "review_first" || req.body?.autonomy_mode === "assisted" || req.body?.autonomy_mode === "autopilot" ? { autonomy_mode: req.body.autonomy_mode } : {}),
        ...(req.body?.provider_connection_id !== undefined ? { provider_connection_id: typeof req.body.provider_connection_id === "string" ? req.body.provider_connection_id : null } : {}),
        ...(req.body?.model !== undefined ? { model: typeof req.body.model === "string" ? req.body.model : null } : {}),
        ...(typeof req.body?.timezone === "string" ? { timezone: req.body.timezone } : {}),
        ...(req.body?.trigger_spec !== undefined ? { recurrence: scheduleTriggerBody(req.body.trigger_spec) } : req.body?.recurrence !== undefined ? { recurrence: scheduleRecurrenceBody(req.body.recurrence) } : {}),
        ...(typeof req.body?.enabled === "boolean" ? { enabled: req.body.enabled } : {}),
        ...(req.body?.retry_policy !== undefined ? { retry_policy: req.body.retry_policy } : {}),
        ...(req.body?.concurrency_policy !== undefined ? { concurrency_policy: req.body.concurrency_policy } : {}),
      });
      return res.json(updated);
    } catch (error) { return sendScheduleError(res, error); }
  });

  app.delete("/api/schedules/:scheduleId", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const scheduleId = dependencies.getSingleParam(req.params.scheduleId);
    if (!scheduleId || !deleteUserSchedule(workspaceId, scheduleId)) return res.status(404).json({ code: "schedule_not_found", message: "Schedule not found." });
    return res.status(204).send();
  });

  app.get("/api/schedules/:scheduleId/runs", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const scheduleId = dependencies.getSingleParam(req.params.scheduleId);
    const items = scheduleId ? listUserScheduleRuns(workspaceId, scheduleId, Number(req.query.limit || 100)) : [];
    if (!scheduleId || (!getUserSchedule(workspaceId, scheduleId) && !items.length)) return res.status(404).json({ code: "schedule_not_found", message: "Schedule not found." });
    return res.json({ items });
  });

  app.get("/api/schedules/:scheduleId/runs/:runId", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const entry = getScheduleExecution(workspaceId, dependencies.getSingleParam(req.params.runId) || "");
    if (!entry || entry.run.schedule_id !== dependencies.getSingleParam(req.params.scheduleId)) return res.status(404).json({ code: "schedule_run_not_found", message: "Schedule execution not found." });
    return res.json(entry.run);
  });

  app.post("/api/schedules/:scheduleId/runs/:runId/cancel", (req: Request, res: Response) => {
    try {
      const run = dependencies.userScheduleRunner.cancel(dependencies.getActiveWorkspaceId() || "default",
        dependencies.getSingleParam(req.params.scheduleId) || "", dependencies.getSingleParam(req.params.runId) || "",
        typeof req.body?.reason === "string" ? req.body.reason : undefined);
      return res.status(["completed", "failed", "cancelled"].includes(run.status) ? 200 : 202).json(run);
    } catch (error) { return sendScheduleError(res, error); }
  });

  app.post("/api/schedules/:scheduleId/run", async (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const scheduleId = dependencies.getSingleParam(req.params.scheduleId);
      const schedule = scheduleId ? getUserSchedule(workspaceId, scheduleId) : null;
      if (!schedule) throw new Error("SCHEDULE_NOT_FOUND");
      return res.status(202).json(await dependencies.userScheduleRunner.runNow(schedule, req.header("Idempotency-Key") || undefined));
    } catch (error) { return sendScheduleError(res, error); }
  });
}
