import path from "node:path";
import { SESSION_INTERVENTIONS_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  SessionInterventionKind,
  SessionInterventionRecord,
  SessionInterventionStatus,
} from "./types.js";
import {
  ensureDir,
  generateSessionInterventionId,
  nowIso,
  writeJsonAtomic,
} from "./utils.js";
import { listPrimaryRunInterventions, listPrimarySessionInterventions, writePrimarySessionIntervention } from "./relational/conversation/primary-store.js";

function sessionInterventionDir(sessionId: string): string {
  return path.join(SESSION_INTERVENTIONS_DIR, sessionId);
}

function sessionInterventionPath(sessionId: string, interventionId: string): string {
  return path.join(sessionInterventionDir(sessionId), `${interventionId}.json`);
}

export function saveSessionIntervention(
  intervention: SessionInterventionRecord,
): SessionInterventionRecord {
  const primary = listPrimarySessionInterventions(intervention.session_id);
  if (primary !== undefined && !writePrimarySessionIntervention(intervention)) throw new Error("CONVERSATION_RELATIONAL_PRIMARY_WRITE_FAILED");
  ensureDir(sessionInterventionDir(intervention.session_id));
  writeJsonAtomic(
    sessionInterventionPath(intervention.session_id, intervention.intervention_id),
    intervention,
  );
  return intervention;
}

export function createSessionIntervention(input: {
  sessionId: string;
  runId: string | null;
  nodeRunId: string | null;
  requestedBy: string;
  kind: SessionInterventionKind;
  status: SessionInterventionStatus;
  content: string;
  summary: string;
  interpretedIntent: string;
  patchPreview: SessionInterventionRecord["patch_preview"];
  metadata?: Record<string, unknown>;
  createdAt?: string;
}): SessionInterventionRecord {
  const timestamp = input.createdAt || nowIso();
  return saveSessionIntervention({
    intervention_id: generateSessionInterventionId(),
    session_id: input.sessionId,
    run_id: input.runId,
    node_run_id: input.nodeRunId,
    requested_by: input.requestedBy,
    kind: input.kind,
    status: input.status,
    content: input.content,
    summary: input.summary,
    interpreted_intent: input.interpretedIntent,
    patch_preview: input.patchPreview,
    metadata: input.metadata || {},
    created_at: timestamp,
    updated_at: timestamp,
  });
}

export function listSessionInterventions(sessionId: string): SessionInterventionRecord[] {
  const primary = listPrimarySessionInterventions(sessionId);
  if (primary !== undefined) return primary;
  const dirPath = sessionInterventionDir(sessionId);
  const storage = getJsonStorageBackend();
  const files = storage.listJsonFiles(dirPath);

  const interventions = files.map((filePath) =>
    storage.readJson<SessionInterventionRecord>(filePath),
  );

  interventions.sort((a, b) => {
    if (a.created_at === b.created_at) {
      return a.intervention_id.localeCompare(b.intervention_id);
    }
    return a.created_at.localeCompare(b.created_at);
  });
  return interventions;
}

export function listRunInterventions(runId: string): SessionInterventionRecord[] {
  const primary = listPrimaryRunInterventions(runId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  return storage
    .listDirs(SESSION_INTERVENTIONS_DIR)
    .flatMap((dir) =>
      storage
        .listJsonFiles(dir)
        .map((file) => storage.readJson<SessionInterventionRecord>(file)),
    )
    .filter((record) => record.run_id === runId)
    .sort(
      (left, right) =>
        left.created_at.localeCompare(right.created_at) ||
        left.intervention_id.localeCompare(right.intervention_id),
    );
}
