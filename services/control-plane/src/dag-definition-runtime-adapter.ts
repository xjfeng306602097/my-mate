import type { AgentDagNode, AgentDagRecord, DagDefinitionNode, DagDefinitionNodeKind } from "./types.js";

export interface RuntimeNodeDefinitionIdentity {
  definition_node_id: string;
  definition_node_kind: DagDefinitionNodeKind;
}

/**
 * The definition is the canonical design-time node. Runtime nodes may be
 * fanned out or receive a generated node id, so retain the source identity
 * explicitly instead of making consumers infer it from runtime metadata.
 */
export function applyRuntimeNodeDefinitionIdentity(
  runtimeNode: AgentDagNode,
  definitionNode: Pick<DagDefinitionNode, "node_id" | "kind">,
): void {
  const identity: RuntimeNodeDefinitionIdentity = {
    definition_node_id: definitionNode.node_id,
    definition_node_kind: definitionNode.kind,
  };
  runtimeNode.definition_node_id = identity.definition_node_id;
  runtimeNode.definition_node_kind = identity.definition_node_kind;
  runtimeNode.metadata = {
    ...runtimeNode.metadata,
    ...identity,
  };
}

export function runtimeNodeDefinitionIdentity(
  runtimeNode: Pick<AgentDagNode, "node_id" | "kind" | "metadata"> & Partial<Pick<AgentDagNode, "definition_node_id" | "definition_node_kind">>,
): RuntimeNodeDefinitionIdentity {
  const metadata = runtimeNode.metadata || {};
  const fanout = metadata.dynamic_fanout;
  const fanoutRecord = fanout && typeof fanout === "object" && !Array.isArray(fanout)
    ? fanout as Record<string, unknown>
    : null;
  const fanoutTemplateNodeIdValue = fanoutRecord?.template_node_id;
  const fanoutTemplateNodeId = typeof fanoutTemplateNodeIdValue === "string"
    ? fanoutTemplateNodeIdValue.trim()
    : "";
  const definitionNodeId = typeof runtimeNode.definition_node_id === "string" && runtimeNode.definition_node_id.trim()
    ? runtimeNode.definition_node_id.trim()
    : typeof metadata.definition_node_id === "string" && metadata.definition_node_id.trim()
      ? metadata.definition_node_id.trim()
      : fanoutTemplateNodeId
          ? fanoutTemplateNodeId
          : runtimeNode.node_id.replace(/__fanout_\d+$/u, "");
  const metadataKind = metadata.definition_node_kind;
  const definitionNodeKind = runtimeNode.definition_node_kind
    || (typeof metadataKind === "string" ? metadataKind as DagDefinitionNodeKind : runtimeNode.kind);
  return {
    definition_node_id: definitionNodeId,
    definition_node_kind: definitionNodeKind,
  };
}

export function runtimeNodeStatePath(dag: Pick<AgentDagRecord, "nodes">, statePath: string): string {
  const parts = statePath.trim().replace(/^\$\.?/u, "").split(".");
  if (!["nodes", "gates"].includes(parts[0] || "") || !parts[1] || dag.nodes.some(node => node.node_id === parts[1])) return statePath;
  const matches = dag.nodes.filter(node => runtimeNodeDefinitionIdentity(node).definition_node_id === parts[1]);
  if (matches.length !== 1) return statePath;
  parts[1] = matches[0]!.node_id;
  return parts.join(".");
}
