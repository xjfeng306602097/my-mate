import type { Express, Request, Response } from "express";
import { getMcpHost } from "../mcp-host.js";
import { completeMcpOAuth, hasMcpOAuthTokens, revokeMcpOAuth, startMcpOAuth } from "../mcp-oauth.js";
import { getMcpServer } from "../mcp-server-store.js";

const CALLBACK_PATH = "/mcp/oauth/callback";

function loopbackRedirect(req: Request): string | null {
  const host = req.get("host") || "";
  const hostname = host.replace(/:\d+$/u, "").replace(/^\[|\]$/gu, "");
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) return null;
  return `http://${host}${CALLBACK_PATH}`;
}

function page(res: Response, status: number, message: string): Response {
  return res.status(status).type("html").send(`<!doctype html><meta charset="utf-8"><title>My Mate</title><p>${message}</p>`);
}

export function registerMcpOAuthRoutes(app: Express): void {
  app.post("/api/registry/mcp-servers/:serverId/oauth/start", async (req: Request, res: Response) => {
    const server = getMcpServer(String(req.params.serverId));
    if (!server || server.transport !== "streamable-http" || !server.url) {
      return res.status(404).json({ code: "mcp_oauth_unsupported", message: "OAuth requires a Streamable HTTP MCP connector." });
    }
    const redirectUrl = loopbackRedirect(req);
    if (!redirectUrl) return res.status(400).json({ code: "mcp_oauth_redirect_invalid", message: "OAuth must be started through the local control plane." });
    try {
      const started = await startMcpOAuth({ workspaceId: server.workspace_id, serverId: server.server_id, serverUrl: server.url, redirectUrl });
      if (started.status === "authorized") await getMcpHost().connect(server.server_id, server.workspace_id).catch(() => undefined);
      return res.json(started);
    } catch (error) {
      return res.status(502).json({ code: "mcp_oauth_failed", message: error instanceof Error ? error.message.slice(0, 500) : "OAuth could not be started." });
    }
  });

  app.get("/api/registry/mcp-servers/:serverId/oauth", (req: Request, res: Response) => {
    const server = getMcpServer(String(req.params.serverId));
    if (!server) return res.status(404).json({ code: "not_found", message: "MCP server not found." });
    return res.json({ authorized: hasMcpOAuthTokens(server.workspace_id, server.server_id) });
  });

  app.delete("/api/registry/mcp-servers/:serverId/oauth", async (req: Request, res: Response) => {
    const server = getMcpServer(String(req.params.serverId));
    if (!server || !server.url) return res.status(404).json({ code: "not_found", message: "MCP server not found." });
    const result = await revokeMcpOAuth({ workspaceId: server.workspace_id, serverId: server.server_id, serverUrl: server.url });
    await getMcpHost().disconnect(server.server_id, { workspaceId: server.workspace_id });
    return res.json({ authorized: false, ...result });
  });

  // Outside /api: the browser redirect carries no credentials; the single-use state is the authenticator.
  app.get(CALLBACK_PATH, async (req: Request, res: Response) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) return page(res, 400, "Authorization failed. You can close this window.");
    try {
      const done = await completeMcpOAuth({ state, code });
      void getMcpHost().connect(done.serverId, done.workspaceId).catch(() => undefined);
      return page(res, 200, "Connector authorized. You can close this window.");
    } catch {
      return page(res, 400, "Authorization failed or expired. Start again from My Mate.");
    }
  });
}
