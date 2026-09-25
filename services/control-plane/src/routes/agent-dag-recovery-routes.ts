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
  error_message?: string | null;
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
      if (before.status === "running") {
        return res.status(409).json({
          code: "agent_dag_aggregation_running",
          message: "The Main Agent final summary is already running.",
          aggregation: before,
        });
      }
      const message = await dependencies.synthesizeAgentDagOutcome(workspaceId, dag.dag_id);
      const aggregation = dependencies.agentDagAggregationProjection(workspaceId, dag);
      if (!message || aggregation.status !== "completed") {
        return res.status(502).json({
          code: "agent_dag_aggregation_failed",
          message: aggregation.error_message || "The Main Agent final summary failed.",
          aggregation,
        });
      }
      return res.json({ ok: true, message, aggregation });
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
