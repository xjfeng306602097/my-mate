import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ROLE_PERMISSIONS,
  WORKSPACE_ROLES,
  type RequestAuthContext,
  type WorkspacePermission,
  type WorkspaceRole,
} from "@my-mate/shared-types/identity";
import type { Request } from "express";
import { reconcileMembership } from "./workspace-store.js";

const requestContext = new AsyncLocalStorage<RequestAuthContext>();

export interface SecurityOptions {
  internalAuthSecret?: string;
  allowDevelopmentIdentity?: boolean;
}

export interface HeaderRequest {
  header(name: string): string | undefined;
}

export type AuthResolution =
  | { ok: true; context: RequestAuthContext }
  | { ok: false; status: 401 | 403; code: string; message: string };

function developmentContext(workspaceId: string): RequestAuthContext {
  const workspace = {
    workspace_id: workspaceId || "default",
    workspace_name: workspaceId === "default" ? "Default" : workspaceId,
    role: "owner" as const,
  };
  return {
    schema_version: 1,
    principal: {
      principal_id: "dev-user",
      display_name: "Development User",
      principal_type: "development",
    },
    memberships: [workspace],
    selected_workspace: workspace,
    permissions: ROLE_PERMISSIONS.owner,
    auth_method: "development",
    issued_at: new Date().toISOString(),
    request_id: "direct-development-request",
  };
}

function validRole(value: unknown): value is WorkspaceRole {
  return typeof value === "string" && WORKSPACE_ROLES.includes(value as WorkspaceRole);
}

function parseContext(payload: string): RequestAuthContext | null {
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as RequestAuthContext;
    if (
      parsed?.schema_version !== 1 ||
      typeof parsed.principal?.principal_id !== "string" ||
      typeof parsed.selected_workspace?.workspace_id !== "string" ||
      !validRole(parsed.selected_workspace.role) ||
      !Array.isArray(parsed.memberships)
    ) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function resolveTrustedRequestContext(
  req: HeaderRequest,
  options: SecurityOptions,
): AuthResolution {
  const payload = req.header("x-my-mate-auth-context");
  const signature = req.header("x-my-mate-auth-signature");
  const secret = options.internalAuthSecret || "";
  if (!payload || !signature) {
    // Development identity is an explicit local-only opt-in. Omitting the
    // option must never turn an unauthenticated request into an owner context.
    if (options.allowDevelopmentIdentity === true && !secret) {
      const context = developmentContext(req.header("x-my-mate-workspace-id") || "default");
      reconcileMembership(context.selected_workspace, context.principal);
      return { ok: true, context };
    }
    return { ok: false, status: 401, code: "trusted_identity_required", message: "A trusted Gateway identity is required." };
  }
  // A signed identity is a trust boundary. An empty secret must never become
  // an implicit shared key (HMAC permits signing with the empty string).
  if (!secret) {
    return { ok: false, status: 401, code: "trusted_identity_secret_missing", message: "Trusted identity verification is not configured." };
  }
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    return { ok: false, status: 401, code: "invalid_identity_signature", message: "The Gateway identity signature is invalid." };
  }
  const parsed = parseContext(payload);
  if (!parsed) {
    return { ok: false, status: 401, code: "invalid_identity_context", message: "The Gateway identity context is invalid." };
  }
  const issuedAt = Date.parse(parsed.issued_at);
  if (!Number.isFinite(issuedAt) || Math.abs(Date.now() - issuedAt) > 5 * 60 * 1000) {
    return { ok: false, status: 401, code: "identity_context_expired", message: "The Gateway identity context has expired." };
  }
  if (!parsed.memberships.some((membership) =>
    membership.workspace_id === parsed.selected_workspace.workspace_id && validRole(membership.role))) {
    return { ok: false, status: 403, code: "workspace_forbidden", message: "Selected workspace membership is missing." };
  }
  const membership = reconcileMembership(parsed.selected_workspace, parsed.principal);
  if (membership.status !== "active") {
    return { ok: false, status: 403, code: "workspace_membership_revoked", message: "Workspace membership has been revoked." };
  }
  const selectedWorkspace = {
    workspace_id: membership.workspace_id,
    workspace_name: parsed.selected_workspace.workspace_name,
    role: membership.role,
  };
  return {
    ok: true,
    context: {
      ...parsed,
      selected_workspace: selectedWorkspace,
      permissions: ROLE_PERMISSIONS[membership.role],
    },
  };
}

export function runWithRequestContext<T>(context: RequestAuthContext, callback: () => T): T {
  return requestContext.run(context, callback);
}

/** Background dispatch establishes its own identity instead of inheriting a request. */
export function runWithoutRequestContext<T>(callback: () => T): T {
  return requestContext.exit(callback);
}

export function runWithSystemWorkspaceContext<T>(workspaceId: string, callback: () => T): T {
  return runWithRequestContext(developmentContext(workspaceId), callback);
}

export function getRequestAuthContext(): RequestAuthContext | null {
  return requestContext.getStore() || null;
}

export function getActiveWorkspaceId(): string | null {
  return getRequestAuthContext()?.selected_workspace.workspace_id || null;
}

export function getActivePrincipalId(): string | null {
  const principal = getRequestAuthContext()?.principal;
  return principal && principal.principal_type !== "development" ? principal.principal_id : null;
}

export function hasPermission(permission: WorkspacePermission): boolean {
  return getRequestAuthContext()?.permissions.includes(permission) === true;
}

export function requiredPermission(req: Request): WorkspacePermission {
  const method = req.method.toUpperCase();
  const path = req.path;
  if (/^\/memories\/[^/]+\/purge$/u.test(path)) return "memory.manage";
  if (path.startsWith("/memory-keys") || path.startsWith("/memory-integrity") || path.startsWith("/memory-retention")) {
    return "memory.manage";
  }
  if (path.startsWith("/memory-backups")) return method === "GET" ? "memory.read" : "memory.manage";
  if (path === "/memory-tools" || path.startsWith("/memory-tools/")) return "memory.read";
  if (path === "/memory-operations") return "memory.read";
  if (path.startsWith("/memory-collections") || path.startsWith("/memory-conflicts") || path.startsWith("/memory-external-sources")) {
    return method === "GET" ? "memory.read" : "memory.manage";
  }
  if (path.startsWith("/memory-shares")) {
    return method === "GET" || path.endsWith("/suggest") ? (method === "GET" ? "memory.read" : "memory.write") : "memory.manage";
  }
  if (path.startsWith("/memory-candidates")) {
    if (method === "GET" || /\/(approve|reject)$/.test(path)) return "memory.review";
    return "memory.propose";
  }
  if (path.startsWith("/memories")) {
    return method === "GET" ? "memory.read" : "memory.write";
  }
  if (path === "/memory-settings" || path.startsWith("/memory-maintenance")) {
    return method === "GET" ? "memory.read" : "memory.write";
  }
  if (path === "/memory-observability") return "memory.read";
  if (path === "/memory-effectiveness" || path.startsWith("/memory-onboarding")) {
    return method === "GET" ? "memory.read" : "memory.write";
  }
  if (/^\/sessions\/[^/]+\/memory-(?:recommendations|overlay|contexts|reviews)/u.test(path)) {
    return method === "GET" ? "memory.read" : "memory.write";
  }
  if (/^\/sessions\/[^/]+\/memory-review$/u.test(path)) return "memory.review";
  if (path.startsWith("/memory-retrieval") || path.startsWith("/memory-knowledge")) {
    return path.endsWith("/rebuild") ? "memory.write" : "memory.read";
  }
  if (path.startsWith("/session-recall")) return "memory.read";
  if (path.startsWith("/skill-host")) return method === "GET" ? "workspace.read" : "registry.manage";
  if (path.startsWith("/im/channels")) return method === "GET" ? "workspace.read" : "registry.manage";
  if (path.startsWith("/computer-use")) return method === "GET" ? "workspace.read" : "registry.manage";
  if (path.startsWith("/notifications")) return "workspace.read";
  if (path.startsWith("/schedules")) return method === "GET" ? "workspace.read" : "mission.edit";
  if (method === "GET") return path === "/audit-events" ? "audit.read" : "workspace.read";
  if (path === "/diagnostics/doctor") return "workspace.read";
  if (path.startsWith("/workspaces")) return "workspace.manage_members";
  if (method === "POST" && path === "/governance/changes") return "registry.manage";
  if (path.startsWith("/governance")) return "governance.review";
  if (
    path.startsWith("/templates") ||
    path.startsWith("/registry") ||
    path.startsWith("/orchestrator-profiles") ||
    path.startsWith("/agents")
  ) return "registry.manage";
  if (path.startsWith("/approvals") || path.startsWith("/human-inputs")) {
    return "gate.resolve";
  }
  if (/^\/sessions\/[^/]+\/human-interactions\/[^/]+\/respond$/u.test(path)) return "gate.resolve";
  if (/^\/sessions\/[^/]+\/pending-approvals\/[^/]+\/(?:approve|reject)$/u.test(path)) return "gate.resolve";
  if (/^\/runs\/[^/]+\/(scorecards|evaluations|replays|replay-plans)/.test(path)) {
    return "run.evaluate";
  }
  if (/^\/runs\/[^/]+\/(actions|nodes\/[^/]+\/(?:actions|recovery-replays)|reruns|recovery)/.test(path)) {
    return "run.control";
  }
  if (method === "POST" && path === "/runs") return "run.create";
  if (method === "POST" && path === "/sessions") return "mission.create";
  if (/^\/sessions\/[^/]+\/dag-proposals\/[^/]+\/(?:confirm|reject)$/u.test(path)) {
    return "proposal.approve";
  }
  if (path.startsWith("/sessions") || path.startsWith("/missions") || path.startsWith("/planner")) {
    return "mission.edit";
  }
  return "run.control";
}
