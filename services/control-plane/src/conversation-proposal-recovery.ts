import { isDeepStrictEqual } from "node:util";
import { conversationActionArgumentsDigest, getConversationAction, listConversationActions } from "./conversation-action-store.js";
import { getDagProposal } from "./dag-proposal-store.js";
import { listSessionUserMessageSources } from "./session-message-store.js";
import type { ConversationActionRecord } from "./types.js";

const PROPOSAL_VALIDATION_FAILURE_CODES = new Set([
  "invalid_arguments", "agent_capability_gap", "dag_proposal_revision_required", "dag_proposal_revision_conflict",
  "dag_definition_invalid", "dag_definition_empty", "dag_definition_node_id_missing", "dag_definition_node_duplicate",
  "dag_definition_objective_missing", "dag_definition_agent_missing", "dag_definition_edge_duplicate", "dag_definition_edge_invalid",
  "dag_definition_route_port_invalid", "dag_definition_dependency_invalid", "dag_definition_join_quorum_invalid",
  "dag_definition_human_gate_invalid", "dag_definition_loop_invalid", "dag_definition_cycle", "dag_definition_rework_invalid",
  "dag_definition_salary_sample_schema",
  "proposal_agent_role_mismatch", "proposal_agent_not_found", "proposal_agent_version_not_published", "proposal_model_used_as_agent_id",
]);

export function normalizedGoalText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim().toLowerCase() : "";
}

export function rewordedTextSimilarity(left: unknown, right: unknown): number {
  const grams = (value: unknown) => {
    const text = normalizedGoalText(value).replace(/[\s\p{P}\p{S}]+/gu, "");
    const counts = new Map<string, number>();
    for (let index = 0; index < Math.max(1, text.length - 1); index += 1) {
      const gram = text.slice(index, index + 2);
      if (gram) counts.set(gram, (counts.get(gram) || 0) + 1);
    }
    return counts;
  };
  const before = grams(left);
  const after = grams(right);
  const total = [...before.values(), ...after.values()].reduce((sum, count) => sum + count, 0);
  if (!total) return 1;
  let shared = 0;
  for (const [gram, count] of before) shared += Math.min(count, after.get(gram) || 0);
  return (2 * shared) / total;
}

function proposalWork(args: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(args.nodes) || !args.nodes.length || args.template_id) return null;
  const result = structuredClone(args);
  delete result.idempotency_key;
  delete result.reason;
  delete result.objective;
  const nodes = args.nodes.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const node = structuredClone(value) as Record<string, unknown>;
    if (typeof node.node_id !== "string" || !normalizedGoalText(node.objective)) return null;
    if (node.kind === undefined && typeof node.agent_id === "string" && node.agent_id) node.kind = "agent_task";
    const output = node.output_contract && typeof node.output_contract === "object" && !Array.isArray(node.output_contract)
      ? node.output_contract as Record<string, unknown> : {};
    node.deliverable_labels = node.deliverable_labels ?? output.deliverable_labels ?? [];
    const input = node.input_contract && typeof node.input_contract === "object" && !Array.isArray(node.input_contract)
      ? node.input_contract as Record<string, unknown> : {};
    if (isDeepStrictEqual(input.required_from, node.depends_on)) delete input.required_from;
    delete output.deliverable_labels;
    delete output.required_source_inclusions;
    node.input_contract = input;
    node.output_contract = output;
    return node;
  });
  if (nodes.some((node) => !node) || new Set(nodes.map((node) => node!.node_id)).size !== nodes.length) return null;
  result.nodes = nodes.sort((left, right) => String(left!.node_id).localeCompare(String(right!.node_id)));
  return result;
}

function hasValidatedPlanningSuccess(failure: ConversationActionRecord, success: ConversationActionRecord): boolean {
  if (failure.error_code === "dag_proposal_revision_required" && success.result?.revision_applied !== true) return false;
  if (success.session_id !== failure.session_id || success.status !== "succeeded" || success.tool_name !== "dag_propose" ||
    success.result?.ok !== true || success.result.reviewable !== true || success.result.created !== true ||
    success.created_at < (failure.completed_at || failure.created_at) ||
    (success.created_at === failure.created_at && success.action_id <= failure.action_id)) return false;
  const receipt = success.result.proposal as Record<string, unknown> | undefined;
  if (typeof receipt?.proposal_id !== "string" || receipt.provider_setup_required === true || receipt.capability_gap_required === true) return false;
  const proposal = getDagProposal(failure.session_id, receipt.proposal_id);
  if (!proposal?.dag_definition || !proposal.source_message_id || proposal.created_at < (failure.completed_at || failure.created_at) ||
    proposal.metadata.arguments_digest !== conversationActionArgumentsDigest(success.arguments)) return false;
  const messages = listSessionUserMessageSources(failure.session_id);
  const failureSource = messages.filter(message => message.created_at <= failure.created_at).at(-1);
  const successSource = messages.filter(message => message.created_at <= success.created_at).at(-1);
  if (!failureSource || failureSource.message_id !== successSource?.message_id || proposal.source_message_id !== failureSource.message_id) return false;
  let current = proposal;
  const visited = new Set<string>();
  while (current.status === "superseded" && current.superseded_by_proposal_id && !visited.has(current.proposal_id)) {
    visited.add(current.proposal_id);
    const next = getDagProposal(failure.session_id, current.superseded_by_proposal_id);
    if (!next || next.supersedes_proposal_id !== current.proposal_id) return false;
    current = next;
  }
  if (!["review_ready", "confirmed"].includes(current.status) || current.metadata.provider_setup_required === true ||
    current.metadata.capability_gap_required === true ||
    (Array.isArray(current.metadata.capability_gaps) && current.metadata.capability_gaps.length > 0) ||
    (current.metadata.intent_conformance as { status?: string } | undefined)?.status === "failed") return false;
  if (failure.error_code === "invalid_arguments" && typeof failure.arguments._invalid_json === "string" &&
    Object.keys(failure.arguments).length === 1) {
    // Parsing failed before a draft or side effect existed. Only the validated
    // same-user-message proposal above can replace that rejected submission.
  } else if (failure.arguments.template_id) {
    if (failure.arguments.template_id !== success.arguments.template_id) return false;
  } else {
    if (!Array.isArray(failure.arguments.nodes) || !Array.isArray(success.arguments.nodes)) return false;
    const corrected = success.arguments.nodes as Record<string, unknown>[];
    const failedNodes = failure.arguments.nodes as Record<string, unknown>[];
    const failedIds = new Set(failedNodes.map(node => node?.node_id));
    const sameRoute = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      ["model_requirement", "model", "provider_connection_id"].every(key => isDeepStrictEqual(before[key], after[key]));
    if (new Set(failedNodes.map(node => node?.node_id)).size !== failedNodes.length || !failedNodes.every(node => {
      if (!node || typeof node.node_id !== "string") return false;
      const replacement = corrected.find(candidate => candidate.node_id === node.node_id);
      if (replacement) return sameRoute(node, replacement);
      // Preflight never dispatched this graph. A validated same-source repair
      // may merge synthesis + delivery under a new id, keeping its model pin.
      return failure.error_code === "agent_capability_gap" && corrected.some(candidate =>
        !failedIds.has(candidate.node_id) && sameRoute(node, candidate));
    })) return false;
  }
  if (typeof failure.arguments.supersedes_proposal_id === "string") {
    let ancestor = proposal;
    const ancestors = new Set<string>();
    while (ancestor.supersedes_proposal_id && !ancestors.has(ancestor.proposal_id)) {
      ancestors.add(ancestor.proposal_id);
      const previous = getDagProposal(failure.session_id, ancestor.supersedes_proposal_id);
      if (!previous || previous.status !== "superseded" || previous.superseded_by_proposal_id !== ancestor.proposal_id) return false;
      if (previous.proposal_id === failure.arguments.supersedes_proposal_id) return true;
      ancestor = previous;
    }
    return false;
  }
  return failure.error_code !== "dag_proposal_revision_conflict";
}

export function hasSuccessfulProposalValidationRetry(
  failure: ConversationActionRecord | null,
  successes: ConversationActionRecord[],
): boolean {
  if (failure?.status === "failed" && failure.tool_name === "dag_propose" &&
    PROPOSAL_VALIDATION_FAILURE_CODES.has(failure.error_code || "") &&
    !failure.result?.dag_id && !failure.result?.proposal_id && successes.some(success => hasValidatedPlanningSuccess(failure, success))) return true;
  const legacySuccesses = successes.filter(success => {
    const receipt = success.result?.proposal as Record<string, unknown> | undefined;
    const proposal = typeof receipt?.proposal_id === "string" ? getDagProposal(success.session_id, receipt.proposal_id) : null;
    return !proposal?.source_message_id || typeof proposal.metadata.arguments_digest !== "string";
  });
  if (failure?.status === "failed" && failure.tool_name === "dag_propose" && failure.error_code === "dag_proposal_revision_required") {
    const content = (args: Record<string, unknown>) => {
      const { idempotency_key, supersedes_proposal_id, reason, ...graph } = args;
      return graph;
    };
    return legacySuccesses.some(success => {
      if (success.session_id !== failure.session_id || success.status !== "succeeded" || success.tool_name !== "dag_propose" ||
        success.created_at < (failure.completed_at || failure.created_at) ||
        (success.created_at === failure.created_at && success.action_id <= failure.action_id) ||
        success.result?.ok !== true || success.result.revision_applied !== true || success.result.reviewable !== true ||
        !isDeepStrictEqual(content(failure.arguments), content(success.arguments))) return false;
      const receipt = success.result.proposal as Record<string, unknown> | undefined;
      if (typeof receipt?.proposal_id !== "string" || typeof success.arguments.supersedes_proposal_id !== "string") return false;
      const proposal = getDagProposal(failure.session_id, receipt.proposal_id);
      const previous = getDagProposal(failure.session_id, success.arguments.supersedes_proposal_id);
      return Boolean(proposal && ["review_ready", "confirmed"].includes(proposal.status) &&
        proposal.created_at >= (failure.completed_at || failure.created_at) &&
        proposal.supersedes_proposal_id === previous?.proposal_id && previous?.status === "superseded" &&
        previous.superseded_by_proposal_id === proposal.proposal_id);
    });
  }
  if (!failure || failure.status !== "failed" || failure.tool_name !== "dag_propose" ||
    failure.error_code !== "invalid_arguments" || failure.result?.dag_id || failure.result?.proposal_id) return false;
  const failedWork = proposalWork(failure.arguments);
  if (!failedWork || !normalizedGoalText(failure.arguments.objective)) return false;
  return legacySuccesses.some((success) => {
    if (success.session_id !== failure.session_id || success.status !== "succeeded" || success.tool_name !== "dag_propose" ||
      success.result?.ok !== true || success.result.reviewable !== true ||
      success.created_at < (failure.completed_at || failure.created_at) ||
      (success.created_at === failure.created_at && success.action_id <= failure.action_id) ||
      rewordedTextSimilarity(failure.arguments.objective, success.arguments.objective) < 0.98 ||
      !isDeepStrictEqual(failedWork, proposalWork(success.arguments))) return false;
    const receipt = success.result.proposal as Record<string, unknown> | undefined;
    if (typeof receipt?.proposal_id !== "string" || receipt.provider_setup_required === true || receipt.capability_gap_required === true) return false;
    const proposal = getDagProposal(failure.session_id, receipt.proposal_id);
    if (!proposal?.dag_definition || !["review_ready", "confirmed"].includes(proposal.status) ||
      proposal.created_at < (failure.completed_at || failure.created_at)) return false;
    const submittedNodes = success.arguments.nodes as Record<string, unknown>[];
    return proposal.dag_definition.title === success.arguments.title && proposal.dag_definition.nodes.length === submittedNodes.length &&
      submittedNodes.every((submitted) => proposal.dag_definition!.nodes.some((node) =>
        node.node_id === submitted.node_id && node.kind === submitted.kind && node.objective === submitted.objective &&
        isDeepStrictEqual(node.depends_on, submitted.depends_on) &&
        (!submitted.agent_id || node.agent_selector?.agent_id === submitted.agent_id),
      ));
  });
}

export function resolvedProposalValidationActionIds(sessionId: string, failureIds: string[], successIds: string[]): Set<string> {
  const successes = successIds.flatMap((actionId) => {
    const action = getConversationAction(sessionId, actionId);
    return action ? [action] : [];
  });
  const resolved = new Set(failureIds.filter((actionId) =>
    hasSuccessfulProposalValidationRetry(getConversationAction(sessionId, actionId), successes),
  ));
  if (resolved.size === failureIds.length) return resolved;
  const laterProposals = listConversationActions(sessionId).filter(action => action.status === "succeeded" && action.tool_name === "dag_propose");
  for (const actionId of failureIds) {
    if (resolved.has(actionId)) continue;
    const failure = getConversationAction(sessionId, actionId);
    if (failure?.status === "failed" && failure.tool_name === "dag_propose" &&
      PROPOSAL_VALIDATION_FAILURE_CODES.has(failure.error_code || "") &&
      !failure.result?.dag_id && !failure.result?.proposal_id && laterProposals.some(success => hasValidatedPlanningSuccess(failure, success))) resolved.add(actionId);
  }
  return resolved;
}
