import type { Express, Request, Response } from "express";

interface AgentRunLike {
  agent_run_id: string;
  workspace_id: string;
  created_at: string;
  session_id?: string | null;
  workflow_run_id?: string | null;
  node_run_id?: string | null;
}

interface AgentDagNodeLike {
  node_id: string;
  task_id: string;
}

interface AgentDagLike {
  nodes: AgentDagNodeLike[];
}

interface AgentResultLike {
  verification: {
    status: string;
    evidence?: unknown;
  };
  error_code?: string | null;
  output?: unknown;
  artifact_refs?: unknown[];
}

interface AgentTaskLike {
  expected_output?: unknown;
  acceptance_criteria?: unknown[];
  verification_steps?: unknown[];
}

interface AgentRunEventLike {
  sequence: number;
}

/**
 * Projects durable Agent events for Studio-facing responses.
 * Provider reasoning is retained internally for continuation, but its text
 * must never cross the inspection or live-event boundary.
 */
export function publicAgentRunEvent<T extends AgentRunEventLike>(event: T): T {
  const candidate = event as T & {
    type?: unknown;
    summary?: unknown;
    payload?: unknown;
  };
  if (candidate.type !== "agent.reasoning.delta") return event;
  const payload = candidate.payload && typeof candidate.payload === "object" && !Array.isArray(candidate.payload)
    ? candidate.payload as Record<string, unknown>
    : {};
  const {
    text: _text,
    reasoning: _reasoning,
    reasoning_content: _reasoningContent,
    content: _content,
    delta: _delta,
    ...safePayload
  } = payload;
  return {
    ...event,
    summary: "Agent reasoning activity recorded.",
    payload: safePayload,
  } as T;
}

export interface AgentRunQueryRouteDependencies<
  TRun extends AgentRunLike,
  TMessage,
  TAction,
  TDag extends AgentDagLike,
  TResult extends AgentResultLike,
  TTask extends AgentTaskLike,
  TEvent extends AgentRunEventLike,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  listAgentRunsByStatus(workspaceId: string, status?: string): TRun[];
  paginateAgentRuns(records: TRun[], before: string | undefined, limit: number): unknown;
  getAgentRun(agentRunId: string): TRun | null;
  listRecentSessionMessages(sessionId: string, limit: number): TMessage[];
  stripMessageReasoningContent(message: TMessage): unknown;
  listRecentConversationActions(sessionId: string, limit: number): TAction[];
  publicConversationAction(action: TAction): unknown;
  getAgentDag(workspaceId: string, dagId: string): TDag | null;
  listAgentResults(taskId: string): TResult[];
  getAgentTask(workspaceId: string, taskId: string): TTask | null;
  listAgentRunEvents(input: {
    workspaceId: string;
    agentRunId: string;
    afterSequence?: number;
    limit: number;
  }): TEvent[];
}

export function parseAgentEventCursor(value: unknown): number {
  const parsed = Number(Array.isArray(value) ? value[0] : value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** Registers bounded, non-streaming AgentRun inspection routes. */
export function registerAgentRunQueryRoutes<
  TRun extends AgentRunLike,
  TMessage,
  TAction,
  TDag extends AgentDagLike,
  TResult extends AgentResultLike,
  TTask extends AgentTaskLike,
  TEvent extends AgentRunEventLike,
>(
  app: Express,
  dependencies: AgentRunQueryRouteDependencies<
    TRun,
    TMessage,
    TAction,
    TDag,
    TResult,
    TTask,
    TEvent
  >,
): void {
  app.get("/api/agent-runs", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const records = dependencies.listAgentRunsByStatus(workspaceId, status);
      return res.json(dependencies.paginateAgentRuns(
        records,
        dependencies.getSingleParam(req.query.before) || undefined,
        Number.parseInt(dependencies.getSingleParam(req.query.limit) || "100", 10),
      ));
    } catch (error) {
      return res.status(400).json({
        code: (error as { code?: string }).code || "agent_run_query_invalid",
        message: error instanceof Error ? error.message : "Agent runs could not be queried.",
      });
    }
  });

  app.get("/api/agent-runs/:agentRunId/inspection", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const agentRunId = dependencies.getSingleParam(req.params.agentRunId);
    const run = agentRunId ? dependencies.getAgentRun(agentRunId) : null;
    if (!run || run.workspace_id !== workspaceId) {
      return res.status(404).json({
        code: "agent_run_not_found",
        message: "Agent run not found.",
      });
    }

    const messageLimit = Math.max(
      1,
      Math.min(100, parseAgentEventCursor(req.query.message_limit) || 20),
    );
    const actionLimit = Math.max(
      1,
      Math.min(200, parseAgentEventCursor(req.query.action_limit) || 100),
    );
    const eventLimit = Math.max(
      1,
      Math.min(500, parseAgentEventCursor(req.query.event_limit) || 250),
    );
    const messages = run.session_id
      ? dependencies.listRecentSessionMessages(run.session_id, messageLimit)
          .map(dependencies.stripMessageReasoningContent)
      : [];
    const actions = run.session_id
      ? dependencies.listRecentConversationActions(run.session_id, actionLimit)
          .map(dependencies.publicConversationAction)
      : [];
    const dag = run.workflow_run_id
      ? dependencies.getAgentDag(workspaceId, run.workflow_run_id)
      : null;
    const node = dag?.nodes.find((candidate) => candidate.node_id === run.node_run_id) || null;
    const latestResult = node
      ? dependencies.listAgentResults(node.task_id).at(-1) || null
      : null;
    const task = node ? dependencies.getAgentTask(workspaceId, node.task_id) : null;
    const eventPage = dependencies.listAgentRunEvents({
      workspaceId,
      agentRunId: run.agent_run_id,
      limit: eventLimit + 1,
    });
    const events = eventPage.slice(0, eventLimit).map(publicAgentRunEvent);

    return res.json({
      agent_run_id: run.agent_run_id,
      child_session_id: run.session_id,
      messages,
      actions,
      events,
      acceptance_result: latestResult ? {
        status: latestResult.verification.status === "verified"
          ? "verified"
          : latestResult.verification.status === "rejected"
            ? "rejected"
            : "pending",
        evidence: latestResult.verification.evidence || {},
        error_code: latestResult.error_code || null,
      } : null,
      result_output: latestResult?.output || null,
      output_contract: task?.expected_output || {},
      acceptance_criteria: task?.acceptance_criteria || [],
      verification_steps: task?.verification_steps || [],
      artifacts: latestResult?.artifact_refs || [],
      latest_event_sequence: events.at(-1)?.sequence || 0,
      events_has_more: eventPage.length > eventLimit,
    });
  });

  app.get("/api/agent-runs/:agentRunId/events", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const agentRunId = dependencies.getSingleParam(req.params.agentRunId);
    const run = agentRunId ? dependencies.getAgentRun(agentRunId) : null;
    if (!run || run.workspace_id !== workspaceId) {
      return res.status(404).json({
        code: "agent_run_not_found",
        message: "Agent run not found.",
      });
    }
    const afterSequence = parseAgentEventCursor(req.query.after_sequence);
    const limit = Math.max(
      1,
      Math.min(500, parseAgentEventCursor(req.query.limit) || 250),
    );
    const page = dependencies.listAgentRunEvents({
      workspaceId,
      agentRunId: run.agent_run_id,
      afterSequence,
      limit: limit + 1,
    });
    const items = page.slice(0, limit).map(publicAgentRunEvent);
    return res.json({
      items,
      after_sequence: afterSequence,
      next_after_sequence: items.at(-1)?.sequence || afterSequence,
      has_more: page.length > limit,
    });
  });
}
