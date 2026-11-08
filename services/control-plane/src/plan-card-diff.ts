import type { SessionMessageRecord } from "./types.js";
import { isPlainObject } from "./utils.js";

type PlanCardComparable = {
  revision: number;
  template_id: string | null;
  compiled_nodes: Array<{
    node_id: string;
    name: string;
  }>;
  frontier: string[];
  warning_count: number;
};

type PlanCardRevisionDiff = {
  previous_revision: number | null;
  previous_template_id: string | null;
  template_changed: boolean;
  previous_node_count: number;
  node_count_delta: number;
  added_nodes: string[];
  removed_nodes: string[];
  previous_frontier_count: number;
  frontier_count_delta: number;
  previous_warning_count: number;
  warning_count_delta: number;
  summary_lines: string[];
};

function toNodeDiffLabel(node: { node_id: string; name: string }): string {
  if (node.name && node.node_id && node.name !== node.node_id) {
    return `${node.name} (${node.node_id})`;
  }
  return node.name || node.node_id;
}

function normalizePlanCardComparable(message: SessionMessageRecord): PlanCardComparable | null {
  if (message.kind !== "plan_card") {
    return null;
  }

  const revision = typeof message.content.revision === "number" ? message.content.revision : 0;
  const templateId =
    typeof message.content.template_id === "string" && message.content.template_id.trim()
      ? message.content.template_id.trim()
      : null;
  const candidatePlan = isPlainObject(message.content.candidate_plan)
    ? message.content.candidate_plan
    : null;
  const compiledNodes = Array.isArray(candidatePlan?.compiled_nodes)
    ? candidatePlan.compiled_nodes
    : [];
  const frontier = Array.isArray(candidatePlan?.frontier)
    ? candidatePlan.frontier.filter((item): item is string => typeof item === "string" && !!item.trim())
    : [];
  const validation = isPlainObject(message.content.validation) ? message.content.validation : null;
  const warnings = Array.isArray(validation?.warnings) ? validation.warnings : [];

  return {
    revision,
    template_id: templateId,
    compiled_nodes: compiledNodes
      .filter((node): node is Record<string, unknown> => isPlainObject(node))
      .map((node) => {
        const nodeId =
          typeof node.node_id === "string" && node.node_id.trim()
            ? node.node_id.trim()
            : typeof node.node_run_id === "string" && node.node_run_id.trim()
              ? node.node_run_id.trim()
              : typeof node.name === "string" && node.name.trim()
                ? node.name.trim()
                : "unknown-node";
        const name =
          typeof node.name === "string" && node.name.trim() ? node.name.trim() : nodeId;
        return {
          node_id: nodeId,
          name,
        };
      }),
    frontier,
    warning_count: warnings.length,
  };
}

export function buildPlanRevisionDiff(
  previousPlanCard: SessionMessageRecord | null,
  nextPlanCard: {
    template_id: string;
    candidate_plan: unknown;
    validation: unknown;
  },
): PlanCardRevisionDiff | null {
  if (!previousPlanCard) {
    return null;
  }

  const previous = normalizePlanCardComparable(previousPlanCard);
  if (!previous) {
    return null;
  }

  const nextComparable = normalizePlanCardComparable({
    message_id: "plan_diff_preview",
    session_id: previousPlanCard.session_id,
    role: "system",
    kind: "plan_card",
    content: {
      revision: previous.revision + 1,
      template_id: nextPlanCard.template_id,
      candidate_plan: nextPlanCard.candidate_plan,
      validation: nextPlanCard.validation,
    },
    created_at: previousPlanCard.created_at,
    linked_run_id: null,
    linked_node_run_id: null,
  });
  if (!nextComparable) {
    return null;
  }

  const previousNodeMap = new Map(previous.compiled_nodes.map((node) => [node.node_id, node]));
  const nextNodeMap = new Map(nextComparable.compiled_nodes.map((node) => [node.node_id, node]));

  const addedNodes = nextComparable.compiled_nodes
    .filter((node) => !previousNodeMap.has(node.node_id))
    .map(toNodeDiffLabel)
    .sort((left, right) => left.localeCompare(right));
  const removedNodes = previous.compiled_nodes
    .filter((node) => !nextNodeMap.has(node.node_id))
    .map(toNodeDiffLabel)
    .sort((left, right) => left.localeCompare(right));

  const previousNodeCount = previous.compiled_nodes.length;
  const nextNodeCount = nextComparable.compiled_nodes.length;
  const nodeCountDelta = nextNodeCount - previousNodeCount;
  const previousFrontierCount = previous.frontier.length;
  const nextFrontierCount = nextComparable.frontier.length;
  const frontierCountDelta = nextFrontierCount - previousFrontierCount;
  const previousWarningCount = previous.warning_count;
  const nextWarningCount = nextComparable.warning_count;
  const warningCountDelta = nextWarningCount - previousWarningCount;
  const templateChanged = previous.template_id !== nextComparable.template_id;

  const summaryLines: string[] = [];
  if (templateChanged) {
    summaryLines.push(
      `Template changed from ${previous.template_id || "none"} to ${nextComparable.template_id || "none"}.`,
    );
  }
  if (nodeCountDelta !== 0) {
    summaryLines.push(
      `Node count ${nodeCountDelta > 0 ? "increased" : "decreased"} by ${Math.abs(nodeCountDelta)}.`,
    );
  }
  if (addedNodes.length > 0) {
    summaryLines.push(`Added: ${addedNodes.slice(0, 3).join(", ")}${addedNodes.length > 3 ? ", ..." : ""}.`);
  }
  if (removedNodes.length > 0) {
    summaryLines.push(`Removed: ${removedNodes.slice(0, 3).join(", ")}${removedNodes.length > 3 ? ", ..." : ""}.`);
  }
  if (frontierCountDelta !== 0) {
    summaryLines.push(
      `Ready frontier ${frontierCountDelta > 0 ? "increased" : "decreased"} by ${Math.abs(frontierCountDelta)}.`,
    );
  }
  if (warningCountDelta !== 0) {
    summaryLines.push(
      `Validation warnings ${warningCountDelta > 0 ? "increased" : "decreased"} by ${Math.abs(warningCountDelta)}.`,
    );
  }
  if (summaryLines.length === 0) {
    summaryLines.push("No material planning changes detected.");
  }

  return {
    previous_revision: previous.revision || null,
    previous_template_id: previous.template_id,
    template_changed: templateChanged,
    previous_node_count: previousNodeCount,
    node_count_delta: nodeCountDelta,
    added_nodes: addedNodes,
    removed_nodes: removedNodes,
    previous_frontier_count: previousFrontierCount,
    frontier_count_delta: frontierCountDelta,
    previous_warning_count: previousWarningCount,
    warning_count_delta: warningCountDelta,
    summary_lines: summaryLines,
  };
}

