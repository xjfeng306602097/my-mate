import type { Express, Request, Response } from "express";

import { parseAgentEventCursor, publicAgentRunEvent } from "./agent-run-query-routes.js";

interface AgentRunLike {
  agent_run_id: string;
  workspace_id: string;
}

interface AgentDagLike {
  dag_id: string;
}

interface AgentEventLike {
  sequence: number;
}

export interface AgentEventStreamRouteDependencies<
  TRun extends AgentRunLike,
  TDag extends AgentDagLike,
  TAgentRunEvent extends AgentEventLike,
  TAgentDagEvent extends AgentEventLike,
> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  getAgentRun(agentRunId: string): TRun | null;
  getAgentDag(workspaceId: string, dagId: string): TDag | null;
  listAgentRunEvents(input: {
    workspaceId: string;
    agentRunId: string;
    afterSequence: number;
    limit: number;
  }): TAgentRunEvent[];
  subscribeAgentRunEvents(agentRunId: string, listener: (event?: TAgentRunEvent) => void): () => void;
  listAgentDagEvents(input: {
    workspaceId: string;
    dagId: string;
    afterSequence: number;
    limit: number;
  }): TAgentDagEvent[];
  subscribeAgentDagEvents(dagId: string, listener: (event?: TAgentDagEvent) => void): () => void;
  scheduleHeartbeat?(writeHeartbeat: () => void, intervalMs: number): () => void;
}

function defaultScheduleHeartbeat(writeHeartbeat: () => void, intervalMs: number): () => void {
  const interval = setInterval(writeHeartbeat, intervalMs);
  return () => clearInterval(interval);
}

function initializeEventStream(res: Response): void {
  res.status(200);
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache, no-transform");
  res.setHeader("connection", "keep-alive");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders();
}

/** Registers durable, resumable AgentRun and AgentDag SSE streams. */
export function registerAgentEventStreamRoutes<
  TRun extends AgentRunLike,
  TDag extends AgentDagLike,
  TAgentRunEvent extends AgentEventLike,
  TAgentDagEvent extends AgentEventLike,
>(
  app: Express,
  dependencies: AgentEventStreamRouteDependencies<TRun, TDag, TAgentRunEvent, TAgentDagEvent>,
): void {
  const scheduleHeartbeat = dependencies.scheduleHeartbeat || defaultScheduleHeartbeat;

  app.get("/api/agent-runs/:agentRunId/events/stream", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const agentRunId = dependencies.getSingleParam(req.params.agentRunId);
    const run = agentRunId ? dependencies.getAgentRun(agentRunId) : null;
    if (!run || run.workspace_id !== workspaceId) {
      return res.status(404).json({ code: "agent_run_not_found", message: "Agent run not found." });
    }
    let cursor = Math.max(
      parseAgentEventCursor(req.query.after_sequence),
      parseAgentEventCursor(req.headers["last-event-id"]),
    );
    initializeEventStream(res);

    const writeEvent = (event: TAgentRunEvent) => {
      if (event.sequence <= cursor) return;
      cursor = event.sequence;
      res.write(`id: ${event.sequence}\n`);
      res.write("event: agent.event\n");
      res.write(`data: ${JSON.stringify(publicAgentRunEvent(event))}\n\n`);
    };
    const drainEvents = () => {
      while (true) {
        const before = cursor;
        const events = dependencies.listAgentRunEvents({
          workspaceId, agentRunId: run.agent_run_id, afterSequence: cursor, limit: 250,
        });
        for (const event of events) writeEvent(event);
        if (events.length < 250 || cursor <= before) break;
      }
    };
    const unsubscribe = dependencies.subscribeAgentRunEvents(run.agent_run_id, (event) => {
      if (event && event.sequence <= cursor) return;
      if (event?.sequence === cursor + 1) writeEvent(event);
      else drainEvents();
    });
    drainEvents();
    const stopHeartbeat = scheduleHeartbeat(() => {
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ agent_run_id: run.agent_run_id, sequence: cursor })}\n\n`);
    }, 15_000);
    req.on("close", () => {
      unsubscribe();
      stopHeartbeat();
    });
  });

  app.get("/api/agent-dags/:dagId/events/stream", (req: Request, res: Response) => {
    const workspaceId = dependencies.getActiveWorkspaceId() || "default";
    const dagId = dependencies.getSingleParam(req.params.dagId);
    const dag = dagId ? dependencies.getAgentDag(workspaceId, dagId) : null;
    if (!dag) {
      return res.status(404).json({ code: "agent_dag_not_found", message: "Agent DAG not found." });
    }
    let cursor = Math.max(
      parseAgentEventCursor(req.query.after_sequence), parseAgentEventCursor(req.headers["last-event-id"]));
    initializeEventStream(res);

    const writeEvent = (event: TAgentDagEvent) => {
      if (event.sequence <= cursor) return;
      cursor = event.sequence;
      res.write(`id: ${event.sequence}\n`);
      res.write("event: orchestration.event\n");
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const drainEvents = () => {
      while (true) {
        const before = cursor;
        const events = dependencies.listAgentDagEvents({
          workspaceId, dagId: dag.dag_id, afterSequence: cursor, limit: 250,
        });
        for (const event of events) writeEvent(event);
        if (events.length < 250 || cursor <= before) break;
      }
    };
    const unsubscribe = dependencies.subscribeAgentDagEvents(dag.dag_id, (event) => {
      if (event && event.sequence <= cursor) return;
      if (event?.sequence === cursor + 1) writeEvent(event);
      else drainEvents();
    });
    drainEvents();
    const stopHeartbeat = scheduleHeartbeat(() => {
      res.write(`event: heartbeat\ndata: ${JSON.stringify({ dag_id: dag.dag_id, sequence: cursor })}\n\n`);
    }, 15_000);
    req.on("close", () => {
      unsubscribe();
      stopHeartbeat();
    });
  });
}
