export function workflowAuthorityKeyForSession(
  sessionId: string,
  codingWorkspaceOwnerSessionId?: string | null,
): string {
  const owner = typeof codingWorkspaceOwnerSessionId === "string" && codingWorkspaceOwnerSessionId.trim()
    ? codingWorkspaceOwnerSessionId.trim()
    : sessionId.trim();
  if (!owner) throw new Error("sessionId must be a non-empty string.");
  return `session:${owner}`;
}

export function workflowAuthorityKeyForRun(runId: string, explicitKey?: string | null): string {
  const key = typeof explicitKey === "string" ? explicitKey.trim() : "";
  return key || `run:${runId}`;
}
