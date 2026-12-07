import type { Express, Request, Response } from "express";

import { agentDagObservabilityProjection } from "../agent-dag-observability.js";
import type { AgentDagRecord, AgentRunRecord } from "../types.js";
import { parseAgentEventCursor } from "./agent-run-query-routes.js";

interface AgentDagLike {
  dag_id: string;
  session_id: string;
  workspace_id: string;
  parent_dag_id?: string | null;
  updated_at: string;
}

interface AgentRunLike {
  workflow_run_id?: string | null;
  node_run_id?: string | null;
}

interface AgentDagEventLike {
  sequence: number;
}

export interface AgentDagQueryRouteDependencies<
  TDag extends AgentDagLike,
  TRun extends AgentRunLike,
  TTask,
  TMessage,
  TGate,
  TEvent extends AgentDagEventLike,
  TStateEdit,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  listAgentDags(workspaceId: string, sessionId?: string): TDag[];
  paginateAgentDags(records: TDag[], before: string | undefined, limit: number): unknown;
  getAgentDag(workspaceId: string, dagId: string): TDag | null;
  listWorkflowAgentRuns(workspaceId: string, dagId: string): TRun[];
  listAgentTasks(workspaceId: string, dagId: string): TTask[];
  listAgentMessages(workspaceId: string, dagId: string): TMessage[];
  listAgentDagGates(workspaceId: string, dagId: string): TGate[];
  agentDagAggregationProjection(workspaceId: string, dag: TDag): unknown;
  agentDagTimingProjection?(dag: TDag, runs: TRun[], gates: TGate[]): unknown;
  getAgentDagRunGridView(input: {
    workspaceId: string;
    dagId: string;
    maxRuns: number;
  }): unknown | null;
  listAgentDagEvents(input: {
    workspaceId: string;
    dagId: string;
    afterSequence?: number;
    limit: number;
  }): TEvent[];
  getNodeExecutionEvidenceView(input: {
    workspaceId: string;
    dagId: string;
    nodeId: string;
  }): unknown | null;
  listAgentDagStateEdits(workspaceId: string, dagId: string): TStateEdit[];
}

/** Registers non-streaming, read-only AgentDag inspection routes. */
export function registerAgentDagQueryRoutes<
  TDag extends AgentDagLike,
  TRun extends AgentRunLike,
  TTask,
  TMessage,
  TGate,
  TEvent extends AgentDagEventLike,
  TStateEdit,
>(
  app: Express,
  dependencies: AgentDagQueryRouteDependencies<
    TDag,
    TRun,
    TTask,
    TMessage,
    TGate,
    TEvent,
    TStateEdit
  >,
): void {
  app.get("/api/agent-dags", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const sessionId = typeof req.query.session_id === "string"
        ? req.query.session_id
        : undefined;
      const records = dependencies.listAgentDags(workspaceId, sessionId);
      return res.json(dependencies.paginateAgentDags(
        records,
        dependencies.getSingleParam(req.query.before) || undefined,
        Number.parseInt(dependencies.getSingleParam(req.query.limit) || "100", 10),
      ));
    } catch (error) {
      return res.status(400).json({
        code: (error as { code?: string }).code || "agent_dag_query_invalid",
        message: error instanceof Error ? error.message : "Agent DAGs could not be queried.",
      });
    }
  });

  app.get("/api/agent-dags/:dagId", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    const dag = dagId ? dependencies.getAgentDag(workspaceId, dagId) : null;
    if (!dag) {
      return res.status(404).json({
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
      });
    }
    const sessionDags = dependencies.listAgentDags(workspaceId, dag.session_id);
    const workflowDags: TDag[] = [];
    const pendingDagIds = [dag.dag_id];
    const visitedDagIds = new Set<string>();
    while (pendingDagIds.length) {
      const currentDagId = pendingDagIds.shift()!;
      if (visitedDagIds.has(currentDagId)) continue;
      visitedDagIds.add(currentDagId);
      const currentDag = currentDagId === dag.dag_id
        ? dag
        : sessionDags.find((item) => item.dag_id === currentDagId) || null;
      if (!currentDag) continue;
      workflowDags.push(currentDag);
      pendingDagIds.push(...sessionDags
        .filter((item) => item.parent_dag_id === currentDagId)
        .map((item) => item.dag_id));
    }
    const workflowDagIds = new Set(workflowDags.map((item) => item.dag_id));
    const allWorkflowAgentRuns = workflowDags.flatMap((item) =>
      dependencies.listWorkflowAgentRuns(workspaceId, item.dag_id)
    );
    const workflowAgentRuns = allWorkflowAgentRuns.filter((run) =>
      !!run.workflow_run_id &&
      workflowDagIds.has(run.workflow_run_id) &&
      // Aggregation reduce runs belong to the Workflow but are not graph-node
      // attempts and must not inflate the inspection lifecycle.
      !!run.node_run_id
    );
    const gates = dependencies.listAgentDagGates(workspaceId, dag.dag_id);
    const hasObservabilityShape = "nodes" in dag && Array.isArray((dag as unknown as AgentDagRecord).nodes)
      && "budget_usage" in dag && typeof (dag as unknown as AgentDagRecord).budget_usage === "object";
    return res.json({
      dag,
      tasks: dependencies.listAgentTasks(workspaceId, dag.dag_id),
      agent_runs: workflowAgentRuns.filter((run) => run.workflow_run_id === dag.dag_id),
      messages: dependencies.listAgentMessages(workspaceId, dag.dag_id),
      gates,
      aggregation: dependencies.agentDagAggregationProjection(workspaceId, dag),
      ...(dependencies.agentDagTimingProjection ? {
        timing: dependencies.agentDagTimingProjection(dag, allWorkflowAgentRuns, gates),
      } : {}),
      ...(hasObservabilityShape ? {
        observability: agentDagObservabilityProjection({
          dag: dag as unknown as AgentDagRecord,
          runs: allWorkflowAgentRuns as unknown as AgentRunRecord[],
        }),
      } : {}),
      workflow: {
        dags: workflowDags,
        tasks: workflowDags.flatMap((item) =>
          dependencies.listAgentTasks(workspaceId, item.dag_id)
        ),
        agent_runs: workflowAgentRuns,
        messages: workflowDags.flatMap((item) =>
          dependencies.listAgentMessages(workspaceId, item.dag_id)
        ),
        gates: workflowDags.flatMap((item) =>
          dependencies.listAgentDagGates(workspaceId, item.dag_id)
        ),
      },
    });
  });

  app.get("/api/agent-dags/:dagId/grid", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    const maxRuns = Number.parseInt(String(req.query.max_runs || "12"), 10);
    const grid = dagId ? dependencies.getAgentDagRunGridView({
      workspaceId,
      dagId,
      maxRuns: Number.isInteger(maxRuns) ? maxRuns : 12,
    }) : null;
    if (!grid) {
      return res.status(404).json({
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
      });
    }
    return res.json(grid);
  });

  app.get("/api/agent-dags/:dagId/events", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    const dag = dagId ? dependencies.getAgentDag(workspaceId, dagId) : null;
    if (!dag) {
      return res.status(404).json({
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
      });
    }
    const afterSequence = parseAgentEventCursor(req.query.after_sequence);
    const limit = Math.max(
      1,
      Math.min(500, parseAgentEventCursor(req.query.limit) || 250),
    );
    const page = dependencies.listAgentDagEvents({
      workspaceId,
      dagId: dag.dag_id,
      afterSequence,
      limit: limit + 1,
    });
    const items = page.slice(0, limit);
    return res.json({
      items,
      after_sequence: afterSequence,
      next_after_sequence: items.at(-1)?.sequence || afterSequence,
      has_more: page.length > limit,
    });
  });

  app.get("/api/agent-dags/:dagId/nodes/:nodeId/evidence", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    const nodeId = dependencies.getSingleParam(req.params.nodeId);
    const evidence = dagId && nodeId
      ? dependencies.getNodeExecutionEvidenceView({ workspaceId, dagId, nodeId })
      : null;
    if (!evidence) {
      return res.status(404).json({
        code: "agent_dag_node_not_found",
        message: "Agent DAG node not found.",
      });
    }
    return res.json(evidence);
  });

  app.get("/api/agent-dags/:dagId/state-edits", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    if (!dagId || !dependencies.getAgentDag(workspaceId, dagId)) {
      return res.status(404).json({
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
      });
    }
    return res.json({ items: dependencies.listAgentDagStateEdits(workspaceId, dagId) });
  });

  app.get("/api/agent-dags/:dagId/gates", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    if (!dagId || !dependencies.getAgentDag(workspaceId, dagId)) {
      return res.status(404).json({
        code: "agent_dag_not_found",
        message: "Agent DAG not found.",
      });
    }
    return res.json({ items: dependencies.listAgentDagGates(workspaceId, dagId) });
  });
}
