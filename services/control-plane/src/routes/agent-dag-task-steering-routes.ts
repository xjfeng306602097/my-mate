import { randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { AgentDagRecord, AgentTaskRecord } from "../types.js";
import type { SubagentProvider } from "../subagent-provider.js";
import {
  normalizeAgentTaskSteeringContext,
  projectTaskSteeringState,
  type AgentTaskSteeringMode,
} from "../agent-task-instruction-store.js";
import { isPlainObject } from "../utils.js";

export interface AgentDagTaskSteeringRouteDependencies {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  getAgentDag(workspaceId: string, dagId: string): AgentDagRecord | null;
  getAgentTask(workspaceId: string, taskId: string): AgentTaskRecord | null;
  getSubagentProvider(): SubagentProvider | null;
  invalidateSessionWorkspace(sessionId: string): void;
  sendDomainError(
    res: Response,
    error: unknown,
    fallback: {
      code: string;
      message: string;
      httpStatus: number;
      retryable: boolean;
      severity: "error" | "warning";
      remediation: string;
      domain: "orchestration";
    },
  ): Response;
}

export function registerAgentDagTaskSteeringRoutes(
  app: Express,
  dependencies: AgentDagTaskSteeringRouteDependencies,
): void {
  const {
    getActiveWorkspaceId,
    getSingleParam,
    getAgentDag,
    getAgentTask,
    getSubagentProvider,
    invalidateSessionWorkspace,
    sendDomainError,
  } = dependencies;

  const resolveTaskAndDag = (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const dagId = getSingleParam(req.params.dagId);
    const taskId = getSingleParam(req.params.taskId);
    const dag = dagId ? getAgentDag(workspaceId, dagId) : null;
    if (!dagId || !dag) {
      res.status(404).json({ code: "agent_dag_not_found", message: "Agent DAG not found." });
      return null;
    }
    const task = taskId ? getAgentTask(workspaceId, taskId) : null;
    const node = task
      ? dag.nodes.find((candidate) => candidate.task_id === task.task_id)
      : dag.nodes.find((candidate) => candidate.node_id === taskId);
    const resolvedTask = task || (node ? getAgentTask(workspaceId, node.task_id) : null);
    if (!resolvedTask || !node || resolvedTask.dag_id !== dag.dag_id) {
      res.status(404).json({ code: "subagent_task_not_found", message: "Subagent task not found for this Agent DAG." });
      return null;
    }
    return { workspaceId, dag, node, task: resolvedTask };
  };

  app.get("/api/agent-dags/:dagId/tasks/:taskId/steering", (req: Request, res: Response) => {
    const resolved = resolveTaskAndDag(req, res);
    if (!resolved) return;
    return res.json({
      dag_id: resolved.dag.dag_id,
      node_id: resolved.node.node_id,
      task_id: resolved.task.task_id,
      status: resolved.task.status,
      steering: projectTaskSteeringState(resolved.task),
    });
  });

  app.post("/api/agent-dags/:dagId/tasks/:taskId/steer", async (req: Request, res: Response) => {
    const resolved = resolveTaskAndDag(req, res);
    if (!resolved) return;
    const provider = getSubagentProvider();
    if (!provider) {
      return res.status(503).json({ code: "subagent_provider_unavailable", message: "Subagent steering provider is unavailable." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const instruction = typeof body.instruction === "string"
      ? body.instruction.trim()
      : typeof body.content === "string"
        ? body.content.trim()
        : "";
    if (!instruction) {
      return res.status(400).json({ code: "invalid_request", message: "instruction is required." });
    }
    const mode: AgentTaskSteeringMode = body.mode === "interrupt_now" ? "interrupt_now" : "next_round";
    const context = normalizeAgentTaskSteeringContext(body.context);
    const idempotencyKey = typeof body.idempotency_key === "string" && body.idempotency_key.trim()
      ? body.idempotency_key.trim().slice(0, 320)
      : `human:${req.get("x-request-id") || randomUUID()}`;
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 2_000) : undefined;
    try {
      const handle = await provider.followup({
        workspaceId: resolved.workspaceId,
        dagId: resolved.dag.dag_id,
        taskId: resolved.task.task_id,
        instruction,
        idempotencyKey,
        mode,
        ...(context ? { context } : {}),
        ...(reason ? { reason } : {}),
      });
      invalidateSessionWorkspace(resolved.dag.session_id);
      if (handle.child_session_id) invalidateSessionWorkspace(handle.child_session_id);
      const updatedTask = getAgentTask(resolved.workspaceId, resolved.task.task_id);
      return res.status(202).json({
        ok: true,
        accepted: true,
        kind: "subagent_instruction",
        ...handle,
        steering: projectTaskSteeringState(updatedTask),
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "subagent_steer_failed";
      const message = error instanceof Error ? error.message : "Subagent steering instruction could not be queued.";
      if ([
        "subagent_task_terminal",
        "subagent_waiting_human",
        "subagent_instruction_too_large",
        "subagent_instruction_conflict",
        "subagent_instruction_queue_full",
        "subagent_task_recovery_unavailable",
        "subagent_instruction_stale",
      ].includes(code)) {
        return res.status(409).json({ code, message });
      }
      return sendDomainError(res, error, {
        code: "subagent_steer_failed",
        message: "Subagent steering instruction could not be queued.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Only unfinished Subagent tasks without pending Human Gates can receive steering.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/tasks/:taskId/interrupt", async (req: Request, res: Response) => {
    const resolved = resolveTaskAndDag(req, res);
    if (!resolved) return;
    const provider = getSubagentProvider();
    if (!provider) {
      return res.status(503).json({ code: "subagent_provider_unavailable", message: "Subagent control provider is unavailable." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const mode = body.mode === "cancel" ? "cancel" : "pause";
    const reason = typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim().slice(0, 2_000)
      : mode === "cancel"
        ? "Cancelled by user from Studio."
        : "Paused by user for steering.";
    try {
      const handle = await provider.interrupt({
        workspaceId: resolved.workspaceId,
        dagId: resolved.dag.dag_id,
        taskId: resolved.task.task_id,
        mode,
        reason,
      });
      invalidateSessionWorkspace(resolved.dag.session_id);
      if (handle.child_session_id) invalidateSessionWorkspace(handle.child_session_id);
      return res.json({ ok: true, mode, ...handle });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "subagent_interrupt_failed";
      const message = error instanceof Error ? error.message : "Subagent task could not be interrupted.";
      if (["subagent_task_terminal", "subagent_task_interrupt_unavailable", "subagent_task_not_found"].includes(code)) {
        return res.status(code === "subagent_task_not_found" ? 404 : 409).json({ code, message });
      }
      return sendDomainError(res, error, {
        code: "subagent_interrupt_failed",
        message: "Subagent task could not be interrupted.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Only active or queued Subagent tasks can be paused or cancelled.",
        domain: "orchestration",
      });
    }
  });
}
