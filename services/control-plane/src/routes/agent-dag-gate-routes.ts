import type { Express, Request, Response } from "express";

import { isPlainObject } from "../utils.js";

interface AgentDagGateLike {
  gate_id: string;
  dag_id: string;
  category?: string | null;
  auto_resume: boolean;
}

interface AgentDagLike {
  dag_id: string;
  session_id: string;
}

interface SessionLike {
  metadata?: unknown;
}

interface WorkspaceBindingLike {
  status: string;
  access: string;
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

export interface AgentDagGateRouteDependencies<
  TGate extends AgentDagGateLike,
  TDag extends AgentDagLike,
  TSession extends SessionLike,
  TBinding extends WorkspaceBindingLike,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  requestActor(req: Request): string;
  getAgentDagGate(workspaceId: string, gateId: string): TGate | null;
  getAgentDag(workspaceId: string, dagId: string): TDag | null;
  getSession(sessionId: string): TSession | null;
  getActiveSessionWorkspaceBinding(sessionId: string): TBinding | null;
  resolveAgentDagGate(input: {
    workspaceId: string;
    gateId: string;
    approved: boolean;
    response: Record<string, unknown>;
    resolvedBy: string;
    resume?: boolean;
  }): TGate;
  requestBusinessRevision?(gate: TGate, feedback: string): unknown | null;
  runAgentDag(input: { workspaceId: string; dagId: string }): Promise<unknown>;
  synthesizeAgentDagOutcome(workspaceId: string, dagId: string): Promise<unknown>;
  sendDomainError(res: Response, error: unknown, fallback: DomainErrorFallback): Response;
}

/** Registers Human Gate resolution with fail-closed Workspace authorization. */
export function registerAgentDagGateRoutes<
  TGate extends AgentDagGateLike,
  TDag extends AgentDagLike,
  TSession extends SessionLike,
  TBinding extends WorkspaceBindingLike,
>(
  app: Express,
  dependencies: AgentDagGateRouteDependencies<TGate, TDag, TSession, TBinding>,
): void {
  app.post("/api/agent-dags/:dagId/gates/:gateId/resolve", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      const gateId = dependencies.getSingleParam(req.params.gateId);
      const gate = gateId ? dependencies.getAgentDagGate(workspaceId, gateId) : null;
      if (!dagId || !gate || gate.dag_id !== dagId) {
        return res.status(404).json({ code: "agent_dag_gate_not_found", message: "Agent DAG Gate not found." });
      }

      if (gate.category === "workspace_authorization" && req.body?.approved === true) {
        const gateDag = dependencies.getAgentDag(workspaceId, gate.dag_id);
        const gateOwnerSession = gateDag ? dependencies.getSession(gateDag.session_id) : null;
        const gateOwnerMetadata = gateOwnerSession?.metadata && isPlainObject(gateOwnerSession.metadata)
          ? gateOwnerSession.metadata
          : {};
        const gateOwnerSessionId = typeof gateOwnerMetadata.coding_workspace_owner_session_id === "string" &&
          gateOwnerMetadata.coding_workspace_owner_session_id.trim()
          ? gateOwnerMetadata.coding_workspace_owner_session_id.trim()
          : gateDag?.session_id || "";
        const gateBinding = gateOwnerSessionId
          ? dependencies.getActiveSessionWorkspaceBinding(gateOwnerSessionId)
          : null;
        if (!gateBinding || gateBinding.status !== "active" || gateBinding.access !== "sandbox-write") {
          return res.status(409).json({
            code: "workspace_write_not_authorized",
            message: "Authorize the Task Workspace from My Mate Desktop (sandbox-write) before approving this Gate.",
          });
        }
      }

      if (req.body?.approved === false && !gate.category && dependencies.requestBusinessRevision) {
        const feedback = isPlainObject(req.body?.response) && typeof req.body.response.feedback === "string"
          ? req.body.response.feedback : "";
        const revision = dependencies.requestBusinessRevision(gate, feedback);
        if (revision) return res.json({ gate, human_review_queued: true, review: revision, auto_resume_started: false });
      }

      const resolved = dependencies.resolveAgentDagGate({
        workspaceId,
        gateId: gate.gate_id,
        approved: req.body?.approved === true,
        response: isPlainObject(req.body?.response) ? req.body.response : {},
        resolvedBy: dependencies.requestActor(req),
        resume: req.body?.resume === true,
      });
      const resumeStarted = resolved.auto_resume || req.body?.resume === true;
      if (resumeStarted) {
        void dependencies.runAgentDag({ workspaceId, dagId: gate.dag_id })
          .then(() => dependencies.synthesizeAgentDagOutcome(workspaceId, gate.dag_id))
          .catch((error) => {
            console.error(`Agent DAG gate wakeup failed for ${workspaceId}/${gate.dag_id}:`, error);
          });
      }
      return res.json({ gate: resolved, auto_resume_started: resumeStarted });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_gate_resolve_failed",
        message: "Agent DAG Gate could not be resolved.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Refresh the gate and resolve only a pending Human Gate.",
        domain: "orchestration",
      });
    }
  });
}
