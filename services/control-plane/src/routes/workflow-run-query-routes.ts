import type { Express, Request, Response } from "express";

interface WorkflowSessionLike {
  session_id: string;
  workspace_id?: string | null;
}

interface WorkflowDagLike {
  dag_id: string;
  session_id: string;
  workspace_id: string;
  parent_dag_id?: string | null;
  source_message_id?: string | null;
}

interface WorkflowRunSummaryLike {
  attempt_count: number;
  output_summary: {
    result_count: number;
    change_set_count: number;
  };
  endpoints: {
    attempts: string;
    outputs: string;
  };
}

interface WorkflowAgentRunLike {
  agent_run_id: string;
}

interface WorkflowCheckpointLike {
  source_user_message_id: string;
}

interface WorkflowActivityEventLike {
  sequence: number;
}

interface CursorPage<T> {
  items: T[];
  has_more: boolean;
  next_before: string | null;
}

interface WorkflowRunFactsLike<
  TDag,
  TGate,
  TAgentRun,
  TChangeSet,
  TSummary,
> {
  summary: TSummary;
  dags: TDag[];
  gates: TGate[];
  agentRuns: TAgentRun[];
  changeSets: TChangeSet[];
  aggregation: unknown;
}

export interface WorkflowRunQueryRouteDependencies<
  TSession extends WorkflowSessionLike,
  TDag extends WorkflowDagLike,
  TTask,
  TGate,
  TAgentRun extends WorkflowAgentRunLike,
  TChangeSet,
  TActivityChangeSet,
  TSummary extends WorkflowRunSummaryLike,
  TEvent,
  TCheckpoint extends WorkflowCheckpointLike,
  TActivityEvent extends WorkflowActivityEventLike,
  TOutput,
> {
  getSingleParam(value: unknown): string | null;
  getSession(sessionId: string): TSession | null;
  listAgentDags(workspaceId: string, sessionId: string): TDag[];
  paginateWorkflowRunRoots(input: {
    roots: TDag[];
    limit: number;
    before?: string;
  }): CursorPage<TDag>;
  listSessionChangeSets(sessionId: string): TChangeSet[];
  normalizeActivityChangeSets(changeSets: TChangeSet[]): TActivityChangeSet[];
  workflowRunListSummaries(
    rootDags: TDag[],
    sessionDags: TDag[],
    sessionChangeSets?: TChangeSet[],
  ): TSummary[];
  workflowRunRoot(sessionId: string, workflowRunId: string): TDag | null;
  workflowRunFacts(
    rootDag: TDag,
    sessionDags?: TDag[],
    sessionChangeSets?: TChangeSet[],
  ): WorkflowRunFactsLike<TDag, TGate, TAgentRun, TChangeSet, TSummary>;
  listAgentTasks(workspaceId: string, dagId: string): TTask[];
  workflowRunAttemptsPage(
    agentRuns: TAgentRun[],
    before: string,
    requestedLimit: number,
  ): CursorPage<TAgentRun>;
  workflowRunOutputsPage(
    facts: WorkflowRunFactsLike<TDag, TGate, TAgentRun, TChangeSet, TSummary>,
    before: string,
    requestedLimit: number,
  ): CursorPage<TOutput>;
  auditPersistedWorkflowLifecycle(
    rootDag: TDag,
    input: { sessionDags: TDag[]; allChangeSets: TChangeSet[] },
  ): unknown;
  listAgentDagEvents(input: {
    workspaceId: string;
    dagId: string;
    limit: number;
  }): TEvent[];
  listTaskCheckpoints(sessionId: string): TCheckpoint[];
  projectTaskActivityEvents(input: {
    rootDag: TDag;
    dags: TDag[];
    dagEvents: TEvent[];
    agentRuns: TAgentRun[];
    gates: TGate[];
    checkpoints: TCheckpoint[];
    changeSets: TActivityChangeSet[];
  }): TActivityEvent[];
}

function queryError(
  res: Response,
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
) {
  return res.status(400).json({
    code: (error as { code?: string })?.code || fallbackCode,
    message: error instanceof Error ? error.message : fallbackMessage,
  });
}

/**
 * Registers the read-only Workflow Run surface.
 *
 * Projection and persistence stay behind explicit dependencies. This module
 * owns only Session/run scoping, bounded cursor parsing, response envelopes,
 * and stable HTTP errors.
 */
export function registerWorkflowRunQueryRoutes<
  TSession extends WorkflowSessionLike,
  TDag extends WorkflowDagLike,
  TTask,
  TGate,
  TAgentRun extends WorkflowAgentRunLike,
  TChangeSet,
  TActivityChangeSet,
  TSummary extends WorkflowRunSummaryLike,
  TEvent,
  TCheckpoint extends WorkflowCheckpointLike,
  TActivityEvent extends WorkflowActivityEventLike,
  TOutput,
>(
  app: Express,
  dependencies: WorkflowRunQueryRouteDependencies<
    TSession,
    TDag,
    TTask,
    TGate,
    TAgentRun,
    TChangeSet,
    TActivityChangeSet,
    TSummary,
    TEvent,
    TCheckpoint,
    TActivityEvent,
    TOutput
  >,
): void {
  app.get("/api/sessions/:sessionId/workflow-runs", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const session = sessionId ? dependencies.getSession(sessionId) : null;
    if (!session) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const requestedLimit = Number.parseInt(
      dependencies.getSingleParam(req.query.limit) || "20",
      10,
    );
    const before = dependencies.getSingleParam(req.query.before) || undefined;
    try {
      const sessionDags = dependencies.listAgentDags(
        session.workspace_id || "default",
        session.session_id,
      );
      const roots = sessionDags.filter((dag) => !dag.parent_dag_id);
      const page = dependencies.paginateWorkflowRunRoots({
        roots,
        limit: Number.isInteger(requestedLimit) ? requestedLimit : 20,
        before,
      });
      const sessionChangeSets = dependencies.listSessionChangeSets(session.session_id);
      const items = dependencies.workflowRunListSummaries(
        page.items,
        sessionDags,
        sessionChangeSets,
      );
      return res.json({ items, has_more: page.has_more, next_before: page.next_before });
    } catch (error) {
      return queryError(
        res,
        error,
        "workflow_run_query_invalid",
        "Workflow Runs could not be queried.",
      );
    }
  });

  app.get("/api/sessions/:sessionId/workflow-runs/:workflowRunId", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const workflowRunId = dependencies.getSingleParam(req.params.workflowRunId);
    const rootDag = sessionId && workflowRunId
      ? dependencies.workflowRunRoot(sessionId, workflowRunId)
      : null;
    if (!rootDag) {
      return res.status(404).json({
        code: "workflow_run_not_found",
        message: "Workflow Run not found for this Session.",
      });
    }
    const sessionDags = dependencies.listAgentDags(rootDag.workspace_id, rootDag.session_id);
    const sessionChangeSets = dependencies.listSessionChangeSets(rootDag.session_id);
    const facts = dependencies.workflowRunFacts(rootDag, sessionDags, sessionChangeSets);
    const tasks = facts.dags.flatMap((dag) =>
      dependencies.listAgentTasks(rootDag.workspace_id, dag.dag_id)
    );
    const attempts = dependencies.workflowRunAttemptsPage(facts.agentRuns, "", 50);
    const outputs = dependencies.workflowRunOutputsPage(facts, "", 1);
    const lifecycleAudit = dependencies.auditPersistedWorkflowLifecycle(rootDag, {
      sessionDags,
      allChangeSets: sessionChangeSets,
    });
    const detail = {
      run: facts.summary,
      dags: facts.dags,
      tasks,
      gates: facts.gates,
      attempt_count: facts.summary.attempt_count,
      output_count:
        facts.summary.output_summary.result_count +
        facts.summary.output_summary.change_set_count,
    };
    return res.json({
      workflow_run: facts.summary,
      detail,
      // Compatibility fields keep existing technical DAG consumers working
      // while Studio migrates to the Workflow Run contract.
      dag: rootDag,
      aggregation: facts.aggregation,
      lifecycle_audit: lifecycleAudit,
      workflow: {
        dags: facts.dags,
        tasks,
        gates: facts.gates,
        agent_runs: attempts.items,
      },
      attempts: {
        items: attempts.items.map((run) => ({
          ...run,
          events_endpoint: `/api/agent-runs/${encodeURIComponent(run.agent_run_id)}/events`,
        })),
        has_more: attempts.has_more,
        next_before: attempts.next_before,
        endpoint: facts.summary.endpoints.attempts,
      },
      outputs: {
        count:
          facts.summary.output_summary.result_count +
          facts.summary.output_summary.change_set_count,
        has_more: outputs.items.length > 0,
        endpoint: facts.summary.endpoints.outputs,
      },
    });
  });

  app.get("/api/sessions/:sessionId/workflow-runs/:workflowRunId/events", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const workflowRunId = dependencies.getSingleParam(req.params.workflowRunId);
    const rootDag = sessionId && workflowRunId
      ? dependencies.workflowRunRoot(sessionId, workflowRunId)
      : null;
    if (!rootDag) {
      return res.status(404).json({
        code: "workflow_run_not_found",
        message: "Workflow Run not found for this Session.",
      });
    }
    const sessionDags = dependencies.listAgentDags(rootDag.workspace_id, rootDag.session_id);
    const sessionChangeSets = dependencies.listSessionChangeSets(rootDag.session_id);
    const facts = dependencies.workflowRunFacts(rootDag, sessionDags, sessionChangeSets);
    const eventPages = facts.dags.map((dag) => dependencies.listAgentDagEvents({
      workspaceId: rootDag.workspace_id,
      dagId: dag.dag_id,
      limit: 1_000,
    }));
    const checkpoints = rootDag.source_message_id
      ? dependencies.listTaskCheckpoints(rootDag.session_id).filter(
          (checkpoint) => checkpoint.source_user_message_id === rootDag.source_message_id,
        )
      : [];
    const projected = dependencies.projectTaskActivityEvents({
      rootDag,
      dags: facts.dags,
      dagEvents: eventPages.flat(),
      agentRuns: facts.agentRuns,
      gates: facts.gates,
      checkpoints,
      changeSets: dependencies.normalizeActivityChangeSets(facts.changeSets),
    });
    const after = Math.max(
      0,
      Number.parseInt(dependencies.getSingleParam(req.query.after) || "0", 10) || 0,
    );
    const requestedLimit = Number.parseInt(
      dependencies.getSingleParam(req.query.limit) || "100",
      10,
    );
    const limit = Math.max(
      1,
      Math.min(500, Number.isInteger(requestedLimit) ? requestedLimit : 100),
    );
    const remaining = projected.filter((event) => event.sequence > after);
    const items = remaining.slice(0, limit);
    return res.json({
      items,
      after,
      next_after: items.at(-1)?.sequence || after,
      has_more: remaining.length > limit,
      source_truncated: eventPages.some((events) => events.length === 1_000),
    });
  });

  app.get("/api/sessions/:sessionId/workflow-runs/:workflowRunId/attempts", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const workflowRunId = dependencies.getSingleParam(req.params.workflowRunId);
    const rootDag = sessionId && workflowRunId
      ? dependencies.workflowRunRoot(sessionId, workflowRunId)
      : null;
    if (!rootDag) {
      return res.status(404).json({
        code: "workflow_run_not_found",
        message: "Workflow Run not found for this Session.",
      });
    }
    try {
      const facts = dependencies.workflowRunFacts(rootDag);
      const page = dependencies.workflowRunAttemptsPage(
        facts.agentRuns,
        dependencies.getSingleParam(req.query.before) || "",
        Number.parseInt(dependencies.getSingleParam(req.query.limit) || "50", 10),
      );
      return res.json({
        ...page,
        items: page.items.map((run) => ({
          ...run,
          events_endpoint: `/api/agent-runs/${encodeURIComponent(run.agent_run_id)}/events`,
        })),
      });
    } catch (error) {
      return queryError(
        res,
        error,
        "workflow_attempt_query_invalid",
        "Workflow attempts could not be queried.",
      );
    }
  });

  app.get("/api/sessions/:sessionId/workflow-runs/:workflowRunId/outputs", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const workflowRunId = dependencies.getSingleParam(req.params.workflowRunId);
    const rootDag = sessionId && workflowRunId
      ? dependencies.workflowRunRoot(sessionId, workflowRunId)
      : null;
    if (!rootDag) {
      return res.status(404).json({
        code: "workflow_run_not_found",
        message: "Workflow Run not found for this Session.",
      });
    }
    try {
      const facts = dependencies.workflowRunFacts(rootDag);
      return res.json(dependencies.workflowRunOutputsPage(
        facts,
        dependencies.getSingleParam(req.query.before) || "",
        Number.parseInt(dependencies.getSingleParam(req.query.limit) || "50", 10),
      ));
    } catch (error) {
      return queryError(
        res,
        error,
        "workflow_output_query_invalid",
        "Workflow outputs could not be queried.",
      );
    }
  });
}
