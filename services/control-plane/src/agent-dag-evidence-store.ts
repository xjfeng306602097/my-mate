import { createHash } from "node:crypto";
import path from "node:path";
import { AGENT_DAG_EVIDENCE_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { AgentDagEvidenceValue } from "./types.js";
import { nowIso } from "./utils.js";
import { withWorkflowRuntimeRelationalPrimary } from "./relational/workflow/primary-store.js";

const MAX_INLINE_BYTES = 32 * 1024;
const SECRET_KEY = /(^|_)(api_?key|token|secret|password|authorization|cookie|credential)(_|$)/iu;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const PROVIDER_KEY = /\b(sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gu;
const ASSIGNED_SECRET = /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)["']?[^\s,"'}]+/giu;

interface StoredAgentDagEvidence {
  workspace_id: string;
  dag_id: string;
  node_id: string;
  kind: "input" | "output";
  content_digest: string;
  serialized_value: string;
  created_at: string;
}

function evidenceDir(dagId: string): string {
  return path.join(AGENT_DAG_EVIDENCE_DIR, encodeURIComponent(dagId));
}

function evidencePath(dagId: string, digest: string): string {
  return path.join(evidenceDir(dagId), `${digest.replace(/^sha256:/u, "")}.json`);
}

function secretKey(key: string): boolean {
  return SECRET_KEY.test(key.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").replaceAll("-", "_"));
}

function redact(value: unknown, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 20) return { value: "[DEPTH_LIMIT]", changed: true };
  if (typeof value === "string") {
    const redacted = value
      .replace(BEARER_VALUE, "Bearer [REDACTED]")
      .replace(PROVIDER_KEY, "$1-[REDACTED]")
      .replace(ASSIGNED_SECRET, "$1[REDACTED]");
    return { value: redacted, changed: redacted !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const result = value.map((item) => {
      const child = redact(item, depth + 1);
      changed ||= child.changed;
      return child.value;
    });
    return { value: result, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (secretKey(key)) {
        result[key] = "[REDACTED]";
        changed = true;
      } else {
        const child = redact(item, depth + 1);
        result[key] = child.value;
        changed ||= child.changed;
      }
    }
    return { value: result, changed };
  }
  return { value, changed: false };
}

export function redactAgentDagEvidenceValue<T>(value: T): { value: T; changed: boolean } {
  const result = redact(value);
  return { value: result.value as T, changed: result.changed };
}

function digest(serialized: string): string {
  return `sha256:${createHash("sha256").update(serialized, "utf8").digest("hex")}`;
}

function relationalEvidenceId(dagId: string, contentDigest: string): string {
  return `evidence_${createHash("sha256").update(`${dagId}\u0000${contentDigest}`, "utf8").digest("hex")}`;
}

export function notCapturedAgentDagEvidence(): AgentDagEvidenceValue {
  return {
    capture_status: "not_captured",
    inline_value: null,
    content_ref: null,
    content_digest: null,
    size_bytes: null,
    redaction_status: "not_required",
    captured_at: null,
  };
}

export function captureAgentDagEvidence(input: {
  workspaceId: string;
  dagId: string;
  nodeId: string;
  kind: "input" | "output";
  value: unknown;
}): AgentDagEvidenceValue {
  const capturedAt = nowIso();
  const redacted = redactAgentDagEvidenceValue(input.value);
  let serialized: string;
  try {
    serialized = JSON.stringify(redacted.value);
  } catch {
    return {
      capture_status: "not_captured",
      inline_value: null,
      content_ref: null,
      content_digest: null,
      size_bytes: null,
      redaction_status: "blocked",
      captured_at: capturedAt,
    };
  }
  const contentDigest = digest(serialized);
  const sizeBytes = Buffer.byteLength(serialized, "utf8");
  if (sizeBytes <= MAX_INLINE_BYTES) {
    const value: AgentDagEvidenceValue = {
      capture_status: "captured",
      inline_value: redacted.value,
      content_ref: null,
      content_digest: contentDigest,
      size_bytes: sizeBytes,
      redaction_status: redacted.changed ? "redacted" : "not_required",
      captured_at: capturedAt,
    };
    withWorkflowRuntimeRelationalPrimary((database) => {
      database.prepare(`INSERT INTO relational_agent_dag_evidence(evidence_id,workspace_id,dag_id,node_id,kind,capture_status,content_digest,content_ref,serialized_value,inline_value_json,size_bytes,redaction_status,captured_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dag_id,content_digest) DO NOTHING`).run(
        relationalEvidenceId(input.dagId, contentDigest), input.workspaceId, input.dagId, input.nodeId, input.kind, value.capture_status, value.content_digest,
        value.content_ref, null, JSON.stringify(value.inline_value), value.size_bytes, value.redaction_status, value.captured_at, capturedAt,
      );
      return true;
    });
    return value;
  }
  const stored: StoredAgentDagEvidence = {
    workspace_id: input.workspaceId,
    dag_id: input.dagId,
    node_id: input.nodeId,
    kind: input.kind,
    content_digest: contentDigest,
    serialized_value: serialized,
    created_at: capturedAt,
  };
  const value: AgentDagEvidenceValue = {
    capture_status: "externalized",
    inline_value: null,
    content_ref: `agent-dag-evidence:${contentDigest}`,
    content_digest: contentDigest,
    size_bytes: sizeBytes,
    redaction_status: redacted.changed ? "redacted" : "not_required",
    captured_at: capturedAt,
  };
  withWorkflowRuntimeRelationalPrimary((database) => {
    database.prepare(`INSERT INTO relational_agent_dag_evidence(evidence_id,workspace_id,dag_id,node_id,kind,capture_status,content_digest,content_ref,serialized_value,inline_value_json,size_bytes,redaction_status,captured_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dag_id,content_digest) DO NOTHING`).run(
      relationalEvidenceId(input.dagId, contentDigest), input.workspaceId, input.dagId, input.nodeId, input.kind, value.capture_status, value.content_digest,
      value.content_ref, stored.serialized_value, null, value.size_bytes, value.redaction_status, value.captured_at, capturedAt,
    );
    return true;
  });
  getJsonStorageBackend().writeJson(evidencePath(input.dagId, contentDigest), stored);
  return value;
}

function corrupt(value: AgentDagEvidenceValue): AgentDagEvidenceValue {
  return { ...value, capture_status: "corrupt", inline_value: null, redaction_status: "blocked" };
}

export function materializeAgentDagEvidence(input: {
  workspaceId: string;
  dagId: string;
  value: AgentDagEvidenceValue;
}): AgentDagEvidenceValue {
  const value = input.value;
  if (value.capture_status === "not_captured" || value.capture_status === "corrupt") return value;
  if (value.capture_status === "captured") {
    try {
      return value.content_digest === digest(JSON.stringify(value.inline_value)) ? value : corrupt(value);
    } catch {
      return corrupt(value);
    }
  }
  if (!value.content_digest || value.content_ref !== `agent-dag-evidence:${value.content_digest}`) return corrupt(value);
  const relational = withWorkflowRuntimeRelationalPrimary((database) => database.prepare(`SELECT workspace_id, dag_id, content_digest, serialized_value, size_bytes FROM relational_agent_dag_evidence WHERE workspace_id=? AND dag_id=? AND content_digest=? AND capture_status='externalized'`).get(input.workspaceId, input.dagId, value.content_digest));
  if (relational !== undefined) {
    const row = relational && typeof relational === "object" ? relational as Record<string, unknown> : null;
    if (!row || typeof row.serialized_value !== "string" || digest(row.serialized_value) !== value.content_digest || Number(row.size_bytes) !== value.size_bytes) return corrupt(value);
    try { return { ...value, inline_value: JSON.parse(row.serialized_value) as unknown }; } catch { return corrupt(value); }
  }
  const storage = getJsonStorageBackend();
  const target = evidencePath(input.dagId, value.content_digest);
  if (!storage.exists(target)) return corrupt(value);
  const stored = storage.readJson<StoredAgentDagEvidence>(target);
  if (stored.workspace_id !== input.workspaceId || stored.dag_id !== input.dagId || stored.content_digest !== value.content_digest) return corrupt(value);
  if (digest(stored.serialized_value) !== value.content_digest || Buffer.byteLength(stored.serialized_value, "utf8") !== value.size_bytes) return corrupt(value);
  try {
    return { ...value, inline_value: JSON.parse(stored.serialized_value) as unknown };
  } catch {
    return corrupt(value);
  }
}

export function getAgentDagEvidenceStoragePath(dagId: string, contentDigest: string): string {
  return evidencePath(dagId, contentDigest);
}
