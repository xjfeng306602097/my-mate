import type { Express, Request, Response } from "express";

import { isPlainObject } from "../utils.js";

interface AgentDagLike {
  dag_id: string;
  session_id: string;
  status: string;
}

interface SessionLike {}

interface ProposalLike {
  proposal_id: string;
}

interface AggregationLike {
  status: string;
  error_code?: string | null;
  error_message?: string | null;
  summary_message_id?: string | null;
}

interface AuditEntry {
  workspaceId: string;
  principalId: string;
  action: string;
  method: string;
  path: string;
  resourceType: string;
  resourceId: string;
  outcome: "allowed";
  statusCode: number;
  metadata: Record<string, string | null>;
}

interface DomainErrorFallback {
  code: string;
  message: string;
  httpStatus: number;
  retryable: boolean;
  severity: "error" | "warning";
  remediation: string;
  domain: "orchestration";
}

export interface AgentDagRecoveryRouteDependencies<
  TDag extends AgentDagLike,
  TSession extends SessionLike,
  TProposal extends ProposalLike,
  TAggregation extends AggregationLike,
  TFork extends AgentDagLike,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  requestActor(req: Request): string;
  getAgentDag(workspaceId: string, dagId: string): TDag | null;
  getSession(sessionId: string): TSession | null;
  assertTaskExecutionRouteAllowsOrchestration(session: TSession, reason: string): { upgraded_from_direct?: boolean } | void;
  saveSession?(session: TSession): void;
  forkAgentDag(input: {
    workspaceId: string;
    dagId: string;
    checkpointId: string | null;
    state?: Record<string, unknown>;
    idempotencyKey: string;
    createdBy: string;
  }): TFork;
  startPartialDeliveryRepair(input: { workspaceId: string; dagId: string; createdBy: string }): TFork;
  runPartialDeliveryRepair(workspaceId: string, dagId: string): Promise<unknown>;
  appendAuditEvent(input: AuditEntry): unknown;
  resolveAuthorizedAgentDag(workspaceId: string, requestedId: string): {
    dag: TDag;
    proposal: TProposal | null;
  };
  repairAgentDagTerminalEvent(input: { workspaceId: string; dagId: string }): {
    terminal?: boolean;
    lease_held?: boolean;
    [key: string]: unknown;
  };
  agentDagAggregationProjection(workspaceId: string, dag: TDag): TAggregation;
  synthesizeAgentDagOutcome(workspaceId: string, dagId: string): Promise<unknown>;
  sendDomainError(res: Response, error: unknown, fallback: DomainErrorFallback): Response;
}

/** Registers checkpoint fork and terminal Main Agent aggregation routes. */
export function registerAgentDagRecoveryRoutes<
  TDag extends AgentDagLike,
  TSession extends SessionLike,
  TProposal extends ProposalLike,
  TAggregation extends AggregationLike,
  TFork extends AgentDagLike,
>(
  app: Express,
  dependencies: AgentDagRecoveryRouteDependencies<TDag, TSession, TProposal, TAggregation, TFork>,
): void {
  app.post("/api/agent-dags/:dagId/fork", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const sourceDag = dependencies.getAgentDag(workspaceId, dagId);
      const sourceSession = sourceDag?.session_id ? dependencies.getSession(sourceDag.session_id) : null;
      if (sourceSession) {
        const routeCheck = dependencies.assertTaskExecutionRouteAllowsOrchestration(sourceSession, "forking this Agent DAG");
        if (routeCheck?.upgraded_from_direct) dependencies.saveSession?.(sourceSession);
      }
      const checkpointId = typeof req.body?.checkpoint_id === "string" ? req.body.checkpoint_id : null;
      const idempotencyKey = typeof req.body?.idempotency_key === "string" && req.body.idempotency_key.trim()
        ? `fork:${req.body.idempotency_key.trim()}`
        : `fork:${dagId}:${checkpointId || "latest"}`;
      const actor = dependencies.requestActor(req);
      const fork = dependencies.forkAgentDag({
        workspaceId,
        dagId,
        checkpointId,
        state: isPlainObject(req.body?.state) ? req.body.state : undefined,
        idempotencyKey,
        createdBy: actor,
      });
      dependencies.appendAuditEvent({
        workspaceId,
        principalId: actor,
        action: "agent_dag.fork",
        method: req.method,
        path: req.path,
        resourceType: "agent_dag",
        resourceId: fork.dag_id,
        outcome: "allowed",
        statusCode: 201,
        metadata: {
          source_dag_id: dagId,
          checkpoint_id: checkpointId,
          idempotency_key: idempotencyKey,
        },
      });
      return res.status(201).json({ fork });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_fork_failed",
        message: "Agent DAG fork could not be created.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Fork only an existing DAG from a durable checkpoint or its latest state.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/continue-partial", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) return res.status(404).json({ code: "agent_dag_not_found", message: "Workflow not found." });
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      const actor = dependencies.requestActor(req);
      const fork = dependencies.startPartialDeliveryRepair({ workspaceId, dagId: dag.dag_id, createdBy: actor });
      dependencies.appendAuditEvent({ workspaceId, principalId: actor, action: "agent_dag.continue_partial",
        method: req.method, path: req.path, resourceType: "agent_dag", resourceId: fork.dag_id, outcome: "allowed", statusCode: 202,
        metadata: { source_dag_id: dag.dag_id } });
      if (fork.status === "ready") void dependencies.runPartialDeliveryRepair(workspaceId, fork.dag_id).catch(() => {});
      return res.status(202).json({ dag_id: fork.dag_id, source_dag_id: dag.dag_id, status: fork.status });
    } catch (error) {
      return dependencies.sendDomainError(res, error, { code: "agent_dag_partial_repair_failed", message: "Could not continue the partial workflow.",
        httpStatus: 409, retryable: false, severity: "warning", remediation: "Add the missing input to the original workspace and continue the latest partial delivery.", domain: "orchestration" });
    }
  });

  app.post("/api/agent-dags/:dagId/aggregate", async (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      if (!["completed", "failed", "cancelled"].includes(dag.status)) {
        return res.status(409).json({
          code: "agent_dag_not_terminal",
          message: "The Main Agent can summarize only after the Agent DAG reaches a terminal state.",
          aggregation: dependencies.agentDagAggregationProjection(workspaceId, dag),
        });
      }
      const repair = dependencies.repairAgentDagTerminalEvent({ workspaceId, dagId: dag.dag_id });
      if (repair.terminal !== true || repair.lease_held === true) {
        return res.status(409).json({
          code: "agent_dag_terminal_repair_pending",
          message: "The workflow status is still being finalized. Try the final summary again shortly.",
          repair,
        });
      }
      const before = dependencies.agentDagAggregationProjection(workspaceId, dag);
      if (before.status === "completed") {
        return res.json({ ok: true, already_completed: true, aggregation: before });
      }
      const deliveryPending = (aggregation: TAggregation) => res.status(409).json({
        code: aggregation.error_code || (aggregation.status === "running" ? "agent_dag_aggregation_running" : "agent_dag_delivery_deferred"),
        message: aggregation.error_message || (aggregation.status === "running"
          ? "The Main Agent final summary is already running." : "Final delivery has not started yet. Try again shortly."),
        retryable: true,
        aggregation,
      });
      if (before.status === "running") return deliveryPending(before);
      const message = await dependencies.synthesizeAgentDagOutcome(workspaceId, dag.dag_id);
      const aggregation = dependencies.agentDagAggregationProjection(workspaceId,
        dependencies.resolveAuthorizedAgentDag(workspaceId, dagId).dag);
      if (aggregation.status === "completed") {
        const published = isPlainObject(message) && message.message_id === aggregation.summary_message_id;
        return res.json({ ok: true, ...(published ? { message } : { already_completed: true }), aggregation });
      }
      if (aggregation.status === "running" || aggregation.status === "not_started") return deliveryPending(aggregation);
      return res.status(502).json({
        code: "agent_dag_aggregation_failed",
        message: aggregation.error_message || "The Main Agent final summary failed.",
        aggregation,
      });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_aggregation_failed",
        message: "The Main Agent final summary could not be recovered.",
        httpStatus: 502,
        retryable: true,
        severity: "error",
        remediation: "Inspect the aggregation AgentRun and retry after its provider is available.",
        domain: "orchestration",
      });
    }
  });
}
