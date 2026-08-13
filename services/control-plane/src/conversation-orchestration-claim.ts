export function claimedOrchestrationRecordIds(text: string): string[] {
  return [...text.matchAll(/\b(?:agent_dag|agent_run|run)_[a-z0-9][a-z0-9_-]*\b/giu)]
    .map((match) => match[0]);
}
