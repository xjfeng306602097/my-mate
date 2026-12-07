import type { Express, Request, Response } from "express";
import type { AgentDagBudgetExtension } from "../agent-orchestration-store.js";

interface AgentDagLike {
  dag_id: string;
  status: string;
}

interface ProposalLike {
  proposal_id: string;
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

export interface AgentDagRunControlRouteDependencies<
  TDag extends AgentDagLike,
  TProposal extends ProposalLike,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  resolveAuthorizedAgentDag(workspaceId: string, requestedId: string): {
    dag: TDag;
    proposal: TProposal | null;
  };
  listAgentDagGates(workspaceId: string, dagId: string): Array<{ status: string }>;
  runAgentDag(input: { workspaceId: string; dagId: string }): Promise<unknown>;
  cancelAgentDag(input: { workspaceId: string; dagId: string; reason: string }): TDag;
  pauseAgentDag(input: { workspaceId: string; dagId: string; reason: string }): TDag;
  resumeAgentDag(input: { workspaceId: string; dagId: string; reason: string; budgetExtension?: AgentDagBudgetExtension }): TDag;
  retryAgentDag(input: { workspaceId: string; dagId: string; reason: string }): TDag;
  synthesizeAgentDagOutcome(workspaceId: string, dagId: string): Promise<unknown>;
  sendDomainError(res: Response, error: unknown, fallback: DomainErrorFallback): Response;
}

/** Registers AgentDag run, pause, resume, retry, and cancellation controls. */
export function registerAgentDagRunControlRoutes<
  TDag extends AgentDagLike,
  TProposal extends ProposalLike,
>(
  app: Express,
  dependencies: AgentDagRunControlRouteDependencies<TDag, TProposal>,
): void {
  app.post("/api/agent-dags/:dagId/run", (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag, proposal } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      if (["completed", "failed", "cancelled"].includes(dag.status)) {
        return res.json({ ok: true, dag_id: dag.dag_id, status: dag.status, terminal: true });
      }
      if (dag.status === "waiting_human" && dependencies.listAgentDagGates(workspaceId, dag.dag_id).some(gate => gate.status === "pending")) {
        return res.status(409).json({
          code: "agent_dag_waiting_human",
          message: "Resolve the pending Human Gate or reviewer decision before resuming this DAG.",
        });
      }
      void dependencies.runAgentDag({ workspaceId, dagId: dag.dag_id })
        .then(() => dependencies.synthesizeAgentDagOutcome(workspaceId, dag.dag_id))
        .catch((error) => {
          console.error(`Agent DAG run failed for ${workspaceId}/${dag.dag_id}:`, error);
        });
      return res.status(202).json({
        ok: true,
        accepted: true,
        dag_id: dag.dag_id,
        proposal_id: proposal?.proposal_id || null,
        status: dag.status === "running" ? "running" : "queued",
      });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_run_failed",
        message: "Agent DAG run failed.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Confirm the owning proposal and resolve any blocking DAG state before running it.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/cancel", (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      return res.json(dependencies.cancelAgentDag({
        workspaceId,
        dagId: dag.dag_id,
        reason: typeof req.body?.reason === "string" ? req.body.reason : "Cancelled by user.",
      }));
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
        httpStatus: 404,
        retryable: false,
        severity: "warning",
        remediation: "Refresh the DAG list and select an existing Agent DAG.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/pause", (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      return res.json(dependencies.pauseAgentDag({
        workspaceId,
        dagId: dag.dag_id,
        reason: typeof req.body?.reason === "string" ? req.body.reason : "Paused by user.",
      }));
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_pause_failed",
        message: "Agent DAG could not be paused.",
        httpStatus: 409,
        retryable: false,
        severity: "warning",
        remediation: "Only an active Agent DAG can be paused. Its completed work is retained for resume.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/resume", (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      return res.status(202).json(dependencies.resumeAgentDag({
        workspaceId,
        dagId: dag.dag_id,
        reason: typeof req.body?.reason === "string" ? req.body.reason : "Resume requested by user.",
        budgetExtension: req.body?.budget && typeof req.body.budget === "object" && !Array.isArray(req.body.budget)
          ? req.body.budget as AgentDagBudgetExtension
          : undefined,
      }));
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_resume_failed",
        message: "Agent DAG could not be resumed.",
        httpStatus: 409,
        retryable: false,
        severity: "warning",
        remediation: "Resume only a paused Agent DAG after its active interruption has settled.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/retry", (req: Request, res: Response) => {
    try {
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const { dag } = dependencies.resolveAuthorizedAgentDag(workspaceId, dagId);
      return res.json(dependencies.retryAgentDag({
        workspaceId,
        dagId: dag.dag_id,
        reason: typeof req.body?.reason === "string" ? req.body.reason : "Retry requested by user.",
      }));
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_retry_failed",
        message: "Agent DAG retry failed.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Retry only a failed or waiting DAG that still has recoverable nodes.",
        domain: "orchestration",
      });
    }
  });
}
