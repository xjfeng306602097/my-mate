import { getSingleParam } from "../app-helpers/request-helpers.js";
import { getMcpServer, publicMcpServer, upsertMcpServer, type UpsertMcpServerInput } from "../mcp-server-store.js";
import { isPlainObject } from "../utils.js";
import type { Express, Request, Response } from "express";
import { getMcpHost } from "../mcp-host.js";
import { registerDesktopPluginRoutes } from "./desktop-plugin-routes.js";

export function registerDesktopControlRoutes(app: Express, dependencies: {
  isDesktopAuthorized(req: Request): boolean;
}): void {
  registerDesktopPluginRoutes(app, dependencies);
  app.post("/api/internal/desktop/control", async (req: Request, res: Response) => {
    if (!dependencies.isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const action = req.body?.action;
    if (action !== "status" && action !== "pause" && action !== "resume") {
      return res.status(400).json({ code: "invalid_request", message: "Desktop action must be status, pause, or resume." });
    }
    try {
      return res.json(await getMcpHost().controlDesktop(action));
    } catch (error) {
      return res.status(409).json({ code: "desktop_control_failed", message: error instanceof Error ? error.message : "Desktop control could not be confirmed." });
    }
  });

  app.post("/api/internal/desktop/registry/mcp-servers", async (req: Request, res: Response) => {
    if (!dependencies.isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const body = isPlainObject(req.body) ? req.body as unknown as UpsertMcpServerInput : null;
    if (!body || body.transport !== "stdio") {
      return res.status(400).json({ code: "mcp_stdio_invalid", message: "Desktop can configure only stdio MCP servers through this route." });
    }
    try {
      const workspaceId = typeof (body as unknown as Record<string, unknown>).workspace_id === "string"
        ? String((body as unknown as Record<string, unknown>).workspace_id).trim() || "default"
        : "default";
      const saved = upsertMcpServer(workspaceId, body);
      if (saved.enabled) {
        await getMcpHost().connect(saved.server_id, workspaceId).catch(() => undefined);
        if (req.body?.approve_permission_scopes === true) getMcpHost().grantCurrentToolScopes(saved.server_id, workspaceId, "desktop.mcp.configure");
      }
      else await getMcpHost().disconnect(saved.server_id, { workspaceId });
      return res.status(201).json(publicMcpServer(getMcpServer(saved.server_id, workspaceId) || saved));
    } catch (error) {
      return res.status(400).json({
        code: "mcp_server_invalid",
        message: error instanceof Error ? error.message : "MCP server configuration is invalid.",
      });
    }
  });

  app.post("/api/internal/desktop/registry/mcp-servers/:serverId/:operation(test|enable)", async (req: Request, res: Response) => {
    if (!dependencies.isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const serverId = getSingleParam(req.params.serverId) || "";
    const operation = getSingleParam(req.params.operation) || "";
    const body = isPlainObject(req.body) ? req.body : {};
    const workspaceId = typeof body.workspace_id === "string" && body.workspace_id.trim()
      ? body.workspace_id.trim()
      : "default";
    const record = getMcpServer(serverId, workspaceId);
    if (!record) return res.status(404).json({ code: "not_found", message: "MCP server not found." });
    if (record.transport !== "stdio") {
      return res.status(400).json({ code: "mcp_transport_invalid", message: "Desktop authorization is reserved for stdio MCP servers." });
    }
    try {
      const updated = operation === "enable"
        ? await getMcpHost().setEnabled(serverId, true, workspaceId, {
          approvePermissionScopes: body.approve_permission_scopes === true,
          grantedBy: "desktop.mcp.configure",
        })
        : await getMcpHost().connect(serverId, workspaceId);
      return res.json(publicMcpServer(updated));
    } catch (error) {
      const current = getMcpServer(serverId, workspaceId);
      return res.status(400).json({
        code: operation === "enable" ? "mcp_enable_failed" : "mcp_connection_failed",
        message: error instanceof Error ? error.message : "MCP operation failed.",
        ...(current ? { server: publicMcpServer(current) } : {}),
      });
    }
  });
}
