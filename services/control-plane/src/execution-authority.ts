/**
 * Canonical execution ownership for the two remaining runtime components.
 * AgentDagRunner owns business orchestration; RuntimeEngine only executes
 * already-materialized legacy Run bundles through the Worker dispatch seam.
 */
export const EXECUTION_AUTHORITIES = Object.freeze({
  agentDag: "agent-dag-orchestrator",
  runtime: "runtime-worker-dispatch",
  legacyRunCreation: "retired-unless-test-fixture",
} as const);

export type ExecutionAuthority = (typeof EXECUTION_AUTHORITIES)[keyof typeof EXECUTION_AUTHORITIES];

export function runtimeAuthoritySnapshot() {
  return {
    canonical: EXECUTION_AUTHORITIES.agentDag,
    runtime_engine: EXECUTION_AUTHORITIES.runtime,
    legacy_run_creation: EXECUTION_AUTHORITIES.legacyRunCreation,
    parallel_business_scheduler: false,
    workflow_authority_claims: "durable-per-workflow",
    fencing: "monotonic-token-and-owner-match",
  } as const;
}
