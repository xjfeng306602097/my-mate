import type { Express, Request, Response } from "express";
import { isPlainObject } from "../utils.js";
import { isProviderConnectionBody } from "../app-request-validators.js";
import type { UpsertSkillRequest } from "../types.js";
import { disableSkill, getSkill, listSkills, upsertSkill } from "../registry-store.js";
import { getActiveWorkspaceId } from "../request-security.js";
import { getCapabilityPluginHost } from "../plugin-host.js";
import { getMcpHost } from "../mcp-host.js";
import { registerMcpOAuthRoutes } from "./mcp-oauth-routes.js";
import { listMcpConnectorPresets } from "../mcp-connector-presets.js";
import { getMcpServer, listMcpServers, publicMcpServer, upsertMcpServer, type UpsertMcpServerInput } from "../mcp-server-store.js";
import { disableProviderConnection, enableProviderConnection, getProviderConnection, listProviderConnections, providerConnectionStatus, recordProviderConnectionVerification, upsertProviderConnection } from "../provider-connection-store.js";
import { getDesktopAgentConnection } from "../desktop-codex-conversation.js";
import { deleteProviderConnection, inspectProviderConnectionReferences, migrateProviderConnectionReferences, ProviderConnectionLifecycleError } from "../provider-connection-lifecycle.js";
import type { runDoctor } from "../diagnostics/doctor-service.js";
import type { DoctorRuntime } from "../diagnostics/types.js";
import { registerRegistryPluginRoutes } from "./registry-plugin-routes.js";

interface RegistryRouteDependencies {
  getSingleParam(value: unknown): string | null;
  requestActor(req: Request): string;
  rejectGovernanceProtectedMutation(res: Response, action: "skill.upsert" | "skill.disable"): boolean;
  listUnifiedAgentCapabilities(workspaceId: string): unknown[];
  runProviderDoctor(request: Parameters<typeof runDoctor>[0]): ReturnType<typeof runDoctor>;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSkillBody(value: unknown): value is UpsertSkillRequest {
  if (!isPlainObject(value)) {
    return false;
  }
  if ("skill_id" in value && typeof value.skill_id !== "string") {
    return false;
  }
  if (typeof value.name !== "string" || !value.name.trim()) {
    return false;
  }
  if ("description" in value && typeof value.description !== "string") {
    return false;
  }
  if ("category" in value && typeof value.category !== "string") {
    return false;
  }
  if ("allowed_tools" in value && !isStringArray(value.allowed_tools)) {
    return false;
  }
  if ("input_schema" in value && !isPlainObject(value.input_schema)) {
    return false;
  }
  if ("output_contract" in value && !isPlainObject(value.output_contract)) {
    return false;
  }
  if ("tags" in value && !isStringArray(value.tags)) {
    return false;
  }
  if ("status" in value && value.status !== "active" && value.status !== "disabled") {
    return false;
  }
  if ("metadata" in value && !isPlainObject(value.metadata)) {
    return false;
  }
  return true;
}

export function registerRegistryRoutes(app: Express, dependencies: RegistryRouteDependencies): void {
  const { getSingleParam, requestActor, rejectGovernanceProtectedMutation, listUnifiedAgentCapabilities, runProviderDoctor } = dependencies;
  app.get("/api/registry/skills", (req: Request, res: Response) => {
    const status = getSingleParam(req.query.status as string | string[] | undefined);
    const items = listSkills(status === "active" || status === "disabled" ? status : undefined);
    return res.json({ items });
  });

  app.post("/api/registry/skills", (req: Request, res: Response) => {
    if (rejectGovernanceProtectedMutation(res, "skill.upsert")) return;
    if (!isSkillBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "name is required.",
      });
    }
    try {
      const skill = upsertSkill(req.body);
      return res.status(201).json(skill);
    } catch (error) {
      return res.status(400).json({
        code: "invalid_skill",
        message: error instanceof Error ? error.message : "Skill upsert failed.",
      });
    }
  });

  app.get("/api/registry/skills/:skillId", (req: Request, res: Response) => {
    const skillId = getSingleParam(req.params.skillId);
    if (!skillId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "skillId is required.",
      });
    }
    const skill = getSkill(skillId);
    if (!skill) {
      return res.status(404).json({
        code: "not_found",
        message: "Skill not found.",
      });
    }
    return res.json(skill);
  });

  app.post("/api/registry/skills/:skillId/disable", (req: Request, res: Response) => {
    const skillId = getSingleParam(req.params.skillId);
    if (!skillId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "skillId is required.",
      });
    }
    if (rejectGovernanceProtectedMutation(res, "skill.disable")) return;
    try {
      return res.json(disableSkill(skillId));
    } catch (error) {
      if (error instanceof Error && error.message === "SKILL_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Skill not found.",
        });
      }
      return res.status(400).json({
        code: "invalid_skill",
        message: error instanceof Error ? error.message : "Skill disable failed.",
      });
    }
  });

  app.get("/api/registry/capabilities", (_req: Request, res: Response) => {
    getCapabilityPluginHost().ensureDiscovered();
    return res.json({ items: listUnifiedAgentCapabilities(getActiveWorkspaceId() || "default") });
  });

  registerRegistryPluginRoutes(app, {
    pluginHost: getCapabilityPluginHost(),
    getSingleParam,
  });

  registerMcpOAuthRoutes(app);

  app.get("/api/registry/mcp-connector-presets", (_req: Request, res: Response) => {
    return res.json({ items: listMcpConnectorPresets() });
  });

  app.get("/api/registry/mcp-servers", (_req: Request, res: Response) => {
    return res.json({ items: listMcpServers().map(publicMcpServer) });
  });

  app.post("/api/registry/mcp-servers", async (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body as unknown as UpsertMcpServerInput : null;
    if (!body || typeof body.name !== "string" || typeof body.transport !== "string") {
      return res.status(400).json({ code: "invalid_request", message: "MCP server name and transport are required." });
    }
    if (body.transport === "stdio") {
      return res.status(403).json({
        code: "desktop_authorization_required",
        message: "Stdio MCP servers must be configured through My Mate Desktop confirmation.",
      });
    }
    try {
      const saved = upsertMcpServer(getActiveWorkspaceId() || "default", body);
      if (saved.enabled) {
        await getMcpHost().connect(saved.server_id).catch(() => undefined);
        if (req.body?.approve_permission_scopes === true) getMcpHost().grantCurrentToolScopes(saved.server_id, saved.workspace_id, "registry.manage");
      }
      else await getMcpHost().disconnect(saved.server_id);
      return res.status(201).json(publicMcpServer(getMcpServer(saved.server_id) || saved));
    } catch (error) {
      return res.status(400).json({
        code: "mcp_server_invalid",
        message: error instanceof Error ? error.message : "MCP server could not be saved.",
      });
    }
  });

  app.post("/api/registry/mcp-servers/reload", async (_req: Request, res: Response) => {
    await getMcpHost().reload(getActiveWorkspaceId() || "default");
    return res.json({ items: listMcpServers().map(publicMcpServer) });
  });

  app.post("/api/registry/mcp-servers/:serverId/test", async (req: Request, res: Response) => {
    const serverId = getSingleParam(req.params.serverId) || "";
    if (!serverId) return res.status(400).json({ code: "invalid_request", message: "serverId is required." });
    if (getMcpServer(serverId)?.transport === "stdio") {
      return res.status(403).json({
        code: "desktop_authorization_required",
        message: "Testing a stdio MCP server requires My Mate Desktop confirmation.",
      });
    }
    try {
      return res.json(publicMcpServer(await getMcpHost().connect(serverId)));
    } catch (error) {
      const current = getMcpServer(serverId);
      return res.status(current ? 400 : 404).json({
        code: current ? "mcp_connection_failed" : "not_found",
        message: error instanceof Error ? error.message : "MCP server connection failed.",
        ...(current ? { server: publicMcpServer(current) } : {}),
      });
    }
  });

  app.post("/api/registry/mcp-servers/:serverId/enable", async (req: Request, res: Response) => {
    const serverId = getSingleParam(req.params.serverId) || "";
    if (getMcpServer(serverId)?.transport === "stdio") {
      return res.status(403).json({
        code: "desktop_authorization_required",
        message: "Enabling a stdio MCP server requires My Mate Desktop confirmation.",
      });
    }
    try {
      return res.json(publicMcpServer(await getMcpHost().setEnabled(serverId, true, undefined, {
        approvePermissionScopes: req.body?.approve_permission_scopes === true,
        grantedBy: "registry.manage",
      })));
    } catch (error) {
      const current = getMcpServer(serverId);
      return res.status(current ? 400 : 404).json({
        code: current ? "mcp_enable_failed" : "not_found",
        message: error instanceof Error ? error.message : "MCP server could not be enabled.",
      });
    }
  });

  app.post("/api/registry/mcp-servers/:serverId/disable", async (req: Request, res: Response) => {
    const serverId = getSingleParam(req.params.serverId) || "";
    try {
      return res.json(publicMcpServer(await getMcpHost().setEnabled(serverId, false)));
    } catch (error) {
      const current = getMcpServer(serverId);
      return res.status(current ? 400 : 404).json({
        code: current ? "mcp_disable_failed" : "not_found",
        message: error instanceof Error ? error.message : "MCP server could not be disabled.",
      });
    }
  });

  app.get("/api/registry/provider-connections", (req: Request, res: Response) => {
    const status = getSingleParam(req.query.status as string | string[] | undefined);
    const items = listProviderConnections(status === "active" || status === "disabled" ? status : undefined)
      .map((item) => ({ ...item, ...providerConnectionStatus(item) }));
    const localCodex = status === "disabled" ? null : getDesktopAgentConnection("codex");
    const localClaude = status === "disabled" ? null : getDesktopAgentConnection("claude");
    return res.json({ items, ...(localCodex ? { desktop_local_codex: localCodex } : {}), ...(localClaude ? { desktop_local_claude: localClaude } : {}) });
  });

  app.post("/api/registry/provider-connections", (req: Request, res: Response) => {
    if (!isProviderConnectionBody(req.body)) {
      return res.status(400).json({ code: "invalid_request", message: "Provider Connection fields are invalid." });
    }
    try {
      const saved = upsertProviderConnection(req.body);
      return res.status(201).json({ ...saved, ...providerConnectionStatus(saved) });
    } catch (error) {
      return res.status(400).json({
        code: "invalid_provider_connection",
        message: error instanceof Error ? error.message : "Provider Connection upsert failed.",
      });
    }
  });

  app.get("/api/registry/provider-connections/:connectionId", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    const connection = connectionId ? getProviderConnection(connectionId) : null;
    if (!connection) return res.status(404).json({ code: "not_found", message: "Provider Connection not found." });
    return res.json({ ...connection, ...providerConnectionStatus(connection) });
  });

  app.post("/api/registry/provider-connections/:connectionId/test", async (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    if (!connectionId) return res.status(400).json({ code: "invalid_request", message: "connectionId is required." });
    const connection = getProviderConnection(connectionId);
    if (!connection) return res.status(404).json({ code: "not_found", message: "Provider Connection not found." });
    const requestedModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    if (requestedModel && !connection.models.includes(requestedModel)) {
      return res.status(400).json({
        code: "provider_model_not_declared",
        message: `Model ${requestedModel} is not declared by this Provider Connection.`,
      });
    }

    const probeModel = requestedModel || connection.default_model;
    const report = await runProviderDoctor({
      mode: "model",
      runtime: connection.agent_runtime as DoctorRuntime,
      provider_connection_id: connection.connection_id,
      model_probe: true,
      // Without an explicit model this is a Connection test. The probe still
      // uses the configured default model, but the successful assertion is
      // reusable by every declared model until a model-specific probe exists.
      model: requestedModel ? probeModel : null,
    });
    const liveProbe = report.checks.find((check) => check.id === "provider.live_probe");
    const capabilities = report.provider_capabilities || {
      generation: false,
      tool_definitions: false,
      tool_continuation: false,
    };
    // A connection can support ordinary generation and tool schemas while a
    // thinking model declines forced tool invocation. Keep it verified for
    // chat, while preserving tool_continuation=false for DAG gating.
    const basicCapable = capabilities.generation && capabilities.tool_definitions;
    const verification = {
      status: report.model_verified === true && basicCapable ? "verified" as const : "failed" as const,
      tested_at: report.generated_at,
      detail: report.model_verified === true && !capabilities.tool_continuation && basicCapable
        ? "Provider authentication, model access, and tool definitions were verified; this model did not provide tool-result continuation. Ordinary chat is available, but workflows requiring forced tool execution are unsupported."
        : liveProbe?.detail || liveProbe?.summary || "Provider test did not return a diagnostic detail.",
      duration_ms: liveProbe?.duration_ms || 0,
      model: requestedModel ? probeModel : null,
      capabilities,
      timings: report.provider_probe_timings || {
        model_catalog_ms: null,
        tool_call_ms: null,
        tool_continuation_ms: null,
      },
    };
    const updated = recordProviderConnectionVerification(connection.connection_id, verification);
    return res.json({
      connection: { ...updated, ...providerConnectionStatus(updated) },
      verification,
      report,
    });
  });

  app.post("/api/registry/provider-connections/:connectionId/disable", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    if (!connectionId) return res.status(400).json({ code: "invalid_request", message: "connectionId is required." });
    try {
      const disabled = disableProviderConnection(connectionId);
      return res.json({ ...disabled, ...providerConnectionStatus(disabled) });
    } catch (error) {
      if (error instanceof Error && error.message === "PROVIDER_CONNECTION_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Provider Connection not found." });
      }
      return res.status(400).json({ code: "invalid_provider_connection", message: String(error) });
    }
  });

  app.post("/api/registry/provider-connections/:connectionId/enable", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    if (!connectionId) return res.status(400).json({ code: "invalid_request", message: "connectionId is required." });
    try {
      const enabled = enableProviderConnection(connectionId);
      return res.json({ ...enabled, ...providerConnectionStatus(enabled) });
    } catch (error) {
      if (error instanceof Error && error.message === "PROVIDER_CONNECTION_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Provider Connection not found." });
      }
      return res.status(400).json({ code: "invalid_provider_connection", message: String(error) });
    }
  });

  app.get("/api/registry/provider-connections/:connectionId/references", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    if (!connectionId) return res.status(400).json({ code: "invalid_request", message: "connectionId is required." });
    try {
      return res.json(inspectProviderConnectionReferences(connectionId));
    } catch (error) {
      if (error instanceof ProviderConnectionLifecycleError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, report: error.report });
      }
      return res.status(400).json({ code: "provider_connection_reference_scan_failed", message: String(error) });
    }
  });

  app.post("/api/registry/provider-connections/:connectionId/migrate", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    const targetConnectionId = typeof req.body?.target_connection_id === "string" ? req.body.target_connection_id.trim() : "";
    const targetModel = typeof req.body?.target_model === "string" ? req.body.target_model.trim() : null;
    if (!connectionId || !targetConnectionId) {
      return res.status(400).json({ code: "invalid_request", message: "connectionId and target_connection_id are required." });
    }
    try {
      return res.json(migrateProviderConnectionReferences({
        sourceConnectionId: connectionId,
        targetConnectionId,
        targetModel,
        actorId: requestActor(req),
      }));
    } catch (error) {
      if (error instanceof ProviderConnectionLifecycleError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, report: error.report });
      }
      return res.status(400).json({ code: "provider_connection_migration_failed", message: String(error) });
    }
  });

  app.delete("/api/registry/provider-connections/:connectionId", (req: Request, res: Response) => {
    const connectionId = getSingleParam(req.params.connectionId);
    if (!connectionId) return res.status(400).json({ code: "invalid_request", message: "connectionId is required." });
    try {
      return res.json(deleteProviderConnection(connectionId));
    } catch (error) {
      if (error instanceof ProviderConnectionLifecycleError) {
        return res.status(error.statusCode).json({ code: error.code, message: error.message, report: error.report });
      }
      return res.status(400).json({ code: "provider_connection_delete_failed", message: String(error) });
    }
  });

}
