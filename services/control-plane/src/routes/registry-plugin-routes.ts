import type { Express, Request, Response } from "express";
import type { CapabilityPluginHost } from "../plugin-host.js";
import { capabilityGrantSubject, getCapabilityRegistry } from "../capability-registry.js";
import { grantCapabilityScopes } from "../capability-grant-store.js";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";
import { registerCapabilityGrantRoutes } from "./capability-grant-routes.js";
import { registerHooksRoutes } from "./hooks-routes.js";
import { registerPluginPackageRoutes } from "./plugin-package-routes.js";

export interface RegistryPluginRouteDependencies {
  pluginHost: Pick<CapabilityPluginHost, "discover" | "listPlugins" | "setEnabled">;
  getSingleParam(value: unknown): string | null;
}

export function registerRegistryPluginRoutes(app: Express, dependencies: RegistryPluginRouteDependencies): void {
  registerCapabilityGrantRoutes(app, dependencies.getSingleParam);
  registerHooksRoutes(app);
  registerPluginPackageRoutes(app, dependencies.pluginHost);
  app.get("/api/registry/plugins", (_req: Request, res: Response) => {
    return res.json({ items: dependencies.pluginHost.listPlugins() });
  });

  app.post("/api/registry/plugins/reload", (_req: Request, res: Response) => {
    try {
      return res.json({ items: dependencies.pluginHost.discover() });
    } catch (error) {
      return res.status(400).json({
        code: "capability_plugin_reload_failed",
        message: error instanceof Error ? error.message : "Capability plugins could not be reloaded.",
      });
    }
  });

  app.post("/api/registry/plugins/:pluginId/enable", (req: Request, res: Response) => {
    const pluginId = dependencies.getSingleParam(req.params.pluginId);
    if (!pluginId) return res.status(400).json({ code: "invalid_request", message: "pluginId is required." });
    try {
      const plugin = dependencies.pluginHost.setEnabled(pluginId, true);
      if (req.body?.approve_permission_scopes === true) {
        const workspaceId = getActiveWorkspaceId() || "default";
        const principal = getRequestAuthContext()?.principal.principal_id || "registry.manage";
        for (const capability of plugin.capabilities) {
          const descriptor = getCapabilityRegistry().getCapability(capability.id);
          const subject = descriptor && capabilityGrantSubject(descriptor, workspaceId);
          if (subject) grantCapabilityScopes(subject, descriptor!.permission_scopes, principal);
        }
      }
      return plugin.status === "error" ? res.status(400).json(plugin) : res.json(plugin);
    } catch (error) {
      return res.status(400).json({
        code: "capability_plugin_enable_failed",
        message: error instanceof Error ? error.message : "Capability plugin could not be enabled.",
      });
    }
  });

  app.post("/api/registry/plugins/:pluginId/disable", (req: Request, res: Response) => {
    const pluginId = dependencies.getSingleParam(req.params.pluginId);
    if (!pluginId) return res.status(400).json({ code: "invalid_request", message: "pluginId is required." });
    try {
      return res.json(dependencies.pluginHost.setEnabled(pluginId, false));
    } catch (error) {
      return res.status(400).json({
        code: "capability_plugin_disable_failed",
        message: error instanceof Error ? error.message : "Capability plugin could not be disabled.",
      });
    }
  });
}
