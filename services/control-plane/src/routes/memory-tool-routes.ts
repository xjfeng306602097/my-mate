import type { Express, RequestHandler } from "express";
import { getCapabilityRegistry } from "../capability-registry.js";
import { executeMemoryConsolidation } from "../memory-consolidation.js";
import { executeMemoryManagement } from "../memory-management.js";
import { memoryMcpConnection } from "../memory-mcp-config.js";
import { MEMORY_MANAGEMENT_TOOL_NAMES } from "../memory-tool-names.js";
import { MemoryStoreError } from "../memory-store.js";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";
import { isPlainObject } from "../utils.js";

export function registerMemoryToolRoutes(app: Express): void {
  app.get("/api/memory-tools", (_req, res) => {
    const identity = getRequestAuthContext();
    if (!identity) return res.status(401).json({ code: "trusted_identity_required", message: "A trusted Gateway identity is required." });
    const registry = getCapabilityRegistry(), workspace = getActiveWorkspaceId() || "default";
    const items = registry.listToolDefinitions(workspace).filter(tool => (MEMORY_MANAGEMENT_TOOL_NAMES as readonly string[]).includes(tool.name))
      .filter(tool => registry.getCapability(tool.name)?.permission_scopes.every(permission => (identity.permissions as readonly string[]).includes(permission)));
    return res.json({ items, connection: memoryMcpConnection(workspace, identity.auth_method === "development") });
  });
  // Model-assisted consolidation. Preview needs memory.read (path prefix); apply is re-checked for memory.write in the executor.
  const consolidation = (mode: "preview" | "apply"): RequestHandler =>
    async (req, res) => {
      if (!getRequestAuthContext()) return res.status(401).json({ code: "trusted_identity_required", message: "A trusted Gateway identity is required." });
      if (!isPlainObject(req.body)) return res.status(400).json({ code: "invalid_request", message: "Arguments must be an object." });
      try { return res.json(await executeMemoryConsolidation({ ...req.body, apply: mode === "apply" })); }
      catch (error) {
        if (error instanceof MemoryStoreError) return res.status(error.statusCode).json({ code: error.code, message: error.message });
        return res.status(500).json({ code: "memory_consolidation_failed", message: "Memory consolidation failed." });
      }
    };
  app.post("/api/memory-tools/memory_consolidate/preview", consolidation("preview"));
  app.post("/api/memory-tools/memory_consolidate/apply", consolidation("apply"));
  app.post("/api/memory-tools/:toolName", (req, res) => {
    if (!getRequestAuthContext()) return res.status(401).json({ code: "trusted_identity_required", message: "A trusted Gateway identity is required." });
    const toolName = String(req.params.toolName);
    if (!(MEMORY_MANAGEMENT_TOOL_NAMES as readonly string[]).includes(toolName)) return res.status(404).json({ code: "memory_tool_unknown", message: "Unknown Memory management tool." });
    if (!isPlainObject(req.body)) return res.status(400).json({ code: "invalid_request", message: "Tool arguments must be an object." });
    const registry = getCapabilityRegistry(), workspace = getActiveWorkspaceId() || "default";
    if (!registry.hasTool(toolName, workspace)) return res.status(404).json({ code: "memory_tool_unavailable", message: "Memory capability is unavailable." });
    try { registry.validateToolArguments(toolName, req.body, workspace); }
    catch { return res.status(400).json({ code: "invalid_request", message: "Arguments do not match the Memory tool schema." }); }
    try { return res.json(executeMemoryManagement(toolName, req.body)); }
    catch (error) {
      if (error instanceof MemoryStoreError) return res.status(error.statusCode).json({ code: error.code, message: error.message });
      return res.status(500).json({ code: "memory_management_failed", message: "Memory management failed." });
    }
  });
}
