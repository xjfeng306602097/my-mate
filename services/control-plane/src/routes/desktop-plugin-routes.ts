import type { Express, Request, Response } from "express";
import { capabilityGrantSubject, getCapabilityRegistry } from "../capability-registry.js";
import { grantCapabilityScopes } from "../capability-grant-store.js";
import { getCapabilityPluginHost } from "../plugin-host.js";
import { activePluginPackageDigest, listPluginPackageVersions } from "../plugin-package-store.js";
import { isPlainObject } from "../utils.js";
import { pluginPackageOperations } from "./plugin-package-routes.js";

export function registerDesktopPluginRoutes(app: Express, dependencies: { isDesktopAuthorized(req: Request): boolean }): void {
  app.post("/api/internal/desktop/plugins", (req: Request, res: Response) => {
    if (!dependencies.isDesktopAuthorized(req)) return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    const input = isPlainObject(req.body) ? req.body : {};
    const host = getCapabilityPluginHost();
    host.ensureDiscovered();
    const operations = pluginPackageOperations(host);
    try {
      if (input.action === "list") {
        return res.json({ items: host.listPlugins().map(({ root_path, manifest_path, ...plugin }) => {
          if (plugin.source !== "data") return plugin;
          try {
            return { ...plugin, current_digest: activePluginPackageDigest(plugin.plugin_id), versions: listPluginPackageVersions(plugin.plugin_id) };
          } catch {
            return { ...plugin, status: "error", error: "The active plugin package or its history could not be read." };
          }
        }) });
      }
      const id = typeof input.plugin_id === "string" ? input.plugin_id : "";
      const expected = typeof input.expected_current_digest === "string" ? input.expected_current_digest : null;
      if (input.action === "install" && typeof input.source_path === "string" && input.source_path.trim()) {
        return res.status(201).json(operations.install({
          sourcePath: input.source_path, installedBy: "desktop.plugins", expectedCurrentDigest: expected,
          expectedPluginId: id || undefined,
        }));
      }
      const plugin = host.listPlugins().find(item => item.plugin_id === id);
      if (!plugin) return res.status(404).json({ code: "plugin_not_found", message: "Plugin not found." });
      if (input.action === "disable") {
        host.setEnabled(id, false);
        return res.json({ ok: true });
      }
      if (input.action === "rollback" && plugin.source === "data" && typeof input.digest === "string") {
        return res.json(operations.rollback({ pluginId: id, digest: input.digest, expectedCurrentDigest: expected }));
      }
      if (input.action === "enable" && plugin.source !== "custom") {
        if (plugin.source === "data" && (!expected || expected !== activePluginPackageDigest(id))) {
          return res.status(409).json({ code: "plugin_package_changed", message: "Refresh and review the current plugin package before enabling it." });
        }
        if (typeof input.workspace_id !== "string" || !input.workspace_id.trim() || input.workspace_id.length > 160) {
          return res.status(400).json({ code: "invalid_request", message: "An active workspace is required." });
        }
        const workspaceId = input.workspace_id;
        const enabled = host.setEnabled(id, true);
        if (enabled.status !== "ready") {
          return res.status(400).json({ code: "plugin_enable_failed", message: enabled.error || "The plugin could not start." });
        }
        for (const capability of enabled.capabilities) {
          const descriptor = getCapabilityRegistry().getCapability(capability.id);
          const subject = descriptor && capabilityGrantSubject(descriptor, workspaceId);
          if (descriptor && subject) grantCapabilityScopes(subject, descriptor.permission_scopes, "desktop.plugins");
        }
        return res.json({ ok: true });
      }
      return res.status(400).json({ code: "invalid_request", message: "Unsupported Desktop plugin operation." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Desktop plugin operation failed.";
      return res.status(message.includes("reload its current digest") ? 409 : 400).json({ code: "plugin_package_operation_failed", message });
    }
  });
}
