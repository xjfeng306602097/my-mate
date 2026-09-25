import type { Express, Request, Response } from "express";
import { capabilityGrantSubject, getCapabilityRegistry } from "../capability-registry.js";
import { grantCapabilityScopes, listCapabilityGrants, revokeCapabilityGrant } from "../capability-grant-store.js";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? [...new Set(value.map((item) => item.trim()).filter(Boolean))].sort()
    : null;
}

export function registerCapabilityGrantRoutes(app: Express, getSingleParam: (value: unknown) => string | null): void {
  app.get("/api/registry/capability-grants", (_req: Request, res: Response) => {
    return res.json({ items: listCapabilityGrants(getActiveWorkspaceId() || "default") });
  });
  app.post("/api/registry/capability-grants", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const capabilityId = typeof req.body?.capability_id === "string" ? req.body.capability_id.trim() : "";
    const scopes = strings(req.body?.scopes);
    const descriptor = capabilityId ? getCapabilityRegistry().getCapability(capabilityId) : null;
    const subject = descriptor ? capabilityGrantSubject(descriptor, workspaceId) : null;
    if (!descriptor || descriptor.metadata.workspace_id && descriptor.metadata.workspace_id !== workspaceId || !subject || !scopes || scopes.some((scope) => !descriptor.permission_scopes.includes(scope))) {
      return res.status(400).json({ code: "invalid_capability_grant", message: "Capability, current digest, and declared permission scopes are required." });
    }
    const context = getRequestAuthContext();
    return res.status(201).json({ item: grantCapabilityScopes(subject, scopes, context?.principal.principal_id || "registry.manage") });
  });
  app.post("/api/registry/capability-grants/:grantId/revoke", (req: Request, res: Response) => {
    const grant = revokeCapabilityGrant(getActiveWorkspaceId() || "default", getSingleParam(req.params.grantId) || "");
    return grant ? res.json({ item: grant }) : res.status(404).json({ code: "not_found", message: "Capability grant not found." });
  });
}
