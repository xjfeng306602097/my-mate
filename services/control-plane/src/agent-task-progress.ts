import { createHash } from "node:crypto";
import type { ConversationProviderEvidence } from "./conversation-provider.js";
import type { AgentArtifactReference } from "./types.js";

export function isProviderTransportInterruption(evidence: ConversationProviderEvidence | undefined): boolean {
  if (evidence?.completion_contract?.status !== "incomplete") return false;
  if (evidence.budget_limit_reached || evidence.tool_round_limit_reached || evidence.repeated_tool_call_limit_reached
    || evidence.continuation_limit_reached || evidence.completion_contract.failed_action_ids?.length) return false;
  return /(?:provider[_ ]interrupted|connection[_ ](?:reset|closed)|network[_ ](?:error|timeout)|stream[_ ]interrupted|transport[_ ]error)/iu.test(evidence.completion_contract.reason);
}

export function taskBusinessProgressKey(input: { missingArtifacts: string[]; issues: string[]; qualityIssues: string[];
  artifacts: AgentArtifactReference[]; actionEvidence: Array<{ tool_name: string; arguments_digest: string; status: string }>;
  acceptance?: { contract_digest: string; criteria: Array<{ id: string; required: number; evidence_keys: string[] }> } }): string {
  const stable = {
    missing_artifacts: [...input.missingArtifacts].sort(),
    artifacts: input.artifacts.map((artifact) => ({ name: artifact.name || null, uri: artifact.uri, kind: artifact.kind, sha256: artifact.sha256, size_bytes: artifact.size_bytes })).sort((left, right) => String(left.uri).localeCompare(String(right.uri))),
    actions: input.acceptance ? undefined : [...new Set(input.actionEvidence.map((action) => `${action.tool_name}:${action.arguments_digest}:${action.status}`))].sort(),
    acceptance: input.acceptance ? { digest: input.acceptance.contract_digest, criteria: input.acceptance.criteria.map(item =>
      ({ id: item.id, required: item.required, evidence: [...new Set(item.evidence_keys)].sort() })).sort((a, b) => a.id.localeCompare(b.id)) } : undefined,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}
