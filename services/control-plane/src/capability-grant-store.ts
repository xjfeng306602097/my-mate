import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { nowIso } from "./utils.js";

export interface CapabilityGrant {
  schema_version: 1;
  grant_id: string;
  workspace_id: string;
  subject_kind: "plugin" | "mcp" | "skill";
  subject_id: string;
  version: string;
  digest: string;
  scopes: string[];
  status: "active" | "revoked";
  granted_by: string;
  granted_at: string;
  revoked_at: string | null;
}

export interface CapabilityGrantSubject {
  workspace_id: string;
  subject_kind: CapabilityGrant["subject_kind"];
  subject_id: string;
  version: string;
  digest: string;
}

const root = () => path.join(DATA_DIR, "capability-grants");
const workspaceDirectory = (workspaceId: string) => createHash("sha256").update(workspaceId).digest("hex").slice(0, 32);
const file = (workspaceId: string, grantId: string) => path.join(root(), workspaceDirectory(workspaceId), `${encodeURIComponent(grantId)}.json`);

export function listCapabilityGrants(workspaceId: string): CapabilityGrant[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(path.join(root(), workspaceDirectory(workspaceId)))
    .map((entry) => storage.readJson<CapabilityGrant>(entry))
    .filter((grant) => grant.workspace_id === workspaceId)
    .sort((left, right) => right.granted_at.localeCompare(left.granted_at));
}

export function grantCapabilityScopes(
  subject: CapabilityGrantSubject,
  scopes: readonly string[],
  grantedBy: string,
): CapabilityGrant {
  const normalized = [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))].sort();
  const existing = listCapabilityGrants(subject.workspace_id).find((grant) =>
    grant.status === "active" && grant.subject_kind === subject.subject_kind && grant.subject_id === subject.subject_id &&
    grant.version === subject.version && grant.digest === subject.digest,
  );
  const timestamp = nowIso();
  const grant: CapabilityGrant = existing
    ? { ...existing, scopes: [...new Set([...existing.scopes, ...normalized])].sort(), granted_by: grantedBy, granted_at: timestamp }
    : { schema_version: 1, grant_id: `capgrant_${randomUUID()}`, ...subject, scopes: normalized, status: "active", granted_by: grantedBy, granted_at: timestamp, revoked_at: null };
  getJsonStorageBackend().writeJson(file(grant.workspace_id, grant.grant_id), grant);
  return grant;
}

export function revokeCapabilityGrant(workspaceId: string, grantId: string): CapabilityGrant | null {
  const grant = listCapabilityGrants(workspaceId).find((item) => item.grant_id === grantId);
  if (!grant) return null;
  if (grant.status === "revoked") return grant;
  const revoked = { ...grant, status: "revoked" as const, revoked_at: nowIso() };
  getJsonStorageBackend().writeJson(file(workspaceId, grantId), revoked);
  return revoked;
}

export function hasCapabilityGrant(subject: CapabilityGrantSubject, scopes: readonly string[]): boolean {
  const required = new Set(scopes);
  return listCapabilityGrants(subject.workspace_id).some((grant) =>
    grant.status === "active" && grant.subject_kind === subject.subject_kind && grant.subject_id === subject.subject_id &&
    grant.version === subject.version && grant.digest === subject.digest && [...required].every((scope) => grant.scopes.includes(scope)),
  );
}
