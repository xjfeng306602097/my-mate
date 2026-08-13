import { getSession } from "./session-store.js";
import type { SessionRecord } from "./types.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";

const MAX_PREVIEW_OWNER_DEPTH = 32;

function metadataString(session: SessionRecord, key: string): string | null {
  const value = session.metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolvePreviewOwnerSessionRecord(
  requestingSession: SessionRecord,
  dependencies: {
    getSessionById: (sessionId: string) => SessionRecord | null;
    hasActiveBinding?: (sessionId: string) => boolean;
  },
): SessionRecord {
  const workspaceId = requestingSession.workspace_id || "default";
  const declaredOwnerId = metadataString(requestingSession, "coding_workspace_owner_session_id");
  const visited = new Set<string>();
  let current = requestingSession;

  for (let depth = 0; depth < MAX_PREVIEW_OWNER_DEPTH; depth += 1) {
    if (visited.has(current.session_id)) throw new Error("PREVIEW_OWNER_SESSION_CYCLE");
    visited.add(current.session_id);
    if ((current.workspace_id || "default") !== workspaceId) throw new Error("PREVIEW_OWNER_WORKSPACE_MISMATCH");

    const parentSessionId = metadataString(current, "parent_session_id");
    const isSubagent = current.metadata?.subagent === true;
    if (!parentSessionId && !isSubagent) {
      if (declaredOwnerId && current.session_id !== declaredOwnerId) throw new Error("PREVIEW_OWNER_DECLARATION_INVALID");
      if (dependencies.hasActiveBinding && !dependencies.hasActiveBinding(current.session_id)) {
        throw new Error("PREVIEW_OWNER_WORKSPACE_BINDING_REQUIRED");
      }
      return current;
    }
    if (!parentSessionId) throw new Error("PREVIEW_OWNER_PARENT_REQUIRED");
    const parent = dependencies.getSessionById(parentSessionId);
    if (!parent) throw new Error("PREVIEW_OWNER_PARENT_NOT_FOUND");
    current = parent;
  }
  throw new Error("PREVIEW_OWNER_DEPTH_EXCEEDED");
}

export function resolvePreviewOwnerSession(requestingSessionId: string): SessionRecord {
  const session = getSession(requestingSessionId);
  if (!session) throw new Error("PREVIEW_REQUESTING_SESSION_NOT_FOUND");
  return resolvePreviewOwnerSessionRecord(session, {
    getSessionById: getSession,
    hasActiveBinding: (sessionId) => Boolean(getActiveSessionWorkspaceBinding(sessionId)),
  });
}
