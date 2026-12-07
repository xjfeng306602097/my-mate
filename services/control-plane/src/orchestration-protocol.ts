import { randomUUID } from "node:crypto";
import { validateResearchDefinition } from "./research-findings.js";
import { isSuccessRoutingPort, isFailureRoutingPort } from "./runtime/edge-condition.js";
import { effectiveAgentTaskTools, explicitDagArtifactPaths, explicitRequiredWorkspaceInputs, inferExplicitWorkspaceFileDeliverables } from "./agent-task-file-contract.js";
import { textHarness } from "./agent-execution-route.js";
import { requiresConversationOnlyDelivery } from "./conversation-file-deliverable-intent.js";
import { optionalWorkspaceInputPaths } from "./workspace-path-guard.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  removeAgentDagDraft,
  saveAgentDag,
} from "./agent-orchestration-store.js";
import { createAgentBindingSnapshot, getAgentDefinition, getAgentVersion, listAgentRuns, normalizeAgentBindingSnapshot } from "./agent-runtime-store.js";
import { recordLegacyCompatibilityRead, recordLegacyCompatibilityReads } from "./legacy-compatibility-telemetry.js";
import type {
  AgentAutonomyMode,
  AgentBindingSnapshot,
  AgentDagCondition,
  AgentDagJoinPolicy,
  AgentDagLoopConfig,
  AgentDagReworkConfig,
  AgentDagStateMapping,
  AgentHumanGateConfig,
  AgentDagRecord,
  AgentRole,
  DagDefinition,
  DagDefinitionEdge,
  DagDefinitionNode,
  DagProposalAssignment,
  DagProposalRecord,
  ExecutionShape,
  MissionSpecContract,
  OrchestrationDecision,
  OrchestrationDecisionMode,
  WorkflowTemplateRecord,
} from "./types.js";
import { agentRolesCompatible } from "./agent-role-policy.js";
import { isPlainObject, nowIso } from "./utils.js";
import { assertContractValue, compileContractSchema, expectedContractArtifacts, normalizeContractSchema } from "./dag-state-contract.js";
import { buildPlannerNodeContract } from "./planner/node-contract.js";
import { reviewerOutputContract } from "./agent-reviewer-contract.js";
import { projectMissionInputs } from "./agent-task-context.js";
import {
  parseExplicitPermissionIntent,
  permissionRestrictionViolations,
  narrowToolsToExplicitPermissionIntent,
  type ExplicitPermissionIntent,
  type ExplicitPermissionRestriction,
} from "./permission-intent.js";
import {
  hasExplicitDagTopologyIntent,
  parseParallelJoinIntent,
  resolveExplicitDagIntentTopology,
} from "./dag-intent-topology.js";
import { applyRuntimeNodeDefinitionIdentity } from "./dag-definition-runtime-adapter.js";
import { resolveDelegationCapabilities } from "./delegation-capabilities.js";
import { normalizeModelRequirement, searchProviderModels } from "./provider-model-resolution.js";
import { explicitModelAgentGroups } from "./orchestration-signals.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { compareExecutionCosts, estimateDagCost, historicalExecutionUsageSamples } from "./agent-execution-cost.js";

const AGENT_ROLES = new Set<AgentRole>(["orchestrator", "supervisor", "worker", "reviewer", "specialist"]);
const AUTONOMY_MODES = new Set<AgentAutonomyMode>(["review_first", "assisted", "autopilot"]);
const LEGACY_TOOL_ALIASES: Record<string, string> = {
  read: "workspace_read_text",
  write: "workspace_apply_operations",
  shell: "workspace_run_command",
  list: "workspace_list",
  search: "workspace_search",
};

function normalizeToolName(value: string, context?: { workspaceId?: string | null; resourceId?: string | null }): string {
  const normalized = value.trim();
  const canonical = LEGACY_TOOL_ALIASES[normalized];
  if (canonical && context?.workspaceId) {
    recordLegacyCompatibilityRead({
      workspaceId: context.workspaceId,
      kind: "legacy_tool_alias_read",
      resourceId: context.resourceId,
      field: "dag_definition.nodes.allowed_tools",
    });
  }
  return canonical || normalized;
}

function confirmedExecutionObjective(node: DagDefinitionNode, missionObjective: string): string {
  const objective = node.objective.trim();
  const containsProposalControl = /(?:do not execute|do not start|wait for (?:the )?(?:user )?confirm|await (?:user )?confirm|proposal only|仅(?:创建|生成).{0,12}(?:proposal|提案|方案)|等待(?:用户)?确认|不要执行|暂不执行)/iu.test(objective);
  if (!containsProposalControl) return objective;
  return [
    `${node.name}: execute the confirmed business work now.`,
    missionObjective.trim(),
    "The Proposal confirmation has already been recorded by the Control Plane; do not create another Proposal or wait for confirmation.",
  ].filter(Boolean).join("\n\n");
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim()))]
    : [];
}

export const DAG_INTENT_CONFORMANCE_EVALUATOR_VERSION = "file-and-model-constraints-v10";

export interface ExplicitDagIntentConformance {
  required: boolean;
  status: "not_required" | "passed" | "failed";
  expected_node_count: number | null;
  actual_node_count: number;
  requested_agent_ids: string[];
  missing_agent_ids: string[];
  required_artifacts: string[];
  missing_artifacts: string[];
  permission_intent: ExplicitPermissionIntent;
  permission_violations: Array<{
    node_id: string;
    node_name: string;
    tools: string[];
    restrictions: ExplicitPermissionRestriction[];
  }>;
  gaps: string[];
  /** Shown on the plan for the reviewer; never blocks review (docs/146 U-04). */
  warnings: string[];
}

// Only an explicit assignment marker is contractual. Phrases such as
// "an Agent handles testing" must not become a requested Agent ID.
const DAG_INTENT_AGENT_ID_PATTERN = /\bagent[\s_-]*id\s*[=:]\s*([a-z0-9][a-z0-9._-]{2,})/giu;
const DAG_INTENT_RESERVED_AGENT_IDS = new Set([
  "agent",
  "agents",
  "and",
  "capability",
  "capabilities",
  "dag",
  "node",
  "nodes",
  "workflow",
]);

function explicitDagAgentIds(value: string): string[] {
  return [...new Set([...value.matchAll(DAG_INTENT_AGENT_ID_PATTERN)]
    .map((match) => String(match[1] || "").trim().replace(/[.,;:!?]+$/u, ""))
    .filter((agentId) => agentId && !DAG_INTENT_RESERVED_AGENT_IDS.has(agentId.toLowerCase()))
  )];
}

type ExplicitDagNodeExpectation = {
  count: number;
  scope: "total" | "executable";
  operator: "exact" | "minimum";
  source: "node_count" | "branch_count";
};

const DAG_COUNT_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
};

function dagCount(value: string | undefined): number | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (/^\d{1,2}$/u.test(normalized)) return Number(normalized);
  if (DAG_COUNT_WORDS[normalized]) return DAG_COUNT_WORDS[normalized];
  const chinese = normalized.match(/^十([一二三四五六七八九])$/u);
  if (chinese?.[1]) return 10 + (DAG_COUNT_WORDS[chinese[1]] || 0);
  return null;
}

function normalizeArtifactPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "").trim();
}

function declaredArtifactSatisfiesRequired(required: string, declared: string): boolean {
  const normalizedRequired = normalizeArtifactPath(required).toLowerCase();
  const normalizedDeclared = normalizeArtifactPath(declared).toLowerCase();
  if (normalizedRequired === normalizedDeclared) return true;
  return normalizedDeclared.endsWith(`/${normalizedRequired}`);
}

function numberedDagNodeKinds(value: string): string[] {
  return value.split(/\r?\n/u).flatMap((line) => {
    const match = line.match(/^\s*\d{1,2}[.\u3001)]\s+.+?\bkind\s*=\s*(agent_task|reviewer|human_gate|condition|reducer|loop|end)\b/iu);
    return match?.[1] ? [match[1].toLowerCase()] : [];
  });
}

function explicitDagNodeExpectation(value: string): ExplicitDagNodeExpectation | null {
  if (/\b(?:single[- ]node|one[- ]node)\b|单节点/iu.test(value)) {
    return { count: 1, scope: "executable", operator: "exact", source: "node_count" };
  }
  const numberedKinds = numberedDagNodeKinds(value);
  const includesExplicitEnd = numberedKinds.includes("end");
  const patterns: Array<{ pattern: RegExp; operator: "exact" | "minimum"; contextual?: boolean }> = [
    { pattern: /(?:恰好|正好|总共|共计|一共)\s*([一二两三四五六七八九十\d]{1,3})\s*个?\s*(?:可审批|可执行|工作)?\s*(?:(?:agent|worker)\s*)?节点/iu, operator: "exact" },
    { pattern: /(?:至少(?:包含|含|有)?|不少于|最少)\s*([一二两三四五六七八九十\d]{1,3})\s*个?\s*(?:清晰|明确)?\s*(?:agent\s*)?节点/iu, operator: "minimum" },
    { pattern: /\b(?:at\s+least|minimum(?:\s+of)?)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:distinct\s+)?(?:agent\s+)?nodes?\b/iu, operator: "minimum" },
    { pattern: /(?:以下|包含|使用|必须包含)\s*([一二两三四五六七八九十\d]{1,3})\s*个?\s*(?:(?:agent|worker)\s*)?节点/iu, operator: "exact" },
    { pattern: /(?<!读取|查看|获取)([一二两三四五六七八九十\d]{1,3})\s*个\s*(?:(?:agent|worker)\s*)?节点(?!\s*(?:(?:全部|均|都)\s*)?(?:完成|结束|执行完|成功|失败|返回|的(?:完整)?(?:成果|结果|输出)))/iu, operator: "exact", contextual: true },
    { pattern: /\b(?:exactly|with|containing)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:agent\s+)?nodes?\b/iu, operator: "exact" },
  ];
  const isStageReference = (match: RegExpMatchArray): boolean => {
    const start = match.index || 0;
    return /(?:这|那|上述|前述|其中|前|后|第)\s*$/u.test(value.slice(0, start)) ||
      /(?:节点|\bnodes?)$/iu.test(match[0]) && /^\s*(?:(?:可以|可|应该|应|需要|先|同时|全部|均|都|can|must|should|will|run|execute|in|are)\s*){0,4}(?:并行|并发|同时执行|\bparallel\b|\bconcurrent(?:ly)?\b)/iu.test(value.slice(start + match[0].length));
  };
  const isNegatedCount = (match: RegExpMatchArray): boolean => /(?:不(?:要|得|能|可)?|禁止|无需)\s*(?:再|额外|另外)?\s*(?:(?:新建|增加|创建|添加|包含|使用)\s*)?$|\b(?:do\s+not|don't|never)\s+(?:add|create|include|use)\s*$/iu
    .test(value.slice(Math.max(0, (match.index || 0) - 80), match.index || 0));
  for (const entry of patterns) {
    const match = [...value.matchAll(new RegExp(entry.pattern, "giu"))]
      .find(candidate => !isNegatedCount(candidate) && (!entry.contextual || !isStageReference(candidate)));
    const count = dagCount(match?.[1]);
    if (count !== null && Number.isInteger(count) && count > 0) {
      return {
        count: count!,
        // A plain node count historically means executable work. It becomes a
        // total-node contract only when the same explicit graph enumerates an
        // End node that the user intends to count.
        scope: /\bagent\b/iu.test(match?.[0] || "") || !includesExplicitEnd ? "executable" : "total",
        operator: entry.operator,
        source: "node_count",
      };
    }
  }
  const wordMatch = [...value.matchAll(/\b(?:all\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:(?:distinct|independent)\s+)?(?:agent\s+)?(?:nodes?|roles?|steps?|branches?|tasks?)\b/giu)]
    .find(candidate => !isStageReference(candidate) && !isNegatedCount(candidate));
  if (wordMatch?.[1]) {
    return {
      count: DAG_COUNT_WORDS[wordMatch[1].toLowerCase()] || 0,
      scope: /\b(?:agent|roles?|steps?)\b/iu.test(wordMatch[0]) || !includesExplicitEnd ? "executable" : "total",
      operator: "exact",
      source: /\bbranches?\b/iu.test(wordMatch[0]) ? "branch_count" : "node_count",
    };
  }
  if (numberedKinds.length > 0) {
    return { count: numberedKinds.filter((kind) => kind !== "end").length, scope: "executable", operator: "exact", source: "node_count" };
  }
  return null;
}

function explicitDagNodeCount(value: string): number | null {
  return explicitDagNodeExpectation(value)?.count || null;
}

export function inferExplicitDagNodeCount(value: string): number | null {
  const objective = String(value || "");
  const expectation = explicitDagNodeExpectation(objective);
  if (!expectation) return null;
  const parallelJoinIntent = parseParallelJoinIntent(objective);
  if (expectation.source === "branch_count" &&
    parallelJoinIntent.required && parallelJoinIntent.fan_out_kind === "independent_branches") {
    return null;
  }
  // When a prompt gives a total node count and also enumerates End nodes,
  // planner sizing must reserve only the executable portion.
  if (expectation.scope === "total") {
    const numberedKinds = numberedDagNodeKinds(objective);
    if (numberedKinds.length > 0) return numberedKinds.filter((kind) => kind !== "end").length;
  }
  return expectation.count;
}

export function inferExplicitDagConcurrency(value: string): number | null {
  const match = value.match(/(?:并发上限|最大并发(?:数)?|max(?:imum)?\s+concurrency)\s*[:：=]?\s*([一二两三四五六七八九十\d]+)/iu);
  const count = dagCount(match?.[1]);
  return count !== null && count >= 1 && count <= 32 ? count : null;
}

export function requiresExplicitDagIntentConformance(value: string): boolean {
  const objective = String(value || "");
  return explicitModelAgentGroups(objective).length > 0 || explicitDagNodeCount(objective) !== null ||
    explicitDagAgentIds(objective).length > 0 ||
    explicitDagArtifactPaths(objective).length > 0 ||
    parseExplicitPermissionIntent(objective).required ||
    parseParallelJoinIntent(objective).required ||
    hasExplicitDagTopologyIntent(objective);
}

/** Protect explicit user-authored DAG structure from silent planner compression. */
/** Workspace paths an earlier turn settled, frozen on the Proposal at creation. */
export function proposalSettledPaths(proposal: { metadata?: Record<string, unknown> | null }): string[] {
  const value = proposal.metadata?.intent_settled_paths;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function evaluateExplicitDagIntentConformance(input: {
  objective: string;
  definition: DagDefinition;
  /**
   * Workspace paths that earlier, already finished turns of the same Task
   * read or delivered. A follow-up Workflow must not be forced to re-read or
   * re-produce them unless its own request names them again.
   */
  settledPaths?: Iterable<string>;
}): ExplicitDagIntentConformance {
  const objective = String(input.objective || "");
  const settled = new Set([...(input.settledPaths || [])].map((value) => value.replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase()));
  const unsettled = (path: string) => !settled.has(path.replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase());
  const conversationOnly = requiresConversationOnlyDelivery(objective);
  const requiredInputs = explicitRequiredWorkspaceInputs(objective).filter(unsettled);
  const nodeExpectation = explicitDagNodeExpectation(objective);
  const requestedAgentIds = explicitDagAgentIds(objective);
  const requiredArtifacts = conversationOnly ? [] : [...new Set(objective.split(/[。！？;；\n]|\.(?=\s|$)/u).flatMap(clause => {
    // Referenced contracts and existing inputs are evidence to read, not
    // additional files that every plan must promise to recreate.
    if (/的(?:契约|规范)/u.test(clause) && !/写|保存|产出|生成|创建|导出|输出/u.test(clause)) return [];
    return /\b(?:read|existing|input|source|provided)\b|读取|阅读|参考|依据|根据|基于|按照|只读|已有|输入(?:文件|数据)|测试数据|原始(?:文件|数据)|禁止修改|现有(?:输入)?文件|当前\s*Workspace/iu.test(clause)
      ? inferExplicitWorkspaceFileDeliverables([clause])
      : explicitDagArtifactPaths(clause);
  }))].filter(unsettled);
  const permissionIntent = parseExplicitPermissionIntent(objective);
  const parallelJoinIntent = parseParallelJoinIntent(objective);
  const branchFanOutControlsCount = nodeExpectation?.source === "branch_count" &&
    parallelJoinIntent.required && parallelJoinIntent.fan_out_kind === "independent_branches";
  const expectedNodeCount = branchFanOutControlsCount ? null : nodeExpectation?.count ?? null;
  const actualNodeCount = input.definition.nodes.filter((node) => node.kind !== "end").length;
  const actualTotalNodeCount = input.definition.nodes.length;
  const actualByAgentId = new Map(input.definition.nodes.flatMap((node) => {
    const agentId = node.agent_selector?.agent_id?.trim();
    return agentId ? [[agentId.toLowerCase(), node] as const] : [];
  }));
  const missingAgentIds = requestedAgentIds.filter((agentId) => !actualByAgentId.has(agentId.toLowerCase()));
  const gaps: string[] = [];
  const proposedRequired = new Set(input.definition.nodes.flatMap((node) => optionalWorkspaceInputPaths(node.metadata.required_workspace_inputs)));
  for (const file of requiredInputs) {
    if (!proposedRequired.has(file)) gaps.push(`The user requires reading ${file}. Add it to required_workspace_inputs on its reading step.`);
  }
  for (const node of input.definition.nodes) {
    const requiredPaths = optionalWorkspaceInputPaths(node.metadata.required_workspace_inputs);
    for (const file of optionalWorkspaceInputPaths(node.metadata.optional_workspace_inputs)) {
      if (requiredPaths.includes(file) || requiredInputs.includes(file)) gaps.push(`Step ${node.node_id} lists required input ${file} as optional.`);
    }
    if (requiredPaths.length && (!node.agent_selector || (node.metadata.allowed_tools_explicit !== false && !node.allowed_tools.includes("workspace_read_text")))) {
      gaps.push(`Step ${node.node_id} needs workspace_read_text to verify its required workspace inputs.`);
    }
    if (conversationOnly && (expectedContractArtifacts(node.output_contract).length || node.output_contract.required_download_extension || node.output_contract.required_source_inclusions)) {
      gaps.push(`Step ${node.node_id} adds a file deliverable, but the user requested the final result in the conversation only. Remove the file contract.`);
    }
  }
  const actualCountForExpectation = nodeExpectation?.scope === "total" ? actualTotalNodeCount : actualNodeCount;
  const nodeCountFailed = expectedNodeCount !== null && (
    nodeExpectation?.operator === "minimum"
      ? actualCountForExpectation < expectedNodeCount
      : actualCountForExpectation !== expectedNodeCount
  );
  if (nodeCountFailed) {
    const scopeLabel = nodeExpectation?.scope === "total" ? "total" : "executable";
    const countLabel = nodeExpectation?.operator === "minimum" ? `at least ${expectedNodeCount}` : String(expectedNodeCount);
    gaps.push(`Expected ${countLabel} ${scopeLabel} nodes from the user brief, but the Proposal contains ${actualCountForExpectation}.`);
  }
  for (const agentId of missingAgentIds) {
    gaps.push(`Required Agent ${agentId} is missing from the Proposal.`);
  }
  const declaredArtifacts = input.definition.nodes.flatMap((node) => expectedContractArtifacts(node.output_contract));
  const missingArtifacts = requiredArtifacts.filter((artifact) => !declaredArtifacts.some((declared) =>
    declaredArtifactSatisfiesRequired(artifact, declared)
  ));
  for (const artifact of missingArtifacts) {
    gaps.push(`Required deliverable ${artifact} is missing from every node output contract. Declare it on the producing node as output_contract.expected_artifacts: ${JSON.stringify([artifact])}; output_name or a filename property is not an artifact declaration.`);
  }
  const permissionViolations = input.definition.nodes.flatMap((node) => {
    const tools = node.allowed_tools.filter((tool) => permissionRestrictionViolations(tool, permissionIntent).length > 0);
    if (tools.length === 0) return [];
    const restrictions = [...new Set(tools.flatMap((tool) => permissionRestrictionViolations(tool, permissionIntent)))];
    gaps.push(`Node ${node.node_id} requests tools forbidden by the user brief: ${tools.join(", ")}.`);
    return [{
      node_id: node.node_id,
      node_name: node.name,
      tools,
      restrictions,
    }];
  });
  const explicitTopology = resolveExplicitDagIntentTopology(objective, input.definition.nodes
    .map((node) => ({
      node_id: node.node_id,
      name: node.name,
      role: String(node.metadata.planner_node_role || node.metadata.required_role || ""),
      agent_id: node.agent_selector?.agent_id || null,
    })));
  gaps.push(...explicitTopology.gaps);
  // A topology sentence the parser could not read stays a note for the
  // reviewer only while the plan has the kind of structure the sentence names;
  // "run X and Y in parallel" against a plan without any parallel steps is
  // still a real gap (docs/146 U-04).
  const warnings: string[] = [];
  const executableNodes = input.definition.nodes.filter((node) => node.kind !== "end");
  const upstreamByNode = new Map(executableNodes.map((node) => [node.node_id, new Set(node.depends_on)]));
  for (const edge of input.definition.edges) upstreamByNode.get(edge.to_node_id)?.add(edge.from_node_id);
  const ancestors = (nodeId: string): Set<string> => {
    const seen = new Set<string>();
    const pending = [...(upstreamByNode.get(nodeId) || [])];
    while (pending.length) {
      const next = pending.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(upstreamByNode.get(next) || []));
    }
    return seen;
  };
  const ancestorSets = new Map(executableNodes.map((node) => [node.node_id, ancestors(node.node_id)]));
  for (const group of explicitModelAgentGroups(objective)) {
    const models = new Set([group.model, ...searchProviderModels({ workspaceId: getActiveWorkspaceId() || "default", query: group.model, matchMode: "exact_or_alias" }).candidates.map((candidate) => candidate.model)]);
    const matching = executableNodes.filter((node) => node.model_requirement?.mode === "exact" && models.has(node.model_requirement.model || "")
      && (!group.review || /评审|评分|review|judg|scor/iu.test(`${node.name}\n${node.objective}`)));
    const independent = matching.filter((left) => !matching.some((right) => left !== right && ancestorSets.get(left.node_id)?.has(right.node_id)));
    if (independent.length < group.count) gaps.push(`Expected ${group.count} independent ${group.model} Agent nodes${group.review ? " for the review panel" : ""}, but found ${independent.length}. One node simulating several viewpoints does not satisfy an Agent count. Declare exact model_requirement on every member.`);
    if (group.review && independent.some((node) => node.depends_on.length === 0 && !(upstreamByNode.get(node.node_id)?.size))) {
      gaps.push(`Each ${group.model} review panel member must depend on the research results.`);
    }
    if (group.review) {
      const researchRoots = executableNodes.filter((node) => !(upstreamByNode.get(node.node_id)?.size)
        && /调研|研究|\bresearch\b/iu.test(`${node.name}\n${node.objective}`));
      for (const member of independent) {
        const missing = researchRoots.filter((source) => !ancestorSets.get(member.node_id)?.has(source.node_id));
        if (missing.length) gaps.push(`Review panel member ${member.node_id} must receive all research results; missing upstream nodes: ${missing.map((node) => node.node_id).join(", ")}.`);
      }
    }
  }
  const hasParallelSteps = executableNodes.some((left, index) => executableNodes.slice(index + 1).some((right) =>
    !ancestorSets.get(left.node_id)?.has(right.node_id) && !ancestorSets.get(right.node_id)?.has(left.node_id)
  ));
  const hasDependentSteps = [...upstreamByNode.values()].some((upstream) => upstream.size > 0);
  const unreadPrefix = "Unsupported explicit topology statement: ";
  for (const warning of explicitTopology.warnings) {
    const statement = warning.startsWith(unreadPrefix) ? warning.slice(unreadPrefix.length) : warning;
    const asksParallel = /\bin\s+parallel\b|\bconcurrently\b|\u5e76\u884c|\u540c\u65f6\u6267\u884c/iu.test(statement);
    const asksDependency = /\bdepends?\s+on\b|\u4f9d\u8d56/iu.test(statement);
    if (asksParallel && !hasParallelSteps) {
      gaps.push(`The request asks for parallel work ("${statement}"), but the Proposal has no steps that run in parallel.`);
    } else if (asksDependency && !asksParallel && !hasDependentSteps) {
      gaps.push(`The request describes dependent steps ("${statement}"), but the Proposal has no dependencies.`);
    } else {
      warnings.push(warning);
    }
  }
  const actualEdges = new Set([
    ...input.definition.edges.map((edge) => `${edge.from_node_id}->${edge.to_node_id}`),
    ...input.definition.nodes.flatMap((node) => node.depends_on.map((dependency) => `${dependency}->${node.node_id}`)),
  ]);
  for (const edge of explicitTopology.edges) {
    if (!actualEdges.has(`${edge.from_node_id}->${edge.to_node_id}`)) {
      gaps.push(`Explicit dependency ${edge.from_node_id} -> ${edge.to_node_id} is missing from the Proposal.`);
    }
  }
  for (const item of explicitTopology.exclusive_dependencies) {
    const unexpected = [...(upstreamByNode.get(item.node_id) || [])].filter(id => !item.depends_on.includes(id));
    if (unexpected.length) gaps.push(`Step ${item.node_id} must depend only on ${item.depends_on.join(", ")}. Remove direct dependencies on ${unexpected.join(", ")}.`);
  }
  for (const [left, right] of explicitTopology.parallel_pairs) {
    if (ancestorSets.get(left)?.has(right) || ancestorSets.get(right)?.has(left)) {
      gaps.push(`Nodes ${left} and ${right} must remain parallel in the Proposal.`);
    }
  }

  if (parallelJoinIntent.required && parallelJoinIntent.parallel_agent_count !== null) {
    const incomingByNode = new Map<string, Set<string>>();
    for (const node of input.definition.nodes) {
      incomingByNode.set(node.node_id, new Set(node.depends_on));
    }
    for (const edge of input.definition.edges) {
      const incoming = incomingByNode.get(edge.to_node_id) || new Set<string>();
      incoming.add(edge.from_node_id);
      incomingByNode.set(edge.to_node_id, incoming);
    }
    const executableNodes = input.definition.nodes.filter((node) =>
      node.kind !== "end" && node.kind !== "human_gate" && node.kind !== "condition"
    );
    const siblingRoots = executableNodes.filter((node) => (incomingByNode.get(node.node_id)?.size || 0) === 0);
    const synthesisPattern = /\b(?:synthesi[sz]e|synthesis|comparison|summary|combined|final\s+report)\b|汇总|合并|综合|对比|最终报告/iu;
    const synthesisNodes = executableNodes.filter((node) =>
      node.kind === "combine" || synthesisPattern.test(`${node.name}\n${node.objective}`)
    );
    const requiredRootCount = parallelJoinIntent.parallel_agent_count;
    const validSynthesis = synthesisNodes.find((node) => {
      const dependencies = incomingByNode.get(node.node_id) || new Set<string>();
      const joinedRoots = siblingRoots.filter((root) => dependencies.has(root.node_id));
      return node.join_policy === "all" && joinedRoots.length >= requiredRootCount;
    });
    if (siblingRoots.length < requiredRootCount || !validSynthesis) {
      gaps.push(
        `Expected ${requiredRootCount} parallel sibling root nodes followed by one all-join synthesis node, but the Proposal does not preserve that structure.`,
      );
    }
  }

  const numberedRequirements = objective.split(/\r?\n/u).flatMap((line) => {
    const match = line.match(/^\s*(\d{1,2})[.\u3001)]\s*(.+)$/u);
    if (!match) return [];
    const agentId = explicitDagAgentIds(match[2] || "")[0] || null;
    return agentId ? [{ ordinal: Number(match[1]), text: match[2] || "", agentId }] : [];
  });
  const requirementByOrdinal = new Map(numberedRequirements.map((item) => [item.ordinal, item]));
  for (const requirement of numberedRequirements) {
    const node = actualByAgentId.get(requirement.agentId.toLowerCase());
    if (!node) continue;
    const explicitRole = requirement.text.match(/\brole\s*=\s*(orchestrator|supervisor|worker|reviewer|specialist)\b/iu)?.[1]?.toLowerCase() as AgentRole | undefined;
    if (explicitRole && node.agent_selector?.role !== explicitRole) {
      gaps.push(`Agent ${requirement.agentId} must preserve role=${explicitRole}, but the Proposal uses ${node.agent_selector?.role || "no explicit role"}.`);
    }
    if (/\u65e0\u524d\u7f6e\u4f9d\u8d56|no\s+(?:prerequisite|upstream|prior)\s+dependenc/iu.test(requirement.text) && node.depends_on.length > 0) {
      gaps.push(`Agent ${requirement.agentId} must have no prerequisites, but depends on ${node.depends_on.join(", ")}.`);
    }
    const dependencyMatch = requirement.text.match(/(?:\u540c\u65f6)?\u4f9d\u8d56\u8282\u70b9\s*(\d{1,2})(?:\s*(?:\u548c|,|\u3001)\s*(\d{1,2}))?/u)
      || requirement.text.match(/depends?\s+on\s+nodes?\s*(\d{1,2})(?:\s*(?:and|,)\s*(\d{1,2}))?/iu);
    for (const dependencyOrdinal of [dependencyMatch?.[1], dependencyMatch?.[2]].filter(Boolean).map(Number)) {
      const dependencyRequirement = requirementByOrdinal.get(dependencyOrdinal);
      const dependencyNode = dependencyRequirement ? actualByAgentId.get(dependencyRequirement.agentId.toLowerCase()) : null;
      if (!dependencyNode) {
        gaps.push(`Dependency node ${dependencyOrdinal} referenced by Agent ${requirement.agentId} cannot be matched to an explicit Agent.`);
      } else if (!node.depends_on.includes(dependencyNode.node_id)) {
        gaps.push(`Agent ${requirement.agentId} must depend on Agent ${dependencyRequirement?.agentId}.`);
      }
    }
    const parallelMatch = requirement.text.match(/\u4e0e\u8282\u70b9\s*(\d{1,2})\s*\u5e76\u884c/u)
      || requirement.text.match(/parallel\s+with\s+node\s*(\d{1,2})/iu);
    const parallelRequirement = parallelMatch ? requirementByOrdinal.get(Number(parallelMatch[1])) : null;
    const parallelNode = parallelRequirement ? actualByAgentId.get(parallelRequirement.agentId.toLowerCase()) : null;
    if (parallelMatch && (!parallelNode || node.depends_on.includes(parallelNode.node_id) || parallelNode.depends_on.includes(node.node_id))) {
      gaps.push(`Agent ${requirement.agentId} must remain parallel with explicit node ${parallelMatch[1]}.`);
    }
  }

  const required = conversationOnly || requiredInputs.length > 0 || proposedRequired.size > 0 || requiresExplicitDagIntentConformance(objective);
  return {
    required,
    status: !required ? "not_required" : gaps.length ? "failed" : "passed",
    expected_node_count: expectedNodeCount,
    actual_node_count: actualNodeCount,
    requested_agent_ids: requestedAgentIds,
    missing_agent_ids: missingAgentIds,
    required_artifacts: requiredArtifacts,
    missing_artifacts: missingArtifacts,
    permission_intent: permissionIntent,
    permission_violations: permissionViolations,
    gaps: [...new Set(gaps)],
    warnings: [...new Set(warnings)],
  };
}

function record(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

const OMIT_INITIAL_STATE_VALUE = Symbol("omit-initial-state-value");

function normalizeInitialStateContainers(value: unknown, schema: unknown): unknown {
  if (!isPlainObject(schema)) return value;
  const declaredTypes = typeof schema.type === "string"
    ? [schema.type]
    : Array.isArray(schema.type)
      ? schema.type.filter((item): item is string => typeof item === "string")
      : [];
  if (value === null) {
    if (declaredTypes.includes("null")) return null;
    if (declaredTypes.includes("object")) return {};
    if (declaredTypes.includes("array")) return [];
    // A model may use null as a future scalar output placeholder. Omitting it
    // preserves the partial initial-state contract without inventing a value.
    return declaredTypes.length ? OMIT_INITIAL_STATE_VALUE : null;
  }
  if (isPlainObject(value)) {
    // State schemas emitted by model tools may use the compact
    // `{ field: { type: ... } }` form without a root `type/properties` pair.
    // Treat that shape as an object map so null placeholders are hydrated at
    // every declared object boundary before runtime contract validation.
    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : declaredTypes.length === 0
        ? schema
        : {};
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      const normalized = normalizeInitialStateContainers(child, properties[key]);
      return normalized === OMIT_INITIAL_STATE_VALUE ? [] : [[key, normalized]];
    }));
  }
  if (Array.isArray(value) && isPlainObject(schema.items)) {
    return value.map((item) => {
      const normalized = normalizeInitialStateContainers(item, schema.items);
      return normalized === OMIT_INITIAL_STATE_VALUE ? item : normalized;
    });
  }
  return value;
}

function normalizedStateReference(value: string): string {
  return value.trim().replace(/^\$\.?/u, "").replace(/^state\./u, "");
}

function normalizedNodeInputContract(value: unknown, stateInputValue: unknown): Record<string, unknown> {
  const contract = record(value);
  if ("type" in contract || "$schema" in contract || "$ref" in contract || "properties" in contract) return contract;
  const stateInput = Object.fromEntries(
    Object.entries(record(stateInputValue)).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  return Object.fromEntries(Object.entries(contract).map(([name, field]) => {
    if (!isPlainObject(field) || Object.keys(field).some((key) => key !== "source") || typeof field.source !== "string") {
      return [name, field];
    }
    const mappedPath = stateInput[name];
    return mappedPath && normalizedStateReference(field.source) === normalizedStateReference(mappedPath)
      ? [name, {}]
      : [name, field];
  }));
}

function retryPolicy(value: unknown) {
  const candidate = record(value);
  return {
    max_attempts: Number.isInteger(candidate.max_attempts) && Number(candidate.max_attempts) > 0
      ? Math.min(10, Number(candidate.max_attempts))
      : 1,
    backoff_seconds: Number.isInteger(candidate.backoff_seconds) && Number(candidate.backoff_seconds) >= 0
      ? Math.min(300, Number(candidate.backoff_seconds))
      : 0,
  };
}

function parseContract(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value;
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return isPlainObject(parsed) ? parsed : { description: value.trim() };
  } catch {
    return { description: value.trim() };
  }
}

function nodeKind(value: unknown, role: AgentRole | null): DagDefinitionNode["kind"] {
  if (value === "end" || value === "start") return "end";
  if (value === "approval" || value === "human_input") return "human_gate";
  if (value === "condition") return "condition";
  if (value === "fanout" || value === "foreach" || value === "loop") return value === "fanout" ? "fanout" : "foreach";
  if (value === "branch") return "branch";
  if (value === "reducer" || value === "join") return value === "reducer" ? "combine" : "join";
  if (value === "repeat_until" || value === "review_loop" || value === "wait" || value === "subworkflow") return value;
  if (role === "reviewer") return "reviewer";
  return "agent_task";
}

function loopConfig(value: unknown, kind: DagDefinitionNode["kind"]): AgentDagLoopConfig | null {
  if (kind !== "repeat_until" && kind !== "review_loop") return null;
  const item = record(value);
  const until = condition(item.until);
  if (!until) return null;
  return {
    mode: kind,
    until,
    max_iterations: Number(item.max_iterations),
    max_tokens: Number(item.max_tokens),
    max_cost_usd: Number(item.max_cost_usd),
    max_runtime_seconds: Number(item.max_runtime_seconds),
    max_tool_rounds: Number(item.max_tool_rounds),
    concurrency: Number(item.concurrency),
    no_progress_limit: Number(item.no_progress_limit),
    repeated_tool_call_limit: Number(item.repeated_tool_call_limit),
    side_effect_policy: item.side_effect_policy === "require_idempotency" ? "require_idempotency" : "require_idempotency",
    on_limit: item.on_limit === "human_gate" ? "human_gate" : "human_gate",
  };
}

function reworkConfig(value: unknown): AgentDagReworkConfig | null {
  if (value == null) return null;
  const item = record(value);
  const when = condition(item.when);
  if (!when || !Array.isArray(item.allowed_target_node_ids) || item.allowed_target_node_ids.some((target) => typeof target !== "string" || !target.trim())
    || typeof item.return_to_node_id !== "string" || !item.return_to_node_id.trim()
    || !(item.target_node_ids_path == null || typeof item.target_node_ids_path === "string" && item.target_node_ids_path.trim())
    || !Number.isInteger(item.max_rounds) || Number(item.max_rounds) < 1 || Number(item.max_rounds) > 100) {
    throw Object.assign(new Error("A rework policy requires a condition, allowed targets, return node and bounded rounds."), { code: "dag_definition_rework_invalid" });
  }
  return { when, allowed_target_node_ids: [...new Set(item.allowed_target_node_ids as string[])],
    target_node_ids_path: typeof item.target_node_ids_path === "string" ? item.target_node_ids_path.trim() : null,
    return_to_node_id: item.return_to_node_id.trim(), max_rounds: Number(item.max_rounds) };
}

function role(value: unknown): AgentRole | null {
  return typeof value === "string" && AGENT_ROLES.has(value as AgentRole) ? value as AgentRole : null;
}

function autonomy(value: unknown): AgentAutonomyMode {
  return typeof value === "string" && AUTONOMY_MODES.has(value as AgentAutonomyMode)
    ? value as AgentAutonomyMode
    : "assisted";
}

function joinPolicy(value: unknown): AgentDagJoinPolicy {
  return value === "any" || value === "quorum" ? value : "all";
}

function condition(value: unknown): AgentDagCondition | null {
  const item = record(value);
  const operator = item.operator;
  if (typeof item.path !== "string" || !item.path.trim()) return null;
  if (!['exists', 'truthy', 'equals', 'not_equals', 'contains'].includes(String(operator))) return null;
  return { path: item.path.trim(), operator: operator as AgentDagCondition["operator"], ...(Object.hasOwn(item, "value") ? { value: item.value } : {}) };
}

function edgeCondition(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) && Object.keys(value).length ? value : null;
}

function stateMappings(value: unknown): AgentDagStateMapping[] {
  return Array.isArray(value) ? value.filter(isPlainObject).flatMap((item) => {
    const sourcePath = typeof item.source_path === "string" ? item.source_path.trim() : "";
    const targetPath = typeof item.target_path === "string" ? item.target_path.trim() : "";
    if (!sourcePath || !targetPath) return [];
    const reducer = item.reducer === "merge" || item.reducer === "append" ? item.reducer : "replace";
    return [{ source_path: sourcePath, target_path: targetPath, reducer }];
  }) : [];
}

function humanGate(value: unknown, objective: string): AgentHumanGateConfig | null {
  const item = record(value);
  if (!Object.keys(item).length) return null;
  return {
    gate_type: item.gate_type === "input" ? "input" : "approval",
    prompt: typeof item.prompt === "string" && item.prompt.trim() ? item.prompt.trim().slice(0, 4_000) : objective,
    input_schema: record(item.input_schema),
    auto_resume: item.auto_resume !== false,
    editable_paths: Array.isArray(item.editable_paths)
      ? item.editable_paths.filter((path): path is string => typeof path === "string" && path.trim().length > 0).map((path) => path.trim()).slice(0, 100)
      : [],
  };
}

export function createOrchestrationDecision(input: {
  missionSpec: MissionSpecContract | null;
  mode: OrchestrationDecisionMode;
  selectedTemplateId?: string | null;
  requiredCapabilities?: string[];
  reason?: string;
  requiresDag?: boolean;
  riskLevel?: OrchestrationDecision["risk_level"];
  approvalRequired?: boolean;
  evidence?: OrchestrationDecision["evidence"];
  turnExecutionShape?: ExecutionShape;
}): OrchestrationDecision {
  return {
    schema_version: 1,
    decision_id: `orch_decision_${randomUUID()}`,
    mission_spec_id: input.missionSpec?.specId || null,
    mode: input.mode,
    requires_dag: input.requiresDag !== false,
    ...(input.turnExecutionShape ? { turn_execution_shape: input.turnExecutionShape } : {}),
    reason: input.reason?.trim() || "The task requires explicit orchestration before execution.",
    selected_template_id: input.selectedTemplateId?.trim() || null,
    required_capabilities: strings(input.requiredCapabilities),
    risk_level: input.riskLevel || "medium",
    approval_required: input.approvalRequired !== false,
    ...(input.evidence ? { policy_version: "orchestration-policy-v1", evidence: input.evidence } : {}),
    created_at: nowIso(),
  };
}

export function dagDefinitionFromPlannerDraft(input: {
  plannerDraft: Record<string, unknown>;
  assignments: DagProposalAssignment[];
  missionSpec: MissionSpecContract | null;
  sourceKind: "template" | "model";
  templateId?: string | null;
  sourceMessageId?: string | null;
  workspaceId?: string | null;
  title: string;
  objective: string;
}): DagDefinition {
  const draftTemplate = record(input.plannerDraft.draft_template);
  const rawNodes = Array.isArray(draftTemplate.nodes) ? draftTemplate.nodes.filter(isPlainObject) : [];
  const rawEdges = Array.isArray(draftTemplate.edges) ? draftTemplate.edges.filter(isPlainObject) : [];
  const assignments = new Map(input.assignments.map((item) => [item.node_id, item]));
  const retainedIds = new Set(rawNodes.map((item) => String(item.id || "").trim()).filter(Boolean));
  const dependencies = new Map<string, string[]>();
  for (const edge of rawEdges) {
    const from = String(edge.from || "").trim();
    const to = String(edge.to || "").trim();
    if (!from || !to || !retainedIds.has(from) || !retainedIds.has(to)) continue;
    dependencies.set(to, [...(dependencies.get(to) || []), from]);
  }
  const edges = rawEdges.flatMap((edge, index): DagDefinitionEdge[] => {
    const from = String(edge.from || "").trim();
    const to = String(edge.to || "").trim();
    if (!from || !to || !retainedIds.has(from) || !retainedIds.has(to) || from === to) return [];
    return [{
      edge_id: String(edge.edge_id || edge.id || `edge_${index + 1}_${from}_${to}`).trim(),
      from_node_id: from,
      from_port: String(edge.from_port || "success").trim().toLowerCase(),
      to_node_id: to,
      to_port: String(edge.to_port || "input").trim().toLowerCase(),
      condition: edgeCondition(edge.condition),
      label: typeof edge.label === "string" && edge.label.trim() ? edge.label.trim().slice(0, 160) : null,
      priority: Number.isInteger(edge.priority) ? Number(edge.priority) : index,
      metadata: record(edge.metadata),
    }];
  });
  const nodes = rawNodes.map((item, index): DagDefinitionNode => {
    const nodeId = String(item.id || "").trim();
    const assignment = assignments.get(nodeId);
    const config = record(item.config);
    const declaredReviewer = input.sourceKind === "template" && item.type === "agent_task" && config.agent_role === "reviewer";
    const selectedRole = (declaredReviewer ? "reviewer" : null)
      || role(record(item.agent_binding_snapshot).agent_role)
      || role(assignment?.metadata?.agent_role)
      || (assignment?.metadata?.node_type === "reviewer" ? "reviewer" : null);
    const agentId = assignment?.agent_id
      || (typeof item.agent_id === "string" ? item.agent_id : null)
      || (typeof item.agent_profile === "string" ? item.agent_profile : null);
    const kind = nodeKind(item.type, selectedRole);
    const nodeName = String(item.name || nodeId || "DAG node").trim().slice(0, 160);
    const plannerContract = buildPlannerNodeContract({
      requiredRole: String(
        config.planner_node_role ||
        assignment?.metadata?.required_role ||
        assignment?.metadata?.semantic_role ||
        "",
      ),
      domains: strings(assignment?.metadata?.capability_tags),
      nodeName,
      agentName: agentId,
      missionObjective: input.objective,
      index,
    });
    const configuredObjective = String(config.objective || config.instruction || config.prompt || "").trim();
    const generatedObjective = input.sourceKind === "model"
      ? plannerContract.objective
      : `${input.objective}\n\nComplete stage: ${nodeName}.`;
    const objective = (configuredObjective || (
      kind === "end" ? `Close the workflow after all required predecessor stages complete.`
        : kind === "human_gate" ? `Pause after ${nodeName} and request the configured human decision.`
          : kind === "condition" ? `Evaluate the configured condition for ${nodeName}.`
            : generatedObjective
    )).slice(0, 32_000);
    const agentWork = kind === "agent_task" || kind === "reviewer" || kind === "repeat_until" || kind === "review_loop" || kind === "subworkflow";
    const synthesizeContract = agentWork && input.sourceKind === "model";
    const configuredInputContract = parseContract(assignment?.input_context || config.input_contract);
    const configuredOutputContract = parseContract(assignment?.output_contract || config.output_contract);
    const assignmentToolsExplicit = assignment?.metadata?.allowed_tools_explicit === true
      || (input.sourceKind !== "template" && Array.isArray(assignment?.allowed_tools));
    const configToolsExplicit = Object.prototype.hasOwnProperty.call(config, "allowed_tools");
    const allowedToolsExplicit = assignmentToolsExplicit || configToolsExplicit;
    const configuredTools = assignmentToolsExplicit
      ? assignment?.allowed_tools || []
      : strings(config.allowed_tools);
    return {
      node_id: nodeId,
      ...(assignment?.model_requirement || assignment?.model || item.model_requirement || config.model_requirement
        ? { model_requirement: normalizeModelRequirement(assignment?.model_requirement || item.model_requirement || config.model_requirement, assignment?.model) }
        : {}),
      name: nodeName,
      kind,
      objective,
      agent_selector: kind === "agent_task" || kind === "reviewer" || kind === "repeat_until" || kind === "review_loop" || kind === "subworkflow" ? {
        agent_id: agentId?.trim() || null,
        agent_version: Number.isInteger(item.agent_version) ? Number(item.agent_version) : null,
        role: selectedRole,
        capability_tags: [...new Set([
          ...strings(assignment?.metadata?.capability_tags),
          String(config.planner_node_role || assignment?.metadata?.required_role || "").trim(),
        ].filter(Boolean))],
      } : null,
      depends_on: strings(dependencies.get(nodeId)),
      join_policy: joinPolicy(config.join_policy),
      join_quorum: Number.isInteger(config.join_quorum) && Number(config.join_quorum) > 0 ? Number(config.join_quorum) : null,
      condition: condition(config.condition),
      state_input: Object.fromEntries(Object.entries(record(config.state_input)).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      state_output: stateMappings(config.state_output),
      human_gate: kind === "human_gate" ? humanGate(config.human_gate || config, objective) : null,
      loop: loopConfig(config.loop || config, kind),
      rework: reworkConfig(config.rework),
      retry_policy: retryPolicy(item.retry_policy),
      allowed_tools: narrowToolsToExplicitPermissionIntent(
        input.objective,
        configuredTools.map((tool) => normalizeToolName(tool, {
          workspaceId: input.workspaceId,
          resourceId: nodeId,
        })),
      ),
      allowed_skills: assignment?.allowed_skills || strings(item.allowed_skills),
      input_contract: Object.keys(configuredInputContract).length || !synthesizeContract ? configuredInputContract : plannerContract.input_contract,
      output_contract: Object.keys(configuredOutputContract).length || !synthesizeContract ? configuredOutputContract : plannerContract.output_contract,
      acceptance_criteria: strings(config.acceptance_criteria).length || !synthesizeContract || Boolean(configuredObjective)
        ? strings(config.acceptance_criteria)
        : plannerContract.acceptance_criteria,
      verification_steps: strings(config.verification_steps).length || !synthesizeContract || Boolean(configuredObjective)
        ? strings(config.verification_steps)
        : plannerContract.verification_steps,
      autonomy_mode: autonomy(config.autonomy_mode),
      max_tool_rounds: Number.isInteger(config.max_tool_rounds) ? Number(config.max_tool_rounds) : null,
      max_runtime_seconds: Number.isInteger(item.timeout_seconds) ? Number(item.timeout_seconds) : null,
      reviewer_node_id: typeof config.reviewer_node_id === "string" ? config.reviewer_node_id : null,
      metadata: {
        ...record(assignment?.metadata),
        allowed_tools_explicit: allowedToolsExplicit,
        planner_node_role: config.planner_node_role || plannerContract.role,
        required_role: String(config.planner_node_role || assignment?.metadata?.required_role || "").trim() || undefined,
        workflow_node_type: item.type || null,
        workflow_config: config,
      },
    };
  });
  return normalizeDagDefinition({
    schema_version: 1,
    definition_id: `dag_definition_${randomUUID()}`,
    revision: 1,
    source: { kind: input.sourceKind, template_id: input.templateId?.trim() || null, message_id: input.sourceMessageId?.trim() || null },
    title: input.title,
    objective: input.objective,
    nodes,
    edges,
    state_schema: record(draftTemplate.state_schema),
    initial_state: record(draftTemplate.initial_state),
    policy: record(draftTemplate.policy) as DagDefinition["policy"],
    metadata: { mission_spec_id: input.missionSpec?.specId || null },
    created_at: nowIso(),
  }, { allowUnassignedAgentSelectors: true });
}

/** Normalize a legacy WorkflowTemplate into the same canonical proposal input used by model/manual DAGs. */
export function dagDefinitionFromWorkflowTemplate(input: {
  template: WorkflowTemplateRecord;
  missionSpec?: MissionSpecContract | null;
  objective?: string;
  sourceMessageId?: string | null;
  assignments?: DagProposalAssignment[];
}): DagDefinition {
  const template = input.template;
  const templateNodes = new Map(template.nodes.map((node) => [node.id, node]));
  const assignments = (input.assignments || template.nodes.map((node) => {
    const agentId = node.agent_id || node.agent_profile || null;
    const definition = agentId ? getAgentDefinition(agentId, template.workspace_scope) : null;
    const versionNumber = node.agent_version || definition?.published_version || definition?.latest_version || null;
    const version = agentId && versionNumber ? getAgentVersion(agentId, versionNumber, template.workspace_scope) : null;
    const allowedToolsExplicit = Object.prototype.hasOwnProperty.call(node.config || {}, "allowed_tools");
    return {
      node_id: node.id,
      node_name: node.name,
      agent_id: agentId,
      provider: null,
      model: null,
      allowed_tools: Array.isArray(node.config?.allowed_tools) ? node.config.allowed_tools.filter((item): item is string => typeof item === "string") : [],
      allowed_skills: node.allowed_skills || [],
      input_context: typeof node.config?.input_contract === "string" ? node.config.input_contract : node.config?.input_contract ? JSON.stringify(node.config.input_contract) : null,
      output_contract: node.config?.output_contract ? JSON.stringify(node.config.output_contract) : null,
      metadata: {
        workflow_node_type: node.type,
        allowed_tools_explicit: allowedToolsExplicit,
        agent_role:
          node.agent_binding_snapshot?.agent_role ||
          version?.role ||
          (node.type === "approval" ? "reviewer" : "worker"),
      },
    };
  })).map((assignment) => {
    const templateNode = templateNodes.get(assignment.node_id);
    const allowedToolsExplicit = typeof assignment.metadata.allowed_tools_explicit === "boolean"
      ? assignment.metadata.allowed_tools_explicit
      : Object.prototype.hasOwnProperty.call(templateNode?.config || {}, "allowed_tools");
    return {
      ...assignment,
      metadata: { ...assignment.metadata, allowed_tools_explicit: allowedToolsExplicit },
    };
  });
  return dagDefinitionFromPlannerDraft({
    plannerDraft: {
      draft_template: {
        name: template.name,
        description: template.description,
        nodes: template.nodes.map((node) => ({
          ...node,
          config: {
            ...node.config,
            ...(node.type === "approval" || node.approval_kind
              ? { human_gate: { gate_type: "approval", prompt: node.name, input_schema: node.human_input_schema || {}, auto_resume: true } }
              : {}),
          },
        })),
        edges: template.edges,
        state_schema: (template.metadata.state_schema && isPlainObject(template.metadata.state_schema)) ? template.metadata.state_schema : {},
        initial_state: (template.metadata.initial_state && isPlainObject(template.metadata.initial_state)) ? template.metadata.initial_state : {},
        policy: template.policy,
      },
    },
    assignments,
    missionSpec: input.missionSpec || null,
    sourceKind: "template",
    templateId: template.template_id,
    sourceMessageId: input.sourceMessageId || null,
    workspaceId: template.workspace_scope,
    title: template.name,
    objective: input.objective || template.description,
  });
}

export function upgradeLegacyDagProposal(proposal: DagProposalRecord): DagProposalRecord {
  if (proposal.dag_definition && proposal.orchestration_decision) return proposal;
  recordLegacyCompatibilityReads([{
    workspaceId: typeof proposal.metadata?.workspace_id === "string" ? proposal.metadata.workspace_id : "default",
    kind: "upgrade_legacy_dag_proposal",
    resourceId: proposal.proposal_id,
    field: "dag_definition/orchestration_decision",
  }]);
  const templateId = typeof proposal.metadata.execution_template_id === "string"
    ? proposal.metadata.execution_template_id
    : null;
  const definition = proposal.dag_definition || dagDefinitionFromPlannerDraft({
    plannerDraft: proposal.dag_draft,
    assignments: proposal.assignments,
    missionSpec: proposal.mission_spec_contract,
    sourceKind: templateId ? "template" : "model",
    templateId,
    sourceMessageId: proposal.source_message_id,
    workspaceId: typeof proposal.metadata?.workspace_id === "string" ? proposal.metadata.workspace_id : null,
    title: proposal.title,
    objective: proposal.mission_spec_contract?.objective || proposal.summary,
  });
  const decision = proposal.orchestration_decision || createOrchestrationDecision({
    missionSpec: proposal.mission_spec_contract,
    mode: templateId ? "template" : "dynamic",
    selectedTemplateId: templateId,
    requiredCapabilities: proposal.assignments.flatMap((assignment) => assignment.allowed_skills),
    reason: "A legacy DAG proposal was normalized into the unified orchestration protocol.",
    requiresDag: true,
    approvalRequired: true,
  });
  return { ...proposal, protocol_version: 1, orchestration_decision: decision, dag_definition: definition };
}

export interface DagDefinitionValidationOptions {
  /**
   * Proposal drafts may preserve an explicit role that has no runnable Agent
   * yet. Runtime compilation deliberately leaves this disabled.
   */
  allowUnassignedAgentSelectors?: boolean;
}

export function normalizeDagDefinition(
  value: DagDefinition,
  options: DagDefinitionValidationOptions = {},
): DagDefinition {
  if (!value || value.schema_version !== 1 || !Array.isArray(value.nodes)) {
    throw Object.assign(new Error("DagDefinition schema_version=1 and nodes are required."), { code: "dag_definition_invalid" });
  }
  const rawEdges = Array.isArray(value.edges) ? value.edges : [];
  const normalizedEdges = rawEdges.map((edge, index): DagDefinitionEdge => ({
    edge_id: edge.edge_id?.trim() || `edge_${index + 1}_${edge.from_node_id}_${edge.to_node_id}`,
    from_node_id: edge.from_node_id?.trim() || "",
    from_port: edge.from_port?.trim().toLowerCase() || "success",
    to_node_id: edge.to_node_id?.trim() || "",
    to_port: edge.to_port?.trim().toLowerCase() || "input",
    condition: edgeCondition(edge.condition),
    label: edge.label?.trim().slice(0, 160) || null,
    priority: Number.isInteger(edge.priority) ? edge.priority : index,
    metadata: record(edge.metadata),
  }));
  // depends_on remains authoritative even when only some edges were supplied.
  const connectedPairs = new Set(normalizedEdges.map((edge) => JSON.stringify([edge.from_node_id, edge.to_node_id])));
  const declaredNodeIds = new Set(value.nodes.map((node) => node.node_id?.trim() || ""));
  for (const node of value.nodes) {
    for (const dependency of strings(node.depends_on)) {
      const target = node.node_id?.trim() || "";
      if (!declaredNodeIds.has(dependency) || dependency === target) continue;
      const pair = JSON.stringify([dependency, target]);
      if (connectedPairs.has(pair)) continue;
      let edgeId = `depends_on:${dependency}:${target}`;
      while (normalizedEdges.some((edge) => edge.edge_id === edgeId)) edgeId += ":derived";
      normalizedEdges.push({ edge_id: edgeId, from_node_id: dependency, to_node_id: target,
        from_port: "success", to_port: "input", condition: null, label: null, priority: 0,
        metadata: { derived_from: "depends_on" } });
      connectedPairs.add(pair);
    }
  }
  const incomingDependencies = new Map<string, string[]>();
  for (const edge of normalizedEdges) {
    incomingDependencies.set(edge.to_node_id, [...(incomingDependencies.get(edge.to_node_id) || []), edge.from_node_id]);
  }
  const stateSchema = record(value.state_schema);
  const normalized: DagDefinition = {
    schema_version: 1,
    definition_id: value.definition_id?.trim() || `dag_definition_${randomUUID()}`,
    revision: Number.isInteger(value.revision) && value.revision > 0 ? value.revision : 1,
    source: {
      kind: value.source?.kind === "template" || value.source?.kind === "manual" ? value.source.kind : "model",
      template_id: value.source?.template_id?.trim() || null,
      message_id: value.source?.message_id?.trim() || null,
    },
    title: value.title?.trim().slice(0, 160) || "Untitled DAG",
    objective: value.objective?.trim().slice(0, 32_000) || "",
    nodes: value.nodes.map((node) => ({
      node_id: node.node_id?.trim() || "",
      ...(node.model_requirement !== undefined && node.model_requirement !== null
        ? { model_requirement: normalizeModelRequirement(node.model_requirement) } : {}),
      name: node.name?.trim().slice(0, 160) || node.node_id,
      kind: ["agent_task", "reviewer", "human_gate", "condition", "fanout", "combine", "foreach", "branch", "join", "repeat_until", "review_loop", "wait", "subworkflow", "end"].includes(node.kind)
        ? node.kind
        : "agent_task",
      objective: node.objective?.trim().slice(0, 32_000) || node.name,
      agent_selector: node.agent_selector ? {
        agent_id: node.agent_selector.agent_id?.trim() || null,
        agent_version: Number.isInteger(node.agent_selector.agent_version) && Number(node.agent_selector.agent_version) > 0 ? node.agent_selector.agent_version : null,
        role: role(node.agent_selector.role),
        capability_tags: strings(node.agent_selector.capability_tags),
      } : null,
      depends_on: strings([...(node.depends_on || []), ...(incomingDependencies.get(node.node_id?.trim()) || [])]),
      join_policy: joinPolicy(node.join_policy),
      join_quorum: Number.isInteger(node.join_quorum) && Number(node.join_quorum) > 0 ? Number(node.join_quorum) : null,
      condition: condition(node.condition),
      state_input: Object.fromEntries(Object.entries(record(node.state_input)).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      state_output: stateMappings(node.state_output),
      human_gate: node.kind === "human_gate" ? humanGate(node.human_gate, node.objective || node.name) : null,
      loop: loopConfig(node.loop, node.kind),
      rework: reworkConfig(node.rework),
      retry_policy: retryPolicy(node.retry_policy),
      allowed_tools: node.kind === "human_gate" ? [] : strings(node.allowed_tools),
      allowed_skills: strings(node.allowed_skills),
      input_contract: normalizedNodeInputContract(node.input_contract, node.state_input),
      output_contract: record(node.output_contract),
      acceptance_criteria: strings(node.acceptance_criteria),
      verification_steps: strings(node.verification_steps),
      autonomy_mode: autonomy(node.autonomy_mode),
      max_tool_rounds: Number.isInteger(node.max_tool_rounds) && Number(node.max_tool_rounds) > 0 ? node.max_tool_rounds : null,
      max_runtime_seconds: Number.isInteger(node.max_runtime_seconds) && Number(node.max_runtime_seconds) >= 30 ? node.max_runtime_seconds : null,
      reviewer_node_id: node.reviewer_node_id?.trim() || null,
      metadata: {
        ...record(node.metadata),
        ...((node as unknown as Record<string, unknown>).capabilities && typeof (node as unknown as Record<string, unknown>).capabilities === "object" && !Array.isArray((node as unknown as Record<string, unknown>).capabilities)
          ? { capabilities: record((node as unknown as Record<string, unknown>).capabilities) }
          : {}),
      },
    })),
    edges: normalizedEdges,
    state_schema: stateSchema,
    initial_state: record(normalizeInitialStateContainers(value.initial_state, stateSchema)),
    policy: record(value.policy) as DagDefinition["policy"],
    metadata: record(value.metadata),
    created_at: value.created_at || nowIso(),
  };
  validateDagDefinition(normalized, options);
  return normalized;
}

export function validateDagDefinition(
  definition: DagDefinition,
  options: DagDefinitionValidationOptions = {},
): void {
  try {
    validateResearchDefinition(definition.nodes);
  } catch (error) {
    throw Object.assign(error as Error, { code: "dag_research_requirements_invalid" });
  }
  if (!definition.objective) throw Object.assign(new Error("DagDefinition objective is required."), { code: "dag_definition_objective_missing" });
  const ids = definition.nodes.map((node) => node.node_id);
  if (ids.some((id) => !id)) throw Object.assign(new Error("Every DAG node requires node_id."), { code: "dag_definition_node_id_missing" });
  if (new Set(ids).size !== ids.length) throw Object.assign(new Error("DAG node ids must be unique."), { code: "dag_definition_node_duplicate" });
  const known = new Set(ids);
  if (!definition.nodes.some((node) => node.kind !== "end")) {
    throw Object.assign(new Error("DagDefinition has no executable nodes before End."), { code: "dag_definition_empty" });
  }
  const edgeIds = new Set<string>();
  for (const edge of definition.edges) {
    if (!edge.edge_id || edgeIds.has(edge.edge_id)) throw Object.assign(new Error("DagDefinition edge ids must be unique."), { code: "dag_definition_edge_duplicate" });
    edgeIds.add(edge.edge_id);
    if (!known.has(edge.from_node_id) || !known.has(edge.to_node_id) || edge.from_node_id === edge.to_node_id) {
      throw Object.assign(new Error(`Edge ${edge.edge_id} has invalid endpoints.`), { code: "dag_definition_edge_invalid" });
    }
    const source = definition.nodes.find((node) => node.node_id === edge.from_node_id)!;
    if (source.kind === "agent_task" && !isSuccessRoutingPort(edge.from_port) && !isFailureRoutingPort(edge.from_port) && !["blocked", "skipped", "cancelled"].includes(edge.from_port)) {
      const outcomePath = source.metadata?.outcome_path;
      const paths = [typeof outcomePath === "string" ? outcomePath : "", "outcome", "route", "decision", "verdict"].filter(Boolean);
      const declared = paths.some((path) => {
        let schema: unknown = normalizeContractSchema(source.output_contract);
        for (const key of path.split(".")) schema = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties[key] : null;
        return isPlainObject(schema) && schema.type === "string" && (!Array.isArray(schema.enum) || schema.enum.some((port) => typeof port === "string" && port.trim().toLowerCase() === edge.from_port));
      });
      if (!declared) throw Object.assign(new Error(`Edge ${edge.edge_id} uses undeclared route port ${edge.from_port}. Use success for normal dependency flow; custom ports require an outcome/route/decision/verdict string or metadata.outcome_path in the source output contract, with a matching value if an enum is declared.`), { code: "dag_definition_route_port_invalid" });
    }
  }
  for (const node of definition.nodes) {
    if (node.depends_on.some((dependency) => !known.has(dependency) || dependency === node.node_id)) {
      throw Object.assign(new Error(`Node ${node.node_id} has an invalid dependency.`), { code: "dag_definition_dependency_invalid" });
    }
    if (
      options.allowUnassignedAgentSelectors !== true &&
      (node.kind === "agent_task" || node.kind === "reviewer" || node.kind === "repeat_until" || node.kind === "review_loop" || node.kind === "subworkflow") &&
      !node.agent_selector?.agent_id
    ) {
      throw Object.assign(new Error(`Node ${node.node_id} requires an Agent selector.`), { code: "dag_definition_agent_missing" });
    }
    if (node.join_policy === "quorum" && (!node.join_quorum || node.join_quorum > Math.max(1, node.depends_on.length))) {
      throw Object.assign(new Error(`Node ${node.node_id} has an invalid join quorum.`), { code: "dag_definition_join_quorum_invalid" });
    }
    if (node.kind === "human_gate" && !node.human_gate) {
      throw Object.assign(new Error(`Human Gate ${node.node_id} requires configuration.`), { code: "dag_definition_human_gate_invalid" });
    }
    if (node.kind === "repeat_until" || node.kind === "review_loop") {
      const loop = node.loop;
      const validPositiveInteger = (value: number, maximum: number) => Number.isInteger(value) && value > 0 && value <= maximum;
      if (!loop || loop.mode !== node.kind || !validPositiveInteger(loop.max_iterations, 100) || !validPositiveInteger(loop.max_tokens, 100_000_000)
        || !Number.isFinite(loop.max_cost_usd) || loop.max_cost_usd <= 0
        || !validPositiveInteger(loop.max_runtime_seconds, 604_800) || !validPositiveInteger(loop.max_tool_rounds, 100_000)
        || loop.concurrency !== 1 || !validPositiveInteger(loop.no_progress_limit, 20)
        || !validPositiveInteger(loop.repeated_tool_call_limit, 20)
        || loop.side_effect_policy !== "require_idempotency" || loop.on_limit !== "human_gate") {
        throw Object.assign(new Error(`Controlled loop ${node.node_id} requires every bounded loop policy field and concurrency 1.`), { code: "dag_definition_loop_invalid" });
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(definition.nodes.map((node) => [node.node_id, node]));
  const visit = (nodeId: string): void => {
    if (visiting.has(nodeId)) throw Object.assign(new Error("DagDefinition must be acyclic."), { code: "dag_definition_cycle" });
    if (visited.has(nodeId)) return;
    visiting.add(nodeId);
    for (const dependency of byId.get(nodeId)?.depends_on || []) visit(dependency);
    visiting.delete(nodeId);
    visited.add(nodeId);
  };
  for (const nodeId of ids) visit(nodeId);
  const ancestors = (nodeId: string): Set<string> => {
    const result = new Set<string>();
    const pending = [...(byId.get(nodeId)?.depends_on || [])];
    while (pending.length) {
      const dependency = pending.pop()!;
      if (result.has(dependency)) continue;
      result.add(dependency);
      pending.push(...(byId.get(dependency)?.depends_on || []));
    }
    return result;
  };
  for (const node of definition.nodes) {
    const policy = node.rework;
    if (!policy) continue;
    const returnNode = byId.get(policy.return_to_node_id);
    const returnAncestors = ancestors(policy.return_to_node_id);
    if (!["agent_task", "reviewer", "review_loop", "human_gate"].includes(node.kind)
      || !returnNode || !["agent_task", "reviewer", "review_loop"].includes(returnNode.kind)
      || returnNode.node_id !== node.node_id && !ancestors(node.node_id).has(returnNode.node_id)
      || policy.allowed_target_node_ids.some((target) => !returnAncestors.has(target) || !["agent_task", "subworkflow"].includes(byId.get(target)?.kind || ""))
      || Boolean(policy.target_node_ids_path) !== Boolean(policy.allowed_target_node_ids.length)) {
      const detail = !["agent_task", "reviewer", "review_loop", "human_gate"].includes(node.kind)
        ? `kind ${node.kind} cannot initiate rework`
        : !returnNode || !["agent_task", "reviewer", "review_loop"].includes(returnNode.kind)
          ? `return_to_node_id ${policy.return_to_node_id} must identify an existing agent_task, reviewer or review_loop`
          : returnNode.node_id !== node.node_id && !ancestors(node.node_id).has(returnNode.node_id)
            ? `return_to_node_id ${policy.return_to_node_id} must be this node or one of its upstream nodes`
            : Boolean(policy.target_node_ids_path) !== Boolean(policy.allowed_target_node_ids.length)
              ? "target_node_ids_path must be set exactly when allowed_target_node_ids is nonempty"
              : `allowed_target_node_ids must select only upstream agent_task or subworkflow nodes of ${returnNode.node_id}`;
      throw Object.assign(new Error(`Node ${node.node_id}.rework: ${detail}. Preserve valid node roles, model routes and dependencies.`), { code: "dag_definition_rework_invalid", node_id: node.node_id });
    }
  }
  // Reject unusable contracts before a Proposal is offered for confirmation.
  compileContractSchema(definition.state_schema, "DagDefinition.state_schema");
  assertContractValue(definition.initial_state, definition.state_schema, "DagDefinition.initial_state", true);
  for (const node of definition.nodes) {
    compileContractSchema(node.input_contract, `Node ${node.node_id} input_contract`);
    compileContractSchema(node.output_contract, `Node ${node.node_id} output_contract`);
  }
}

function topologicalNodes(definition: DagDefinition): DagDefinitionNode[] {
  const result: DagDefinitionNode[] = [];
  const visited = new Set<string>();
  const byId = new Map(definition.nodes.map((node) => [node.node_id, node]));
  const visit = (node: DagDefinitionNode): void => {
    if (visited.has(node.node_id)) return;
    for (const dependency of node.depends_on) {
      const target = byId.get(dependency);
      if (target) visit(target);
    }
    visited.add(node.node_id);
    result.push(node);
  };
  for (const node of definition.nodes) visit(node);
  return result;
}

export function compileDagProposalToAgentDag(input: {
  workspaceId: string;
  proposal: DagProposalRecord;
  orchestratorBinding: AgentBindingSnapshot;
  // Legacy definitions can retain only a compact display objective. Preserve
  // the original task brief as the authority for explicit-DAG conformance.
  intentObjective?: string;
  /** Paths settled by earlier turns, frozen on the Proposal at creation. */
  intentSettledPaths?: Iterable<string>;
  workspaceBindingId?: string | null;
  createdBy: string;
  availableToolNames?: Iterable<string>;
  executionStatePatch?: Record<string, unknown>;
}): AgentDagRecord {
  if (input.proposal.compiled_agent_dag_id) {
    const existing = getAgentDag(input.workspaceId, input.proposal.compiled_agent_dag_id);
    if (existing) return existing;
  }
  if (!input.proposal.dag_definition) {
    throw Object.assign(new Error("The proposal has no canonical DagDefinition."), { code: "dag_definition_missing" });
  }
  const definition = normalizeDagDefinition(input.proposal.dag_definition, {
    allowUnassignedAgentSelectors: input.proposal.dag_definition.nodes.some((node) =>
      !node.agent_selector?.agent_id && (Boolean((node.metadata as Record<string, unknown> | undefined)?.capabilities) || node.allowed_skills.length > 0)),
  });
  const intentConformance = evaluateExplicitDagIntentConformance({
    objective: input.intentObjective?.trim()
      || input.proposal.mission_spec_contract?.objective?.trim()
      || definition.objective,
    definition,
    settledPaths: input.intentSettledPaths ?? proposalSettledPaths(input.proposal),
  });
  if (intentConformance.status === "failed") {
    throw Object.assign(new Error(intentConformance.gaps.join(" ")), {
      code: "dag_intent_conformance_failed",
      intent_conformance: intentConformance,
      permission_intent: intentConformance.permission_intent,
      permission_violations: intentConformance.permission_violations,
    });
  }
  const availableTools = input.availableToolNames ? new Set(input.availableToolNames) : null;
  const executable = topologicalNodes(definition);
  if (!executable.some((node) => node.kind !== "end")) {
    throw Object.assign(new Error("DagDefinition has no executable nodes before End."), { code: "dag_definition_empty" });
  }
  const executableIds = new Set(executable.map((node) => node.node_id));
  const assignments = new Map(input.proposal.assignments.map((item) => [item.node_id, item]));
  const planned = executable.map((node) => {
    if (node.depends_on.some((dependency) => !executableIds.has(dependency))) {
      throw Object.assign(new Error(`Node ${node.node_id} depends on a non-executable node.`), { code: "agent_dag_dependency_unsupported" });
    }
    const selector = node.agent_selector;
    const requiresAgent = node.kind === "agent_task" || node.kind === "reviewer" || node.kind === "repeat_until" || node.kind === "review_loop" || node.kind === "subworkflow";
    const selectedDefinition = requiresAgent && selector?.agent_id
      ? getAgentDefinition(selector.agent_id, input.workspaceId)
      : null;
    const selectedVersionNumber = selector?.agent_version
      || selectedDefinition?.published_version
      || selectedDefinition?.latest_version
      || null;
    const selectedVersion = selector?.agent_id && selectedVersionNumber
      ? getAgentVersion(selector.agent_id, selectedVersionNumber, input.workspaceId)
      : null;
    const selectedRoutingMode = selectedVersion?.model_policy.routing_mode
      || (!selectedVersion?.model_policy.provider_connection_id && !selectedVersion?.model_policy.model
        ? "inherit"
        : selectedVersion?.model_policy.allow_runtime_override === false ? "pinned" : "preferred");
    // Inherit and Prefer explicitly allow the selected Task route. Pin is a
    // hard Agent contract and must not be silently replaced by the main chat.
    const useSessionRoute = selectedRoutingMode !== "pinned";
    const storedSelection = node.metadata.capabilities as { tools?: string[]; skills?: string[]; plugins?: Array<{ plugin_id: string; tools: string[] }> } | undefined;
    // Legacy allowed_skills are already part of the published Agent/template
    // contract. Only modern capability metadata is a task-scoped selection;
    // re-resolving legacy IDs here would make old registry-backed Skills look
    // unavailable during confirmation.
    const capabilitySelection = storedSelection;
    const assignment = assignments.get(node.node_id);
    const modelRequirement = normalizeModelRequirement(node.model_requirement ?? assignment?.model_requirement, assignment?.model);
    if (modelRequirement && typeof node.metadata.minimum_context_window === "number") {
      modelRequirement.minimum_context_window = Math.max(modelRequirement.minimum_context_window || 0, node.metadata.minimum_context_window);
    }
    const routedBinding = requiresAgent && modelRequirement && selector?.agent_id ? createAgentBindingSnapshot({
      workspaceId: input.workspaceId,
      agentId: selector?.agent_id || input.orchestratorBinding.agent_id,
      agentVersion: selector?.agent_id ? selector.agent_version : input.orchestratorBinding.agent_version,
      bindingMode: "pinned",
      modelRequirement,
      defaultRoute: { provider_connection_id: input.orchestratorBinding.provider_connection_id, model: input.orchestratorBinding.model },
      requiredTools: capabilitySelection ? [] : (node.metadata.allowed_tools_explicit === false
        ? selectedVersion?.tool_policy.allowed_tools || input.orchestratorBinding.tool_policy.allowed_tools
        : node.allowed_tools),
    }) : null;
    let binding = requiresAgent && (!selector?.agent_id || capabilitySelection)
      ? resolveDelegationCapabilities({
        workspaceId: input.workspaceId,
        parentBinding: input.orchestratorBinding,
        templateBinding: routedBinding || (selector?.agent_id ? createAgentBindingSnapshot({ workspaceId: input.workspaceId, agentId: selector.agent_id, agentVersion: selector.agent_version, bindingMode: "pinned" }) : null),
        selection: capabilitySelection,
        modelRequirement,
        defaultRoute: { provider_connection_id: input.orchestratorBinding.provider_connection_id, model: input.orchestratorBinding.model },
        taskScoped: !selector?.agent_id,
        role: selector?.role || undefined,
        name: node.name,
      })
      : requiresAgent ? routedBinding || createAgentBindingSnapshot({
      workspaceId: input.workspaceId,
      agentId: selector!.agent_id,
      agentVersion: selector!.agent_version,
      bindingMode: "pinned",
      ...(useSessionRoute ? {
        allowProviderOverride: true,
        providerConnectionId: input.orchestratorBinding.provider_connection_id,
        model: input.orchestratorBinding.model,
      } : {}),
    }) : input.orchestratorBinding;
    if (requiresAgent && binding.agent_role === "orchestrator" && selector?.role !== "orchestrator" && node.kind !== "subworkflow") {
      binding = normalizeAgentBindingSnapshot({ ...binding, agent_role: selector?.role || (node.kind === "reviewer" ? "reviewer" : "worker") });
    }
    if (requiresAgent && !modelRequirement && useSessionRoute && (
      binding.provider_connection_id !== input.orchestratorBinding.provider_connection_id ||
      binding.model !== input.orchestratorBinding.model
    )) {
      throw Object.assign(new Error(
        `Node ${node.node_id} did not bind to the selected Conversation Provider/Model. ` +
        `Requested ${input.orchestratorBinding.provider_connection_id}/${input.orchestratorBinding.model}, ` +
        `resolved ${binding.provider_connection_id}/${binding.model}.`,
      ), {
        code: "agent_dag_provider_model_mismatch",
        node_id: node.node_id,
        requested_provider_connection_id: input.orchestratorBinding.provider_connection_id,
        requested_model: input.orchestratorBinding.model,
        resolved_provider_connection_id: binding.provider_connection_id,
        resolved_model: binding.model,
      });
    }
    // Reconfirmation must never silently substitute a different deployment
    // from the one shown in the reviewed proposal.
    if (requiresAgent && assignment?.resolved_route && (
      binding.provider_connection_id !== assignment.resolved_route.provider_connection_id ||
      binding.model !== assignment.resolved_route.model ||
      binding.model_deployment_id !== assignment.resolved_route.model_deployment_id ||
      binding.resolved_route?.connection_revision !== assignment.resolved_route.connection_revision
    )) {
      throw Object.assign(new Error(`Node ${node.node_id} model route changed after proposal review.`), {
        code: "agent_model_route_changed", node_id: node.node_id,
        reviewed_route: assignment.resolved_route, resolved_route: binding.resolved_route || null,
      });
    }
    if (!agentRolesCompatible(selector?.role || null, binding.agent_role)) {
      throw Object.assign(new Error(`Node ${node.node_id} requires role ${selector?.role}, but ${binding.agent_id} is ${binding.agent_role}.`), { code: "agent_role_binding_mismatch" });
    }
    const requestedTools = node.allowed_tools.map((tool) => normalizeToolName(tool, {
      workspaceId: input.workspaceId,
      resourceId: node.node_id,
    }));
    const missingTools = availableTools ? requestedTools.filter((tool) => !availableTools.has(tool)) : [];
    if (missingTools.length) {
      throw Object.assign(new Error(`Node ${node.node_id} references unavailable tools: ${missingTools.join(", ")}.`), {
        code: "agent_tool_unavailable",
        missing_tools: missingTools,
      });
    }
    const effectiveTools = new Set(effectiveAgentTaskTools({ binding, orchestratorBinding: input.orchestratorBinding, allowedTools: requestedTools, availableToolNames: availableTools || undefined }));
    const deniedTools = requiresAgent ? requestedTools.filter(tool => !effectiveTools.has(tool)) : [];
    if (deniedTools.length) throw Object.assign(new Error(`Node ${node.node_id} requests tools outside its effective Agent/parent authority: ${deniedTools.join(", ")}.`), {
      code: "agent_tool_authority_missing", node_id: node.node_id, missing_tools: deniedTools,
    });
    const kind = binding.agent_role === "reviewer" ? "reviewer" : node.kind;
    const harness = textHarness(binding);
    if (requiresAgent && harness) {
      if (selectedRoutingMode !== "pinned" || selectedVersion?.model_policy.provider_connection_id !== binding.provider_connection_id ||
          !["agent_task", "reviewer"].includes(node.kind) || effectiveTools.size || node.allowed_skills.length ||
          binding.skill_policy.locked_skills.length || binding.skill_policy.dynamic_activation ||
          binding.workspace_policy.read || binding.workspace_policy.write ||
          expectedContractArtifacts(node.output_contract).length || node.output_contract.required_download_extension ||
          node.output_contract.required_source_inclusions) {
        throw Object.assign(new Error(`Node ${node.node_id} must select a pinned Agent for text input and output. Choose a tool-capable Agent for files or Workspace operations.`), {
          code: harness === "deepseek-harness" ? "deepseek_harness_text_workflow_required" : "desktop_agent_text_workflow_required", node_id: node.node_id,
        });
      }
    }
    const entryPolicy = isPlainObject(node.metadata.entry_policy) ? node.metadata.entry_policy : {};
    const requiresUpstreamEvidence = kind === "reviewer" || node.metadata.requires_upstream_evidence === true || entryPolicy.requires_upstream_evidence === true;
    if (requiresUpstreamEvidence && node.depends_on.length === 0) {
      throw Object.assign(new Error(`Node ${node.node_id} requires upstream execution evidence, but has no dependencies.`), {
        code: "agent_node_entry_evidence_missing",
        node_id: node.node_id,
      });
    }
    return { node, binding, kind, requiresUpstreamEvidence };
  });
  const plannedByDefinitionId = new Map(planned.map((item) => [item.node.node_id, item]));
  const upstreamOf = (candidateId: string, nodeId: string, visited = new Set<string>()): boolean => {
    if (candidateId === nodeId || visited.has(nodeId)) return false;
    visited.add(nodeId);
    const node = plannedByDefinitionId.get(nodeId)?.node;
    return Boolean(node?.depends_on.some((dependency) =>
      dependency === candidateId || upstreamOf(candidateId, dependency, visited)
    ));
  };
  const explicitlyReviewedBy = new Map<string, string[]>();
  for (const item of planned) {
    const reviewerId = item.node.reviewer_node_id;
    if (!reviewerId) continue;
    const reviewer = plannedByDefinitionId.get(reviewerId);
    if (!reviewer || reviewer.kind !== "reviewer" || !upstreamOf(item.node.node_id, reviewerId)) {
      throw Object.assign(
        new Error(`Node ${item.node.node_id} has an invalid Reviewer assignment ${reviewerId}.`),
        { code: "agent_reviewer_assignment_invalid", node_id: item.node.node_id, reviewer_node_id: reviewerId },
      );
    }
    explicitlyReviewedBy.set(reviewerId, [...new Set([...(explicitlyReviewedBy.get(reviewerId) || []), item.node.node_id])]);
  }
  const missionDeliverables = input.proposal.mission_spec_contract?.executionContract?.deliverables || [];
  const declaredDeliverables = new Set(definition.nodes.flatMap((node) => expectedContractArtifacts(node.output_contract)));
  const unassignedMissionDeliverables = missionDeliverables.filter((deliverable) => !declaredDeliverables.has(deliverable));
  const fallbackDeliveryNode = unassignedMissionDeliverables.length
    ? [...planned].reverse().find(({ node, kind }) => kind !== "reviewer" && (
        kind === "agent_task" || kind === "repeat_until" || kind === "review_loop" || kind === "subworkflow"
      ))
    : null;
  if (fallbackDeliveryNode && textHarness(fallbackDeliveryNode.binding)) {
    throw Object.assign(new Error("Assign file deliverables to a tool-capable workflow node."), {
      code: fallbackDeliveryNode.binding.runtime_policy.executor === "deepseek-harness" ? "deepseek_harness_text_workflow_required" : "desktop_agent_text_workflow_required", node_id: fallbackDeliveryNode.node.node_id,
    });
  }
  const fallbackDeliveryNodeId = fallbackDeliveryNode?.node.node_id || null;
  let dag: AgentDagRecord | null = null;
  try {
    const proposalInputs = isPlainObject(input.proposal.metadata.inputs)
      ? structuredClone(input.proposal.metadata.inputs)
      : {};
    const executionStatePatch = isPlainObject(input.executionStatePatch)
      ? structuredClone(input.executionStatePatch)
      : {};
    const runtimeStateSchema = isPlainObject(definition.state_schema) && definition.state_schema.type === "object"
      ? {
          ...structuredClone(definition.state_schema),
          properties: {
            ...(isPlainObject(definition.state_schema.properties)
              ? structuredClone(definition.state_schema.properties)
              : {}),
            _control: {
              type: "object",
              description: "Control Plane execution evidence. Reserved for durable confirmation and recovery metadata.",
            },
            nodes: {
              type: "object",
              description: "Control Plane node result envelopes. Reserved for durable dependency handoff and recovery metadata.",
              additionalProperties: true,
            },
            gates: {
              type: "object",
              description: "Control Plane Human Gate responses. Reserved for durable approval and input recovery metadata.",
              additionalProperties: true,
            },
          },
        }
      : definition.state_schema;
    dag = createAgentDag({
      workspaceId: input.workspaceId,
      sessionId: input.proposal.session_id,
      workspaceBindingId: input.workspaceBindingId,
      sourceMessageId: input.proposal.source_message_id,
      // A revision audits its latest message, but retains the canonical
      // Mission's research floor. Independent new proposals use their own source.
      researchSourceRequest: input.proposal.supersedes_proposal_id
        ? input.intentObjective?.trim() || input.proposal.mission_spec_contract?.objective?.trim() || undefined : undefined,
      declaredResearchScopes: { scopes: input.proposal.metadata.acceptance_scopes, scope_dimension: input.proposal.metadata.acceptance_scope_dimension },
      idempotencyKey: `proposal:${input.proposal.proposal_id}`,
      teamId: typeof input.proposal.metadata.team_id === "string" ? input.proposal.metadata.team_id : null,
      title: definition.title,
      objective: definition.objective,
      executionContract: input.proposal.mission_spec_contract?.executionContract || null,
      orchestratorBinding: input.orchestratorBinding,
      policy: {
        ...definition.policy,
        ...(Number.isInteger((definition.policy as Record<string, unknown>).max_parallel_nodes)
          ? { max_concurrency: Math.max(1, Math.min(32, Number((definition.policy as Record<string, unknown>).max_parallel_nodes))) }
          : {}),
      },
      stateSchema: runtimeStateSchema,
      // Reusable definitions provide defaults; explicit Mission inputs are the
      // authoritative root values consumed by node state_input mappings.
      initialState: {
        ...structuredClone(definition.initial_state),
        ...proposalInputs,
        ...executionStatePatch,
      },
      createdBy: input.createdBy,
    });
    const runtimeNodeIds = new Map<string, string>();
    const runtimeTaskIds = new Map<string, string>();
    for (const { node, binding, kind, requiresUpstreamEvidence } of planned) {
      const reviewedDefinitionIds = kind === "reviewer"
        ? [...new Set([...node.depends_on, ...(explicitlyReviewedBy.get(node.node_id) || [])])]
        : [];
      const reviewedTaskIds = kind === "reviewer"
        ? reviewedDefinitionIds.map((dependency) => runtimeTaskIds.get(dependency)).filter((taskId): taskId is string => Boolean(taskId))
        : [];
      const reviewedTaskId = reviewedTaskIds[0] || null;
      const declaredExpectedOutput = node.node_id === fallbackDeliveryNodeId
        ? { ...node.output_contract, expected_artifacts: [...expectedContractArtifacts(node.output_contract), ...unassignedMissionDeliverables] }
        : node.output_contract;
      const expectedOutput = kind === "reviewer"
        ? reviewerOutputContract(declaredExpectedOutput)
        : declaredExpectedOutput;
      const added = addAgentDagTask({
        dag,
        name: node.name,
        objective: confirmedExecutionObjective(node, definition.objective),
        binding,
        role: kind === "reviewer" ? "reviewer" : binding.agent_role,
        kind,
        dependsOn: node.depends_on.map((dependency) => runtimeNodeIds.get(dependency)!),
        expectedOutput,
        acceptanceCriteria: node.acceptance_criteria?.length
          ? node.acceptance_criteria
          : binding.capability_policy?.acceptance_criteria || [],
        verificationSteps: node.verification_steps?.length
          ? node.verification_steps
          : binding.capability_policy?.verification_steps || [],
        context: {
          input_contract: node.input_contract,
          ...(node.metadata.context_inheritance !== undefined ? { context_inheritance: node.metadata.context_inheritance } : {}),
          allowed_skills: node.allowed_skills,
          definition_node_id: node.node_id,
          proposal_id: input.proposal.proposal_id,
          mission_inputs: projectMissionInputs({
            nodeObjective: node.objective,
            missionInputs: isPlainObject(input.proposal.metadata.inputs)
              ? input.proposal.metadata.inputs
              : {},
            inputContract: node.input_contract,
            stateInput: node.state_input,
            metadata: node.metadata,
          }),
          ...(reviewedTaskIds.length ? { review_task_ids: reviewedTaskIds } : {}),
          ...(reviewedTaskId ? { review_task_id: reviewedTaskId } : {}),
        },
        requestedAutonomy: node.autonomy_mode,
        allowedTools: !["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(node.kind)
          ? []
          : node.metadata.allowed_tools_explicit === false ? undefined : node.allowed_tools,
        joinPolicy: node.join_policy,
        joinQuorum: node.join_quorum,
        condition: node.condition,
        stateInput: node.state_input,
        stateOutput: node.state_output,
        humanGate: node.human_gate,
        loop: node.loop,
        retryPolicy: node.retry_policy,
        requiresUpstreamEvidence,
        purpose: kind === "reviewer" ? "verification"
          : node.metadata.execution_purpose === "synthesis" || node.metadata.execution_purpose === "integration" || node.metadata.execution_purpose === "verification" || node.metadata.execution_purpose === "work"
            ? node.metadata.execution_purpose
            : node.metadata.final_aggregate === true || node.agent_selector?.role === "orchestrator" && node.depends_on.length > 0 ? "synthesis" : "work",
        finalAggregate: node.metadata.final_aggregate === true,
        partialResultPolicy: node.metadata.partial_result_policy === "allow" || node.metadata.partial_result_policy === "forbid"
          ? node.metadata.partial_result_policy
          : undefined,
        maxToolRounds: node.max_tool_rounds || undefined,
        maxRuntimeSeconds: node.max_runtime_seconds || undefined,
        idempotencyKey: `proposal:${input.proposal.proposal_id}:${node.node_id}`,
      });
      added.node.metadata = {
        ...added.node.metadata,
        ...node.metadata,
        entry_policy: {
          ...(isPlainObject(added.node.metadata.entry_policy) ? added.node.metadata.entry_policy : {}),
          ...(isPlainObject(node.metadata.entry_policy) ? node.metadata.entry_policy : {}),
          requires_upstream_evidence: requiresUpstreamEvidence,
        },
        definition_node_id: node.node_id,
        proposal_id: input.proposal.proposal_id,
      };
      applyRuntimeNodeDefinitionIdentity(added.node, node);
      runtimeNodeIds.set(node.node_id, added.node.node_id);
      runtimeTaskIds.set(node.node_id, added.task.task_id);
    }
    for (const { node, kind } of planned) {
      const runtimeNode = dag.nodes.find((item) => item.node_id === runtimeNodeIds.get(node.node_id));
      if (runtimeNode && node.reviewer_node_id) runtimeNode.reviewer_node_id = runtimeNodeIds.get(node.reviewer_node_id) || null;
      if (runtimeNode && node.rework) runtimeNode.rework = {
        ...node.rework,
        allowed_target_node_ids: node.rework.allowed_target_node_ids.map((target) => runtimeNodeIds.get(target)!),
        return_to_node_id: runtimeNodeIds.get(node.rework.return_to_node_id)!,
      };
      if (runtimeNode) runtimeNode.metadata.rework_state_defaults = Object.fromEntries(runtimeNode.state_output.flatMap((mapping) => {
        const value = mapping.target_path.split(".").reduce<unknown>((current, key) => isPlainObject(current) ? current[key] : undefined, definition.initial_state);
        return value === undefined ? [] : [[mapping.target_path, value]];
      }));
      if (kind === "reviewer") {
        for (const dependency of node.depends_on) {
          const reviewedNode = dag.nodes.find((item) => item.node_id === runtimeNodeIds.get(dependency));
          if (reviewedNode) reviewedNode.reviewer_node_id = runtimeNodeIds.get(node.node_id) || null;
        }
      }
    }
    dag.edges = definition.edges.flatMap((edge) => {
      const fromNodeId = runtimeNodeIds.get(edge.from_node_id);
      const toNodeId = runtimeNodeIds.get(edge.to_node_id);
      if (!fromNodeId || !toNodeId) return [];
      return [{
        edge_id: edge.edge_id,
        from_node_id: fromNodeId,
        from_port: edge.from_port,
        to_node_id: toNodeId,
        to_port: edge.to_port,
        condition: edge.condition,
        label: edge.label,
        priority: edge.priority,
        metadata: { ...edge.metadata, definition_from_node_id: edge.from_node_id, definition_to_node_id: edge.to_node_id },
      }];
    });
    const historicalUsageSamples = historicalExecutionUsageSamples(listAgentRuns(input.workspaceId), dag);
    const costEstimate = estimateDagCost(dag, undefined, { historical_usage_samples: historicalUsageSamples });
    const costComparison = compareExecutionCosts({
      objective: dag.objective,
      binding: input.orchestratorBinding,
      dag,
      historical_usage_samples: historicalUsageSamples,
    });
    dag.state = {
      ...dag.state,
      _control: {
        ...(isPlainObject(dag.state._control) ? dag.state._control : {}),
        cost_estimate: costEstimate,
        cost_comparison: costComparison,
        cost_estimate_exceeds_ceiling: dag.policy.max_total_tokens != null && costEstimate.total_tokens > dag.policy.max_total_tokens,
      },
    };
    dag.revision = Math.max(dag.revision, definition.revision);
    dag.updated_at = nowIso();
    saveAgentDag(dag);
    return dag;
  } catch (error) {
    if (dag) removeAgentDagDraft(input.workspaceId, dag.dag_id);
    throw error;
  }
}
