import type { Express, Request, Response } from "express";
import type { CapabilityPluginHost } from "../plugin-host.js";
import { disableCapabilityPluginBeforeInstall } from "../plugin-host.js";
import { activePluginPackageDigest, installPluginPackage, listPluginPackageVersions, rollbackPluginPackage } from "../plugin-package-store.js";
import { getRequestAuthContext } from "../request-security.js";

export function registerPluginPackageRoutes(app: Express, host: Pick<CapabilityPluginHost, "discover" | "listPlugins" | "setEnabled">): void {
  const beforeActivate = (pluginId: string) => {
    const existing = host.listPlugins().find((plugin) => plugin.plugin_id === pluginId);
    if (existing && existing.source !== "data") throw new Error("Installation cannot replace bundled or custom-directory plugins.");
    const restore = disableCapabilityPluginBeforeInstall(pluginId);
    try { if (existing) host.setEnabled(pluginId, false); } catch (error) { restore(); throw error; }
    return () => { restore(); host.discover(); };
  };
  const fail = (res: Response, error: unknown) => {
    const message = error instanceof Error ? error.message : "Plugin package operation failed.";
    return res.status(message.includes("reload its current digest") ? 409 : 400).json({ code: "plugin_package_operation_failed", message });
  };
  app.post("/api/registry/plugins/install", (req: Request, res: Response) => {
    if (typeof req.body?.source_path !== "string" || !req.body.source_path.trim()) return res.status(400).json({ code: "source_path_required" });
    try {
      const item = installPluginPackage({
        sourcePath: req.body.source_path,
        installedBy: getRequestAuthContext()?.principal.principal_id || "registry.manage",
        expectedCurrentDigest: typeof req.body.expected_current_digest === "string" ? req.body.expected_current_digest : null,
        beforeActivate,
      });
      host.discover();
      return res.status(201).json({ item, enabled: false });
    } catch (error) { return fail(res, error); }
  });
  app.get("/api/registry/plugins/:pluginId/versions", (req: Request, res: Response) => {
    try {
      const pluginId = String(req.params.pluginId || "");
      return res.json({ items: listPluginPackageVersions(pluginId), current_digest: activePluginPackageDigest(pluginId) });
    } catch (error) { return fail(res, error); }
  });
  app.post("/api/registry/plugins/:pluginId/rollback", (req: Request, res: Response) => {
    try {
      const item = rollbackPluginPackage({
        pluginId: String(req.params.pluginId || ""),
        digest: typeof req.body?.digest === "string" ? req.body.digest : "",
        expectedCurrentDigest: req.body?.expected_current_digest === null ? null : String(req.body?.expected_current_digest || ""),
        beforeActivate,
      });
      host.discover();
      return res.json({ item, enabled: false });
    } catch (error) { return fail(res, error); }
  });
}
