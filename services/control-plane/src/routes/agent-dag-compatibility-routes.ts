import type { Express, Request, Response } from "express";

/** Keeps retired direct AgentDag mutations explicit during the compatibility window. */
export function registerAgentDagCompatibilityRoutes(app: Express): void {
  app.post("/api/agent-dags", (req: Request, res: Response) => {
    return res.status(410).json({
      code: "direct_agent_dag_creation_retired",
      message: "Direct AgentDag creation was retired. Create or edit a DagProposal for the Session, then confirm it before execution.",
      proposal_endpoint: typeof req.body?.session_id === "string"
        ? `/api/sessions/${encodeURIComponent(req.body.session_id)}/dag-proposals`
        : null,
    });
  });

  app.post("/api/agent-dags/:dagId/tasks", (_req: Request, res: Response) => {
    return res.status(410).json({
      code: "direct_agent_dag_mutation_retired",
      message: "Runtime AgentDag nodes are immutable. Revise the owning DagProposal and confirm a new revision.",
    });
  });
}
