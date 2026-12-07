import type { Express, Request, Response } from "express";
import { getSingleParam as defaultGetSingleParam } from "../app-helpers/request-helpers.js";
import { getRequestAuthContext } from "../request-security.js";
import { WorkspaceTerminalError, type WorkspaceTerminalHost } from "../workspace-terminal-host.js";

export interface WorkspaceTerminalRoutesDependencies {
  host: WorkspaceTerminalHost;
  resolveWorkspaceRoot: (sessionId: string) => string | null;
  resolveSessionExists?: (sessionId: string) => boolean;
  resolveUserId?: (req: Request, sessionId: string) => string;
  getSingleParam?: (value: unknown) => string | null;
}

function sendTerminalError(res: Response, error: unknown): Response {
  if (error instanceof WorkspaceTerminalError) {
    return res.status(error.statusCode).json({
      code: error.code,
      message: error.message,
    });
  }
  const shape = error && typeof error === "object"
    ? (error as { code?: unknown; statusCode?: unknown; message?: unknown })
    : {};
  const status = typeof shape.statusCode === "number" && shape.statusCode >= 400 && shape.statusCode <= 599
    ? shape.statusCode
    : 500;
  const code = typeof shape.code === "string" && shape.code.trim()
    ? shape.code.trim()
    : "terminal_execution_failed";
  const message = error instanceof Error
    ? error.message
    : typeof shape.message === "string" && shape.message.trim()
      ? shape.message
      : "Workspace terminal command failed.";
  return res.status(status).json({ code, message });
}

export function registerWorkspaceTerminalRoutes(
  app: Express,
  deps: WorkspaceTerminalRoutesDependencies,
): void {
  const {
    host,
    resolveWorkspaceRoot,
    resolveSessionExists,
    resolveUserId,
  } = deps;
  const getSingleParam = deps.getSingleParam ?? defaultGetSingleParam;

  app.get("/api/sessions/:sessionId/terminal/history", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    }
    if (resolveSessionExists && !resolveSessionExists(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    res.setHeader("Cache-Control", "no-store");
    const workspaceRoot = resolveWorkspaceRoot(sessionId);
    return res.json(host.getHistory(sessionId, workspaceRoot));
  });

  app.post("/api/sessions/:sessionId/terminal/exec", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    }
    if (resolveSessionExists && !resolveSessionExists(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }

    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const command = typeof body.command === "string" ? body.command : "";
    if (!command.trim()) {
      return res.status(400).json({ code: "invalid_request", message: "command is required." });
    }

    let timeoutSeconds: number | undefined;
    if (body.timeout_seconds !== undefined) {
      const parsed = Number(body.timeout_seconds);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return res.status(400).json({
          code: "invalid_request",
          message: "timeout_seconds must be a positive number.",
        });
      }
      timeoutSeconds = parsed;
    }

    const workspaceRoot = resolveWorkspaceRoot(sessionId);
    if (!workspaceRoot) {
      return res.status(409).json({
        code: "workspace_not_bound",
        message: "No authorized workspace directory is bound to this session.",
      });
    }

    const userId = resolveUserId
      ? resolveUserId(req, sessionId)
      : getRequestAuthContext()?.principal.principal_id || "user";

    res.setHeader("Cache-Control", "no-store");
    try {
      const entry = await host.exec({
        sessionId,
        workspaceRoot,
        command,
        timeoutSeconds,
        userId,
      });
      return res.json(entry);
    } catch (error) {
      return sendTerminalError(res, error);
    }
  });

  app.post("/api/sessions/:sessionId/terminal/close", async (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({ code: "invalid_request", message: "sessionId is required." });
    }
    if (resolveSessionExists && !resolveSessionExists(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    res.setHeader("Cache-Control", "no-store");
    const result = await host.closeSession(sessionId);
    return res.json(result);
  });
}
