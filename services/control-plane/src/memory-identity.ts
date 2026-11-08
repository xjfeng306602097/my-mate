import { getRequestAuthContext } from "./request-security.js";
import type { SessionRecord } from "./types.js";

/** Message authorship (e.g. studio-orchestrator) is not the authenticated user. */
export function memoryPrincipalId(session?: Pick<SessionRecord, "created_by">): string | null {
  return getRequestAuthContext()?.principal.principal_id || session?.created_by || null;
}

export function ownsUserMemory(scopeId: string, principalId: string): boolean {
  if (scopeId === principalId) return true;
  const identity = getRequestAuthContext()?.principal;
  // Earlier single-user Desktop capture, setup and manual-entry paths used
  // these fixed fallback IDs instead of the local authenticated principal.
  // The alias is local-development-only; real users never inherit its records.
  return identity?.principal_type === "development" && identity.principal_id === "dev-user" && identity.principal_id === principalId
    && ["studio-orchestrator", "development-user", "unknown"].includes(scopeId);
}
