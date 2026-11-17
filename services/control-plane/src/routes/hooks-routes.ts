import type { Express, Request, Response } from "express";
import { listCapabilityGrants, revokeCapabilityGrant } from "../capability-grant-store.js";
import { conversationWorkspaceSessionId } from "../conversation-coding-workspace.js";
import { approveWorkspaceHooks, inspectWorkspaceHooks } from "../hooks/config.js";
import { getActiveWorkspaceId, getRequestAuthContext } from "../request-security.js";
import { getSession } from "../session-store.js";
import { getActiveSessionWorkspaceBinding } from "../workspace-binding-store.js";

function resolve(sessionId: unknown): { workspaceId: string; root: string } | null {
  const session = typeof sessionId === "string" ? getSession(sessionId) : null;
  const workspaceId = getActiveWorkspaceId() || "default";
  if (!session || (session.workspace_id || "default") !== workspaceId) return null;
  const binding = getActiveSessionWorkspaceBinding(conversationWorkspaceSessionId(session));
  return binding && binding.status === "active" ? { workspaceId, root: binding.root_path } : null;
}

const notBound = (res: Response) => res.status(404).json({ code: "workspace_not_bound", message: "Session has no active bound workspace." });

export function registerHooksRoutes(app: Express): void {
  app.get("/api/registry/workspace-hooks", (req: Request, res: Response) => {
    const target = resolve(req.query.session_id);
    if (!target) return notBound(res);
    const status = inspectWorkspaceHooks(target.workspaceId, target.root);
    return res.json({ present: status.present, approved: status.approved, digest: status.digest,
      hooks: status.hooks.map((h) => ({ id: h.id, event: h.event, matcher: h.matcher, type: h.type, command: h.command, url: h.url, required: h.required })) });
  });
  app.post("/api/registry/workspace-hooks/approve", (req: Request, res: Response) => {
    const target = resolve(req.body?.session_id);
    if (!target) return notBound(res);
    const status = inspectWorkspaceHooks(target.workspaceId, target.root);
    if (!status.present || !status.digest || status.digest !== req.body?.digest) {
      return res.status(409).json({ code: "hooks_digest_mismatch", message: "The hooks file changed or is missing; inspect it again before approving." });
    }
    const by = getRequestAuthContext()?.principal.principal_id || "registry.manage";
    return res.status(201).json({ item: approveWorkspaceHooks(target.workspaceId, status.digest, by) });
  });
  app.post("/api/registry/workspace-hooks/revoke", (req: Request, res: Response) => {
    const workspaceId = getActiveWorkspaceId() || "default";
    const digest = typeof req.body?.digest === "string" ? req.body.digest : "";
    const grant = listCapabilityGrants(workspaceId).find((g) =>
      g.status === "active" && g.subject_id === "workspace-hooks" && g.digest === digest);
    const revoked = grant ? revokeCapabilityGrant(workspaceId, grant.grant_id) : null;
    return revoked ? res.json({ item: revoked }) : res.status(404).json({ code: "not_found", message: "No active approval for this digest." });
  });
}
