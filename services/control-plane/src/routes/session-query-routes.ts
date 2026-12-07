import type { Express, Request, Response } from "express";

interface SessionMessageLike {
  message_id: string;
}

interface SessionWorkspaceProjection<TWorkspace extends object> {
  workspace: TWorkspace | null;
  cacheStatus: string;
  timings: Array<{ name: string; duration_ms: number }>;
}

export interface SessionQueryRouteDependencies<
  TFilters,
  TSessionSummary extends object,
  TWorkspace extends object,
  TMessage extends SessionMessageLike,
> {
  getSingleParam(value: unknown): string | null;
  buildSessionListFilters(query: Request["query"]): TFilters;
  listSessionSummaries(filters: TFilters, options?: { limit?: number }): unknown[];
  listCompactSessionSummaries(filters: TFilters): unknown[];
  listTaskTreeSessionSummaries(filters: TFilters): unknown[];
  getStorageRevision(): number;
  buildSessionSummary(sessionId: string): TSessionSummary | null;
  resolveSessionWorkspaceRun(
    sessionId: string,
    runId: string,
    session: TSessionSummary,
  ): unknown;
  buildCachedSessionWorkspaceDetailResponse(
    sessionId: string,
    runId: string | null,
    session: TSessionSummary,
    includeConversation: boolean,
    storageRevision: number,
  ): SessionWorkspaceProjection<TWorkspace>;
  listSessionInterventions(sessionId: string): unknown[];
  listSessionDagPatches(sessionId: string): unknown[];
  getLatestTaskCheckpoint(sessionId: string): unknown;
  getTaskCheckpointSessionAggregate(sessionId: string): unknown;
  sessionExists(sessionId: string): boolean;
  getSessionLifecycleTrace?(sessionId: string, options: { limit: number; after: string }): unknown;
  listSessionMessagePage(
    sessionId: string,
    options: { beforeMessageId: string; limit: number },
  ): {
    items: TMessage[];
    hasMore: boolean;
    nextBeforeMessageId: string | null;
  };
  buildSessionThreadMessages(
    sessionId: string,
    options: { persistedMessageLimit: number },
  ): TMessage[];
  stripMessageReasoningContent(message: TMessage): unknown;
  listSessionActionPage(sessionId: string, options: { beforeActionId: string; limit: number }): {
    items: unknown[];
    hasMore: boolean;
    nextBeforeActionId: string | null;
  };
}

/**
 * Registers the read-only Session query surface.
 *
 * Expensive summary and workspace projections stay behind explicit domain
 * dependencies. The route layer owns only HTTP parsing, bounded pagination,
 * cache/timing headers, and stable response/error contracts.
 */
export function registerSessionQueryRoutes<
  TFilters,
  TSessionSummary extends object,
  TWorkspace extends object,
  TMessage extends SessionMessageLike,
>(
  app: Express,
  dependencies: SessionQueryRouteDependencies<TFilters, TSessionSummary, TWorkspace, TMessage>,
): void {
  app.get("/api/sessions", (req: Request, res: Response) => {
    const filters = dependencies.buildSessionListFilters(req.query);
    const projection = dependencies.getSingleParam(req.query.projection);
    const limit = Number(dependencies.getSingleParam(req.query.limit));
    const items = projection === "task_tree"
      ? dependencies.listTaskTreeSessionSummaries(filters)
      : projection === "compact"
        ? dependencies.listCompactSessionSummaries(filters)
        : dependencies.listSessionSummaries(filters, { limit: Number.isInteger(limit) && limit > 0 ? limit : undefined });
    // `limit` was accepted and ignored, so a one-item probe paid for the
    // whole inventory. Items are already ordered newest first.
    return res.json({ items: Number.isInteger(limit) && limit > 0 ? items.slice(0, limit) : items, filters });
  });

  app.get("/api/sessions/:sessionId", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }

    // Capture the durable-write fence before summary materialization. Legacy
    // summary reads may lazily persist compatibility state; those writes are
    // part of this request and must not make a no-change cache entry look stale
    // on the next request.
    const sessionProjectionStorageRevision = dependencies.getStorageRevision();
    const session = dependencies.buildSessionSummary(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const selectedRunId = dependencies.getSingleParam(req.query.run_id);
    if (
      selectedRunId &&
      !dependencies.resolveSessionWorkspaceRun(sessionId, selectedRunId, session)
    ) {
      return res.status(404).json({
        code: "run_not_found",
        message: "Requested run is not linked to the session.",
      });
    }

    const includeParam = dependencies.getSingleParam(req.query.include);
    const includeConversation =
      !includeParam ||
      includeParam.split(",").map((item) => item.trim()).includes("conversation");
    const workspaceProjection = dependencies.buildCachedSessionWorkspaceDetailResponse(
      sessionId,
      selectedRunId || null,
      session,
      includeConversation,
      sessionProjectionStorageRevision,
    );
    if (!workspaceProjection.workspace) {
      return res.status(404).json({
        code: "not_found",
        message: "Session workspace not found.",
      });
    }
    res.setHeader("x-my-mate-session-projection-cache", workspaceProjection.cacheStatus);
    if (workspaceProjection.timings.length) {
      res.setHeader(
        "server-timing",
        workspaceProjection.timings
          .map((timing) => `${timing.name};dur=${timing.duration_ms.toFixed(1)}`)
          .join(", "),
      );
    }
    return res.json({
      ...workspaceProjection.workspace,
      interventions: dependencies.listSessionInterventions(sessionId),
      dag_patches: dependencies.listSessionDagPatches(sessionId),
      task_checkpoint: dependencies.getLatestTaskCheckpoint(sessionId),
      task_checkpoint_session_aggregate:
        dependencies.getTaskCheckpointSessionAggregate(sessionId),
    });
  });

  app.get("/api/sessions/:sessionId/messages", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!dependencies.sessionExists(sessionId)) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(500, Math.floor(requestedLimit))
      : 200;
    const beforeMessageId = dependencies.getSingleParam(req.query.before);
    if (beforeMessageId) {
      const page = dependencies.listSessionMessagePage(sessionId, {
        beforeMessageId,
        limit,
      });
      return res.json({
        items: page.items.map(dependencies.stripMessageReasoningContent),
        total: null,
        truncated: page.hasMore,
        has_more: page.hasMore,
        next_before_message_id: page.nextBeforeMessageId,
      });
    }

    const allMessages = dependencies.buildSessionThreadMessages(sessionId, {
      persistedMessageLimit: limit + 1,
    });
    const items = limit >= allMessages.length ? allMessages : allMessages.slice(-limit);
    const nextBeforeMessageId = items[0]?.message_id || null;
    const hasMore = items.length < allMessages.length || Boolean(nextBeforeMessageId &&
      dependencies.listSessionMessagePage(sessionId, { beforeMessageId: nextBeforeMessageId, limit: 1 }).items.length);
    return res.json({
      items,
      total: hasMore ? null : items.length,
      truncated: hasMore,
      has_more: hasMore,
      next_before_message_id: nextBeforeMessageId,
    });
  });

  app.get("/api/sessions/:sessionId/conversation-actions", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId || !dependencies.sessionExists(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.max(1, Math.min(200, Math.floor(requestedLimit))) : 100;
    const page = dependencies.listSessionActionPage(sessionId, { beforeActionId: dependencies.getSingleParam(req.query.before) || "", limit });
    return res.json({ items: page.items, has_more: page.hasMore, next_before_action_id: page.nextBeforeActionId });
  });

  app.get("/api/sessions/:sessionId/lifecycle-trace", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId || !dependencies.sessionExists(sessionId)) return res.status(404).json({ code: "not_found", message: "Session not found." });
    if (!dependencies.getSessionLifecycleTrace) return res.status(503).json({ code: "trace_unavailable", message: "Lifecycle tracing is unavailable." });
    const value = Number(req.query.limit);
    const limit = Number.isFinite(value) && value > 0 ? Math.min(500, Math.floor(value)) : 200;
    return res.json(dependencies.getSessionLifecycleTrace(sessionId, { limit, after: dependencies.getSingleParam(req.query.after) || "" }));
  });
}
