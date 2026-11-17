import type { Request, Response } from "express";
import { getRequestAuthContext } from "../request-security.js";
import { MemoryStoreError } from "../memory-store.js";
import { domainErrorResponse } from "../domain-error.js";
import { timingSafeEqual } from "node:crypto";
import type { RouteCompareOption, RunValidationMode, GovernanceProtectedAction } from "../types.js";
import { governanceApprovalRequired } from "../governance-store.js";

export function requestActor(req: Request, fallback = "user"): string {
  const context = getRequestAuthContext();
  if (context && context.principal.principal_type !== "development") {
    return context.principal.principal_id;
  }
  return typeof req.body?.requested_by === "string" && req.body.requested_by.trim()
    ? req.body.requested_by.trim()
    : fallback;
}

export function proposalApprovalActor(): string {
  // Proposal approval is an auditable authorization decision.  Unlike ordinary
  // task metadata, it must never be attributed to a client-supplied field.
  return getRequestAuthContext()?.principal.principal_id || "user";
}

export function sendMemoryStoreError(res: Response, error: unknown): Response {
  if (error instanceof MemoryStoreError) {
    return res.status(error.statusCode).json({ code: error.code, message: error.message });
  }
  throw error;
}

export function sendDomainError(
  res: Response,
  error: unknown,
  fallback?: Parameters<typeof domainErrorResponse>[1],
): Response {
  const response = domainErrorResponse(error, fallback);
  return res.status(response.status).json(response.body);
}

export function hasBearerToken(req: Request, token: string): boolean {
  if (!token) return false;
  const authorization = req.header("authorization") || "";
  const candidate = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const expectedBuffer = Buffer.from(token);
  const candidateBuffer = Buffer.from(candidate);
  return expectedBuffer.length === candidateBuffer.length && timingSafeEqual(expectedBuffer, candidateBuffer);
}

export function getSingleParam(value: unknown): string | null {
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === "string" ? first || null : null;
  }
  return typeof value === "string" ? value || null : null;
}

export function getPositiveNumberQueryParam(value: unknown): number | null {
  const raw = getSingleParam(value);
  if (!raw) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getRouteCompareOptionQueryParam(
  value: unknown,
): RouteCompareOption | null {
  const raw = getSingleParam(value);
  if (raw === "primary" || raw === "alternative") {
    return raw;
  }
  return null;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parseRunValidationMode(value: unknown): RunValidationMode | null {
  if (value === undefined) {
    return "strict";
  }
  if (value === "warn" || value === "strict" || value === "bypass") {
    return value;
  }
  return null;
}

export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function getAuditRequestPath(req: Request): string {
  const pathname = new URL(req.originalUrl, "http://control-plane.local").pathname;
  if (pathname === "/api" || pathname.startsWith("/api/")) return pathname;
  return `/api${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

export function getAuditResourceSegments(pathname: string): string[] {
  return pathname.replace(/^\/api(?:\/|$)/, "").split("/").filter(Boolean);
}

export function rejectGovernanceProtectedMutation(
  res: Response,
  action: GovernanceProtectedAction,
): boolean {
  if (!governanceApprovalRequired(action)) return false;
  res.status(409).json({
    code: "governance_approval_required",
    message: `Governance approval is required for ${action}.`,
    protected_action: action,
    proposal_endpoint: "/api/governance/changes",
  });
  return true;
}
