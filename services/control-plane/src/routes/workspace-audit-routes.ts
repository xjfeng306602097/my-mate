import { getRequestAuthContext } from "../request-security.js";
import { listAuditEvents, verifyWorkspaceAuditChain } from "../audit-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { skillObservability } from "../skill-platform-store.js";
import { getSkillHost } from "../skill-host.js";
import { reconcileMembership, listWorkspaceRecords, getWorkspace, ensureWorkspace, upsertWorkspaceMember, listWorkspaceMembers, getWorkspaceMember } from "../workspace-store.js";
import type { WorkspaceRole } from "@my-mate/shared-types/identity";
import type { Express, Request, Response } from "express";

export interface WorkspaceAuditRoutesDependencies {

}

export function registerWorkspaceAuditRoutes(app: Express, dependencies: WorkspaceAuditRoutesDependencies): void {
  const {

  } = dependencies;

  app.get("/api/skill-host/observability", (_req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json(skillObservability(workspaceId, getSkillHost().listPackages(workspaceId)));
  });

  app.get("/api/workspaces", (_req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const ids = context?.memberships.flatMap((membership) => {
      const current = reconcileMembership(membership, context.principal);
      return current.status === "active" ? [membership.workspace_id] : [];
    }) || [];
    return res.json({ items: listWorkspaceRecords(ids) });
  });

  app.post("/api/workspaces", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = typeof req.body?.workspace_id === "string" ? req.body.workspace_id.trim() : "";
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!context || !workspaceId || !name) {
      return res.status(400).json({
        code: "invalid_request",
        message: "workspace_id and name are required.",
      });
    }
    if (getWorkspace(workspaceId)) {
      return res.status(409).json({ code: "workspace_exists", message: "Workspace already exists." });
    }
    const workspace = ensureWorkspace({
      workspaceId,
      name,
      createdBy: context.principal.principal_id,
    });
    const membership = upsertWorkspaceMember({
      workspaceId: workspace.workspace_id,
      principal: context.principal,
      role: "owner",
    });
    return res.status(201).json({ workspace, membership });
  });

  app.get("/api/workspaces/:workspaceId/members", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = getSingleParam(req.params.workspaceId);
    if (!workspaceId || context?.selected_workspace.workspace_id !== workspaceId) {
      return res.status(404).json({ code: "not_found", message: "Workspace not found." });
    }
    return res.json({ items: listWorkspaceMembers(workspaceId) });
  });

  app.put("/api/workspaces/:workspaceId/members/:principalId", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = getSingleParam(req.params.workspaceId);
    const principalId = getSingleParam(req.params.principalId);
    const role = req.body?.role as WorkspaceRole | undefined;
    const status = req.body?.status as "active" | "revoked" | undefined;
    if (
      !context ||
      !workspaceId ||
      context.selected_workspace.workspace_id !== workspaceId ||
      !principalId ||
      !["owner", "admin", "operator", "viewer"].includes(role || "") ||
      !["active", "revoked"].includes(status || "active")
    ) {
      return res.status(400).json({ code: "invalid_request", message: "A valid principal, role, and status are required." });
    }
    const currentMember = getWorkspaceMember(workspaceId, principalId);
    const activeOwners = listWorkspaceMembers(workspaceId).filter(
      (member) => member.status === "active" && member.role === "owner",
    );
    if (
      currentMember?.role === "owner" &&
      currentMember.status === "active" &&
      (role !== "owner" || status === "revoked") &&
      activeOwners.length <= 1
    ) {
      return res.status(409).json({
        code: "last_workspace_owner",
        message: "The last active workspace owner cannot be demoted or revoked.",
      });
    }
    const member = upsertWorkspaceMember({
      workspaceId,
      principal: {
        principal_id: principalId,
        display_name:
          typeof req.body?.display_name === "string" && req.body.display_name.trim()
            ? req.body.display_name.trim()
            : principalId,
        principal_type: ["user", "service", "development"].includes(req.body?.principal_type)
          ? req.body.principal_type
          : "user",
      },
      role: role!,
      status: status || "active",
    });
    return res.json(member);
  });

  app.get("/api/audit-events", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    if (!context) return res.status(401).json({ code: "unauthorized", message: "Identity context is missing." });
    const limit = Number(getSingleParam(req.query.limit) || 100);
    const outcome = getSingleParam(req.query.outcome) as "allowed" | "denied" | "error" | undefined;
    if (!Number.isFinite(limit) || limit < 1 || limit > 500 || (outcome && !["allowed", "denied", "error"].includes(outcome))) {
      return res.status(400).json({ code: "invalid_request", message: "limit must be 1-500 and outcome must be allowed, denied, or error." });
    }
    const items = listAuditEvents({
      workspaceId: context.selected_workspace.workspace_id,
      principalId: getSingleParam(req.query.principal_id) || undefined,
      action: getSingleParam(req.query.action) || undefined,
      resourceType: getSingleParam(req.query.resource_type) || undefined,
      outcome,
      since: getSingleParam(req.query.since) || undefined,
      limit,
    });
    return res.json({
      items,
      chain_verified: verifyWorkspaceAuditChain(context.selected_workspace.workspace_id),
      filters: { limit, outcome: outcome || null },
    });
  });
}
