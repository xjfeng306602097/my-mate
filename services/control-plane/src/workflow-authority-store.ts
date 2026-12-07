import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { WORKFLOW_AUTHORITY_CLAIMS_DIR } from "./config.js";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { nowIso, writeJsonAtomic } from "./utils.js";

/** A workflow has one business scheduler at a time, regardless of whether it
 * is being driven by the canonical Agent DAG or the compatibility Runtime. */
export type WorkflowAuthority = "agent-dag-orchestrator" | "runtime-worker-dispatch";
export type WorkflowAuthorityClaimStatus = "active" | "released" | "expired";

export const DEFAULT_WORKFLOW_AUTHORITY_CLAIM_TTL_MS = 120_000;

export interface WorkflowAuthorityClaim {
  schema_version: 1;
  workflow_key: string;
  workspace_id: string;
  authority: WorkflowAuthority;
  target_id: string;
  owner_id: string;
  claim_id: string;
  fencing_token: number;
  status: WorkflowAuthorityClaimStatus;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  released_at: string | null;
  release_reason: string | null;
}

export type WorkflowAuthorityClaimRenewResult =
  | { ok: true; claim: WorkflowAuthorityClaim }
  | { ok: false; reason: "unreadable" | "mismatch" };

function defaultOwnerId(): string {
  return `${os.hostname()}:workflow-authority:${process.pid}`;
}

function ttlMs(value?: number): number {
  const configured = value || Number(process.env.MY_MATE_WORKFLOW_AUTHORITY_CLAIM_TTL_MS || DEFAULT_WORKFLOW_AUTHORITY_CLAIM_TTL_MS);
  return Math.max(100, Number.isFinite(configured) ? configured : DEFAULT_WORKFLOW_AUTHORITY_CLAIM_TTL_MS);
}

function clean(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} must be a non-empty string.`);
  return normalized;
}

function isActive(claim: WorkflowAuthorityClaim | null, now = Date.now()): boolean {
  return Boolean(claim && claim.status === "active" && Date.parse(claim.expires_at) > now);
}

function claimPath(workspaceId: string, workflowKey: string): string {
  return path.join(
    WORKFLOW_AUTHORITY_CLAIMS_DIR,
    encodeURIComponent(workspaceId),
    `${encodeURIComponent(workflowKey)}.json`,
  );
}

function fencePath(workspaceId: string, workflowKey: string): string {
  return path.join(
    WORKFLOW_AUTHORITY_CLAIMS_DIR,
    encodeURIComponent(workspaceId),
    `${encodeURIComponent(workflowKey)}.fence.json`,
  );
}

function lockPath(filePath: string): string {
  return `${filePath}.lock`;
}

function withFileClaimLock<T>(filePath: string, action: () => T): T {
  const guard = lockPath(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  for (let attempt = 0; attempt < 16; attempt += 1) {
    try {
      fs.mkdirSync(guard);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code === "EEXIST") continue;
      throw error;
    }
    try {
      return action();
    } finally {
      try { fs.rmSync(guard, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
  throw new Error("WORKFLOW_AUTHORITY_CLAIM_LOCK_TIMEOUT");
}

function rowToClaim(value: unknown): WorkflowAuthorityClaim | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.claim_id !== "string" || typeof row.workflow_key !== "string" || typeof row.workspace_id !== "string") return null;
  return {
    schema_version: 1,
    workflow_key: String(row.workflow_key),
    workspace_id: String(row.workspace_id),
    authority: String(row.authority) as WorkflowAuthority,
    target_id: String(row.target_id),
    owner_id: String(row.owner_id),
    claim_id: String(row.claim_id),
    fencing_token: Number(row.fencing_token),
    status: String(row.status) as WorkflowAuthorityClaimStatus,
    acquired_at: String(row.acquired_at),
    heartbeat_at: String(row.heartbeat_at),
    expires_at: String(row.expires_at),
    released_at: typeof row.released_at === "string" ? row.released_at : null,
    release_reason: typeof row.release_reason === "string" ? row.release_reason : null,
  };
}

function readFileClaim(filePath: string): WorkflowAuthorityClaim | null {
  const storage = getJsonStorageBackend();
  if (!storage.exists(filePath)) return null;
  try {
    return rowToClaim(storage.readJson<unknown>(filePath));
  } catch {
    return null;
  }
}

function nextFileFencingToken(workspaceId: string, workflowKey: string): number {
  const target = fencePath(workspaceId, workflowKey);
  const storage = getJsonStorageBackend();
  let current = 0;
  try {
    const value = storage.exists(target)
      ? storage.readJson<{ fencing_token?: unknown }>(target)
      : JSON.parse(fs.readFileSync(target, "utf8")) as { fencing_token?: unknown };
    const token = Number(value?.fencing_token);
    if (Number.isInteger(token) && token > 0) current = token;
  } catch {
    // First claim starts at generation one.
  }
  const next = current + 1;
  writeJsonAtomic(target, { schema_version: 1, fencing_token: next, updated_at: nowIso() });
  return next;
}

function relationalClaim(database: { prepare(sql: string): { get(...parameters: unknown[]): unknown } }, value: unknown): WorkflowAuthorityClaim | null {
  return rowToClaim(value);
}

export function getWorkflowAuthorityClaim(workspaceId: string, workflowKey: string): WorkflowAuthorityClaim | null {
  const workspace = clean(workspaceId, "workspaceId");
  const key = clean(workflowKey, "workflowKey");
  const relational = withWorkflowRuntimeRelationalPrimary((database) => relationalClaim(
    database,
    database.prepare(`SELECT * FROM relational_workflow_authority_claims
      WHERE workspace_id=? AND workflow_key=? AND status='active'
      ORDER BY fencing_token DESC LIMIT 1`).get(workspace, key),
  ));
  if (relational !== undefined) return relational && isActive(relational) ? relational : null;
  const claim = readFileClaim(claimPath(workspace, key));
  return isActive(claim) ? claim : null;
}

export function acquireWorkflowAuthorityClaim(input: {
  workspaceId: string;
  workflowKey: string;
  authority: WorkflowAuthority;
  targetId: string;
  ownerId?: string;
  ttlMs?: number;
}): WorkflowAuthorityClaim | null {
  const workspace = clean(input.workspaceId, "workspaceId");
  const key = clean(input.workflowKey, "workflowKey");
  const authority = clean(input.authority, "authority") as WorkflowAuthority;
  const target = clean(input.targetId, "targetId");
  const owner = clean(input.ownerId || defaultOwnerId(), "ownerId");
  const duration = ttlMs(input.ttlMs);
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.transaction(() => {
    const current = rowToClaim(database.prepare(`SELECT * FROM relational_workflow_authority_claims
      WHERE workspace_id=? AND workflow_key=? AND status='active'
      ORDER BY fencing_token DESC LIMIT 1`).get(workspace, key));
    if (isActive(current)) {
      // Re-entrant calls from one scheduler for the same target are
      // idempotent. A different target must still wait, even when it belongs
      // to the same process, so a child DAG cannot release its parent's claim.
      if (current!.owner_id === owner && current!.authority === authority && current!.target_id === target) return current;
      return null;
    }
    if (current) {
      database.prepare(`UPDATE relational_workflow_authority_claims
        SET status='expired', released_at=?, release_reason=?, heartbeat_at=?
        WHERE claim_id=? AND status='active'`).run(nowIso(), "claim_expired", nowIso(), current.claim_id);
    }
    const previous = database.prepare(`SELECT COALESCE(MAX(fencing_token),0) AS fencing_token
      FROM relational_workflow_authority_claims WHERE workspace_id=? AND workflow_key=?`).get(workspace, key) as { fencing_token?: unknown };
    const token = Number(previous?.fencing_token || 0) + 1;
    const timestamp = nowIso();
    const claim: WorkflowAuthorityClaim = {
      schema_version: 1,
      workflow_key: key,
      workspace_id: workspace,
      authority,
      target_id: target,
      owner_id: owner,
      claim_id: randomUUID(),
      fencing_token: token,
      status: "active",
      acquired_at: timestamp,
      heartbeat_at: timestamp,
      expires_at: new Date(Date.now() + duration).toISOString(),
      released_at: null,
      release_reason: null,
    };
    database.prepare(`INSERT INTO relational_workflow_authority_claims(
      claim_id,workflow_key,workspace_id,authority,target_id,owner_id,fencing_token,status,
      acquired_at,heartbeat_at,expires_at,released_at,release_reason
    ) VALUES(?,?,?,?,?,?,?,'active',?,?,?,?,?)`).run(
      claim.claim_id, claim.workflow_key, claim.workspace_id, claim.authority, claim.target_id,
      claim.owner_id, claim.fencing_token, claim.acquired_at, claim.heartbeat_at, claim.expires_at,
      claim.released_at, claim.release_reason,
    );
    return claim;
  }));
  if (relational !== undefined) return relational;

  const file = claimPath(workspace, key);
  const storage = getJsonStorageBackend();
  const guard = lockPath(file);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.mkdirSync(guard);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code === "EEXIST") continue;
      throw error;
    }
    try {
      const current = readFileClaim(file);
      if (isActive(current)) {
        if (current!.owner_id === owner && current!.authority === authority && current!.target_id === target) return current;
        return null;
      }
      const claim: WorkflowAuthorityClaim = {
        schema_version: 1,
        workflow_key: key,
        workspace_id: workspace,
        authority,
        target_id: target,
        owner_id: owner,
        claim_id: randomUUID(),
        fencing_token: nextFileFencingToken(workspace, key),
        status: "active",
        acquired_at: nowIso(),
        heartbeat_at: nowIso(),
        expires_at: new Date(Date.now() + duration).toISOString(),
        released_at: null,
        release_reason: null,
      };
      storage.writeJson(file, claim);
      return claim;
    } finally {
      try { fs.rmSync(guard, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
  return null;
}

export function renewWorkflowAuthorityClaim(claim: WorkflowAuthorityClaim, requestedTtlMs?: number): WorkflowAuthorityClaimRenewResult {
  const duration = ttlMs(requestedTtlMs);
  const relational = withWorkflowRuntimeRelationalPrimary((database) => {
    const current = rowToClaim(database.prepare("SELECT * FROM relational_workflow_authority_claims WHERE claim_id=?").get(claim.claim_id));
    if (!current) return { ok: false as const, reason: "unreadable" as const };
    if (!isActive(current) || current.fencing_token !== claim.fencing_token || current.owner_id !== claim.owner_id) {
      return { ok: false as const, reason: "mismatch" as const };
    }
    const heartbeat = nowIso();
    const expires = new Date(Date.now() + duration).toISOString();
    const changes = Number((database.prepare(`UPDATE relational_workflow_authority_claims
      SET heartbeat_at=?, expires_at=? WHERE claim_id=? AND fencing_token=? AND owner_id=? AND status='active'`).run(
      heartbeat, expires, claim.claim_id, claim.fencing_token, claim.owner_id,
    ) as { changes?: number }).changes || 0);
    if (changes !== 1) return { ok: false as const, reason: "mismatch" as const };
    return { ok: true as const, claim: { ...current, heartbeat_at: heartbeat, expires_at: expires } };
  });
  if (relational !== undefined) {
    if (relational.ok) writeJsonAtomic(claimPath(claim.workspace_id, claim.workflow_key), relational.claim);
    return relational;
  }
  const file = claimPath(claim.workspace_id, claim.workflow_key);
  return withFileClaimLock(file, () => {
    const current = readFileClaim(file);
    if (!current) return { ok: false, reason: "unreadable" };
    if (!isActive(current) || current.claim_id !== claim.claim_id || current.fencing_token !== claim.fencing_token || current.owner_id !== claim.owner_id) {
      return { ok: false, reason: "mismatch" };
    }
    const renewed = { ...current, heartbeat_at: nowIso(), expires_at: new Date(Date.now() + duration).toISOString() };
    writeJsonAtomic(file, renewed);
    return { ok: true, claim: renewed };
  });
}

export function assertWorkflowAuthorityClaimFence(claim: Pick<WorkflowAuthorityClaim, "workspace_id" | "workflow_key" | "claim_id" | "fencing_token" | "owner_id">): boolean {
  const current = getWorkflowAuthorityClaim(claim.workspace_id, claim.workflow_key);
  return Boolean(current && current.claim_id === claim.claim_id && current.fencing_token === claim.fencing_token && current.owner_id === claim.owner_id);
}

export function releaseWorkflowAuthorityClaim(claim: WorkflowAuthorityClaim, reason = "released"): boolean {
  const releasedAt = nowIso();
  const normalizedReason = reason.trim().slice(0, 2_000) || "released";
  const relational = withWorkflowRuntimeRelationalPrimary((database) => Number((database.prepare(`UPDATE relational_workflow_authority_claims
    SET status='released', released_at=?, release_reason=?, heartbeat_at=?, expires_at=?
    WHERE claim_id=? AND workspace_id=? AND workflow_key=? AND owner_id=? AND fencing_token=? AND status='active'`).run(
    releasedAt, normalizedReason, releasedAt, releasedAt, claim.claim_id, claim.workspace_id, claim.workflow_key,
    claim.owner_id, claim.fencing_token,
  ) as { changes?: number }).changes || 0) === 1);
  if (relational !== undefined) {
    if (relational) writeJsonAtomic(claimPath(claim.workspace_id, claim.workflow_key), { ...claim, status: "released", released_at: releasedAt, release_reason: normalizedReason, heartbeat_at: releasedAt, expires_at: releasedAt });
    return relational;
  }
  const file = claimPath(claim.workspace_id, claim.workflow_key);
  return withFileClaimLock(file, () => {
    const current = readFileClaim(file);
    if (!current || !isActive(current) || current.claim_id !== claim.claim_id || current.owner_id !== claim.owner_id || current.fencing_token !== claim.fencing_token) return false;
    writeJsonAtomic(file, { ...current, status: "released", released_at: releasedAt, release_reason: normalizedReason, heartbeat_at: releasedAt, expires_at: releasedAt });
    return true;
  });
}
