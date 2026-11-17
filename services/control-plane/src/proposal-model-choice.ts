import { normalizeModelRequirement } from "./provider-model-resolution.js";
import type { DagDefinitionNode, DagProposalAssignment, ModelRequirement } from "./types.js";

function routeOf(assignment: Pick<DagProposalAssignment, "provider" | "model" | "resolved_route"> | undefined): { provider: string | null; model: string | null } {
  return {
    provider: assignment?.provider ?? assignment?.resolved_route?.provider_connection_id ?? null,
    model: assignment?.model ?? assignment?.resolved_route?.model ?? null,
  };
}

/**
 * Model requirement a Review-plan edit should leave on a DAG node.
 *
 * The compiler reads `node.model_requirement ?? assignment.model_requirement`
 * and then rejects any assignment `model` that disagrees with it, so a model
 * the reviewer picks must be written onto the node or confirmation fails.
 *
 * Studio echoes every assignment's current route back on each save, so only a
 * route that differs from the stored one counts as a choice. Otherwise an
 * inherited node would be pinned to whatever it happened to resolve to.
 * Returns undefined when the node should stay as it is.
 */
export function modelRequirementForAssignmentEdit(input: {
  node: Pick<DagDefinitionNode, "model_requirement">;
  incoming: Pick<DagProposalAssignment, "provider" | "model">;
  previous?: Pick<DagProposalAssignment, "provider" | "model" | "resolved_route">;
}): ModelRequirement | undefined {
  const model = input.incoming.model?.trim() || null;
  if (!model) return undefined;
  const provider = input.incoming.provider?.trim() || null;
  const before = routeOf(input.previous);
  const unchanged = before.model === model && (provider === null || before.provider === provider);
  if (unchanged) return undefined;
  const current = input.node.model_requirement ?? null;
  // The node's needs (capabilities, context size) belong to the step, not to the
  // model it used to run on, so they carry over to the newly chosen model.
  return normalizeModelRequirement({
    mode: "exact",
    model,
    provider_connection_id: provider,
    required_capabilities: current?.required_capabilities ?? [],
    minimum_context_window: current?.minimum_context_window ?? null,
    minimum_output_tokens: current?.minimum_output_tokens ?? null,
    fallback: "forbid",
  }) ?? undefined;
}
