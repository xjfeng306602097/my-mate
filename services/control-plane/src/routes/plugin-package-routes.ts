import type { Express, Request, Response } from "express";
import type { CapabilityPluginHost } from "../plugin-host.js";
import { disableCapabilityPluginBeforeInstall } from "../plugin-host.js";
import { activePluginPackageDigest, installPluginPackage, listPluginPackageVersions, rollbackPluginPackage } from "../plugin-package-store.js";
import { getRequestAuthContext } from "../request-security.js";

export function pluginPackageOperations(host: Pick<CapabilityPluginHost, "discover" | "listPlugins" | "setEnabled">) {
  const beforeActivate = (pluginId: string) => {
    const existing = host.listPlugins().find((plugin) => plugin.plugin_id === pluginId);
    if (existing && existing.source !== "data") throw new Error("Installation cannot replace bundled or custom-directory plugins.");
    const restore = disableCapabilityPluginBeforeInstall(pluginId);
    try { if (existing) host.setEnabled(pluginId, false); } catch (error) { restore(); throw error; }
    return () => { restore(); host.discover(); };
  };
  return {
    install(input: Omit<Parameters<typeof installPluginPackage>[0], "beforeActivate">) {
      const item = installPluginPackage({ ...input, beforeActivate });
      host.discover();
      return { item, enabled: false };
    },
    rollback(input: Omit<Parameters<typeof rollbackPluginPackage>[0], "beforeActivate">) {
      const item = rollbackPluginPackage({ ...input, beforeActivate });
      host.discover();
      return { item, enabled: false };
    },
  };
}

export function registerPluginPackageRoutes(app: Express, host: Pick<CapabilityPluginHost, "discover" | "listPlugins" | "setEnabled">): void {
  const packages = pluginPackageOperations(host);
  const fail = (res: Response, error: unknown) => {
    const message = error instanceof Error ? error.message : "Plugin package operation failed.";
    return res.status(message.includes("reload its current digest") ? 409 : 400).json({ code: "plugin_package_operation_failed", message });
  };
  app.post("/api/registry/plugins/install", (req: Request, res: Response) => {
    if (typeof req.body?.source_path !== "string" || !req.body.source_path.trim()) return res.status(400).json({ code: "source_path_required" });
    try {
      return res.status(201).json(packages.install({
        sourcePath: req.body.source_path,
        installedBy: getRequestAuthContext()?.principal.principal_id || "registry.manage",
        expectedCurrentDigest: typeof req.body.expected_current_digest === "string" ? req.body.expected_current_digest : null,
      }));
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
      return res.json(packages.rollback({
        pluginId: String(req.params.pluginId || ""),
        digest: typeof req.body?.digest === "string" ? req.body.digest : "",
        expectedCurrentDigest: req.body?.expected_current_digest === null ? null : String(req.body?.expected_current_digest || ""),
      }));
    } catch (error) { return fail(res, error); }
  });
}
