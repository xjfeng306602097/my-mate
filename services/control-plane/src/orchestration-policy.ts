import { isAdviceOnlyRequest } from "./conversation-advice-intent.js";
import { createOrchestrationDecision } from "./orchestration-protocol.js";
import {
  getLatestExecutionShapeDecision,
  orchestrationFactId,
  saveExecutionShapeDecision,
} from "./orchestration-fact-store.js";
import type {
  AgentAutonomyMode,
  AgentCapabilityPlanRecord,
  ExecutionProposalSource,
  ExecutionShape,
  ExecutionShapeDecisionRecord,
  InterviewDecisionRecord,
  MissionSpecContract,
  MissionSpecRevisionRecord,
  OrchestrationDecision,
  OrchestrationDecisionMode,
  SessionRecord,
} from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { parseParallelJoinIntent } from "./dag-intent-topology.js";
import { hasCountedAgentAssignmentRequest, hasExplicitAgentFanOutRequest, hasFocusedAgentDelegationRequest, hasMultiAgentDelegationRequest, withoutNegatedReviewRequests, hasExecutionProposalConfirmationRequest } from "./orchestration-signals.js";
import { executionShapeFromDecisionParts } from "./execution-classification.js";

export const EXECUTION_SHAPE_POLICY_VERSION = "execution-shape-policy-v1";

/**
 * Resolve the canonical execution shape from a persisted decision. Older
 * records only carry OrchestrationDecisionMode; this adapter is deliberately
 * kept at the storage boundary so callers never hand-roll a second collapse
 * that could turn delegated execution into direct execution.
 */
export function executionShapeFromDecision(decision: Pick<OrchestrationDecision, "mode" | "turn_execution_shape">): ExecutionShape {
  return executionShapeFromDecisionParts(decision);
}

export function getSessionOrchestrationDecision(session: SessionRecord): OrchestrationDecision {
  const decision = session.metadata?.orchestration_decision;
  if (isPlainObject(decision) && typeof decision.requires_dag === "boolean") {
    return decision as unknown as OrchestrationDecision;
  }
  return evaluateOrchestrationPolicy({
    missionSpec: session.mission_spec_contract || null,
    userText: [session.current_goal, session.metadata?.constraints_summary].filter((value): value is string =>
      typeof value === "string" && Boolean(value.trim()),
    ).join("\n"),
    selectedTemplateId: session.mission_spec_contract?.route.selectedTemplateId || null,
  });
}

export interface OrchestrationPolicyInput {
  missionSpec: MissionSpecContract | null;
  userText?: string | null;
  selectedTemplateId?: string | null;
  forcedMode?: OrchestrationDecisionMode | null;
  sourceReason?: string | null;
}

interface PolicySignals {
  signals: string[];
  rationale: string[];
  scores: Record<ExecutionShape, number>;
}

const DURABLE_DAG_AUTHORIZATION_SIGNALS = new Set([
  "template_selected",
  "manual_graph_submitted",
  "explicit_orchestration_request",
  "explicit_cross_harness_execution",
  "explicit_parallel_agent_count",
  "counted_agent_assignment",
  "explicit_agent_fan_out",
  "independent_branch_join",
  "parallel_join_or_synthesis",
  "proposal_confirmation_gate",
  "reusable_or_scheduled",
]);

const EXPLICIT_ORCHESTRATION_PATTERN = /\b(?:dag(?:_propose)?|workflow|orchestrat(?:e|ion))\b|(?:\u5de5\u4f5c\u6d41|\u7f16\u6392|\u6d41\u7a0b\u56fe|\u6301\u7eed\u4efb\u52a1\u6d41\u7a0b)/iu;
const EXPLICIT_ORCHESTRATION_ACTION_PATTERN = /(?:\b(?:create|draft|propose|run|execute|start|use|build|submit|orchestrate)\b[^.!?\n]{0,160}\b(?:dag(?:_propose)?|workflow|orchestrat(?:e|ion))\b|\b(?:dag|workflow)\b[\s\S]{0,48}\b(?:proposal|run|execution)\b|(?:\u521b\u5efa|\u751f\u6210|\u8fd0\u884c|\u6267\u884c|\u542f\u52a8|\u4f7f\u7528|\u63d0\u4ea4|\u7f16\u6392).{0,24}(?:dag|workflow|\u5de5\u4f5c\u6d41|\u7f16\u6392|\u6d41\u7a0b\u56fe)|(?:dag(?:_propose)?|workflow).{0,32}(?:\u521b\u5efa|\u751f\u6210|\u8fd0\u884c|\u6267\u884c|\u542f\u52a8|\u4f7f\u7528|\u63d0\u4ea4|\u7f16\u6392)|(?:结合|采用)\s*(?:dag|workflow|工作流)(?:流程)?\s*(?:来)?(?:做|开发|处理|执行))/iu;
const EXPLICIT_SINGLE_AGENT_PATTERN = /\b(?:single[- ]agent|solo agent|independently complete|without delegation|without delegating|do not delegate)\b|(?:\u72ec\u7acb\u5b8c\u6210|\u5355\u72ec\u5b8c\u6210|\u4ec5\u7531\u4e3b\s*agent\u5b8c\u6210|\u53ea\u7531\u4e3b\s*agent\u5b8c\u6210|\u4e0d\u8981\u59d4\u6d3e(?:\u5b50)?\s*agent)/iu;
const ORCHESTRATION_TOPIC_ANALYSIS_PATTERN = /(?:\b(?:compare|contrast|benchmark|analy[sz]e|evaluate|review|explain|study|research|score|audit)\b[\s\S]{0,160}\b(?:multi[- ]agent|agent harness|agent orchestration|agent collaboration|workflow architecture)\b[\s\S]{0,120}\b(?:architecture|trade[- ]offs?|cost|tokens?|protocol|recovery|verification|acceptance)\b|(?:\u6bd4\u8f83|\u5bf9\u6bd4|\u8c03\u7814|\u7814\u7a76|\u5206\u6790|\u8bc4\u4f30|\u5ba1\u67e5|\u8bc4\u5206|\u5ba1\u8ba1|\u68b3\u7406|\u89e3\u91ca).{0,160}(?:\u591a\s*agent|\u591a\u667a\u80fd\u4f53|agent\s*(?:harness|\u7f16\u6392|\u534f\u540c)|\u667a\u80fd\u4f53\u7f16\u6392).{0,120}(?:\u67b6\u6784|\u53d6\u820d|\u6210\u672c|token|\u4ee4\u724c|\u534f\u8bae|\u6062\u590d|\u9a8c\u6536|\u9a8c\u8bc1|\u534f\u4f5c))/iu;
const EXPLICIT_PARALLEL_AGENT_PATTERN = /(?:\b(?:parallel|concurrent|fan.?out)\b.{0,48}\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:[\p{L}\p{N}_-]+)\s+){0,3}(?:agents?|workers?)\b|\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:[\p{L}\p{N}_-]+)\s+){0,3}(?:agents?|workers?)\b.{0,48}\b(?:parallel|concurrent|fan.?out)\b|(?:\u5e76\u884c|\u5e76\u53d1|\u540c\u65f6|\u591a\u8def).{0,24}(?:\u5f00|\u542f|\u8fd0\u884c|\u8c03\u7528|\u59d4\u6d3e).{0,12}\d+\s*(?:\u4e2a|\u8def)?\s*(?:agent|\u5b50\s*agent|\u5de5\u4f5c\u8005))/iu;
const NEGATED_ORCHESTRATION_PATTERN = /(?:\b(?:do not|don't|never|without|avoid)\s+(?:(?:creat(?:e|ing)|start(?:ing)?|run(?:ning)?|execut(?:e|ing)|us(?:e|ing)|build(?:ing)?|submit(?:ting)?|call(?:ing)?)\s+)?(?:(?:a|an|the|any|new|another|durable|multi-agent|execution)\s+){0,4}(?:dag(?:_propose)?|workflow|orchestrat(?:e|ion))\b|(?:不(?:要)?|无需|不需要|禁止|勿)\s*(?:(?:再|额外|自动|实际)\s*)?(?:(?:创建|新建|重建|重跑|生成|启动|运行|执行|使用|提交|调用)\s*(?:或|和|与|、)?\s*){0,3}(?:(?:新的?|一个|任何|额外的?|持久的?|可审批的?)\s*){0,3}(?:dag(?:_propose)?\b|workflow\b|orchestrat(?:e|ion)\b|工作流|编排|流程图|持续任务流程))/iu;
const PROPOSAL_CONFIRMATION_PATTERN = /(?:\b(?:reviewable|review)\s+(?:execution\s+)?proposal\b[\s\S]{0,96}\b(?:wait|await|pending)\b[\s\S]{0,32}\b(?:my\s+)?confirmation\b|\b(?:wait|await|pending)\b[\s\S]{0,32}\b(?:my\s+)?confirmation\b[\s\S]{0,96}\b(?:reviewable|review)\s+(?:execution\s+)?proposal\b|(?:\u53ef\u5ba1\u9605|\u5f85\u5ba1\u6838|\u8bc4\u5ba1).{0,32}(?:\u65b9\u6848|\u8ba1\u5212).{0,48}(?:\u7b49\u5f85|\u5f85).{0,16}(?:\u6211|\u4eba\u5de5)?.{0,12}(?:\u786e\u8ba4|\u5ba1\u6279|\u6279\u51c6))/iu;
const DISCUSSION_ONLY_PATTERN = /(?:\b(?:just|only)\s+(?:discuss|explain|compare)\b|\b(?:do not|don't|never)\s+(?:create|draft|propose|run|execute|start)\b[\s\S]{0,64}\b(?:just|only)\s+(?:discuss|explain|compare)\b|(?:\u53ea|\u4ec5)\s*(?:\u60f3|\u9700\u8981)?(?:\u8ba8\u8bba|\u4e86\u89e3|\u89e3\u91ca|\u6bd4\u8f83)|(?:\u4e0d\u6267\u884c|\u4e0d\u8fd0\u884c).{0,24}(?:\u53ea|\u4ec5).{0,16}(?:\u8ba8\u8bba|\u4e86\u89e3|\u89e3\u91ca|\u6bd4\u8f83))/iu;
const WORKFLOW_REFERENCE_ONLY_PATTERN = /(?:\b(?:my|our|existing|current|this|that)\s+(?:workflow|orchestration)\b|(?:\u6211\u7684|\u6211\u4eec\u7684|\u73b0\u6709|\u5df2\u6709|\u5f53\u524d|\u8fd9\u4e2a|\u8be5)\s*(?:\u5de5\u4f5c\u6d41|\u7f16\u6392)|(?:\u901a\u8fc7|\u57fa\u4e8e)\s*(?:\u6211\u7684|\u73b0\u6709|\u5df2\u6709)?\s*(?:\u5de5\u4f5c\u6d41|workflow))/iu;
const WORKFLOW_EXECUTION_ACTION_PATTERN = /(?:\b(?:create|draft|propose|run|execute|start|use|follow)\b[\s\S]{0,32}\b(?:workflow|orchestration)\b|(?:\u8bf7|\u8bf7\u6309|\u5e2e\u6211|\u521b\u5efa|\u751f\u6210|\u8fd0\u884c|\u6267\u884c|\u542f\u52a8|\u7f16\u6392|\u6309).{0,24}(?:\u5de5\u4f5c\u6d41|\u7f16\u6392|\u6d41\u7a0b\u56fe|workflow|orchestration))/iu;

function policyText(missionSpec: MissionSpecContract | null, userText?: string | null): string {
  return [userText, missionSpec?.title, missionSpec?.objective, missionSpec?.sourceBrief]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n")
    .toLocaleLowerCase();
}

function hasAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function explicitlyRequestsSingleAgent(value: string): boolean {
  const affirmativeText = value.replace(/(?:\b(?:do not|don't|never|avoid)\b[^.!?;,\n。！？；，]{0,64}\b(?:single[- ]agent|solo agent|independently complete)\b|(?:不要|无需|不需要|禁止|勿)[^.!?;,\n。！？；，]{0,48}(?:独立完成|单独完成|仅由主\s*agent完成|只由主\s*agent完成))/giu, "");
  return EXPLICIT_SINGLE_AGENT_PATTERN.test(affirmativeText);
}

function explicitlyRequestsOrchestration(value: string): boolean {
  if (
    !EXPLICIT_ORCHESTRATION_PATTERN.test(value) ||
    hasExplicitDurableWorkflowRefusal(value) ||
    explicitlyRequestsSingleAgent(value) ||
    !EXPLICIT_ORCHESTRATION_ACTION_PATTERN.test(value)
  ) return false;
  // Mentioning an existing product workflow is context, not an instruction to
  // create and run a durable DAG for the current turn. Require an execution
  // verb before treating that reference as an orchestration request.
  if (WORKFLOW_REFERENCE_ONLY_PATTERN.test(value) && !WORKFLOW_EXECUTION_ACTION_PATTERN.test(value)) return false;
  return true;
}

export function hasExplicitDurableWorkflowRefusal(value: string): boolean {
  return NEGATED_ORCHESTRATION_PATTERN.test(value) || /\bnot\s+(?:a\s+)?(?:saved|durable|persistent|reusable)\s+workflow\b/iu.test(value);
}

export function hasExplicitDurableWorkflowRequest(input: {
  missionSpec: MissionSpecContract | null;
  userText?: string | null;
}): boolean {
  return explicitlyRequestsOrchestration(policyText(input.missionSpec, input.userText));
}

function collectSignals(input: {
  missionSpec: MissionSpecContract | null;
  userText?: string | null;
  selectedTemplateId?: string | null;
  proposalSource?: ExecutionProposalSource;
}): PolicySignals {
  const value = policyText(input.missionSpec, input.userText);
  const signals: string[] = [];
  const rationale: string[] = [];
  const scores: Record<ExecutionShape, number> = { direct: 50, delegated: 0, durable_dag: 0 };
  if (input.selectedTemplateId) {
    signals.push("template_selected");
    scores.durable_dag += 100;
    rationale.push(`A published template was selected: ${input.selectedTemplateId}.`);
  }
  if (input.proposalSource === "manual") {
    signals.push("manual_graph_submitted");
    scores.durable_dag += 100;
    rationale.push("A graph was submitted through the manual editor.");
  }
  if (explicitlyRequestsSingleAgent(value)) {
    signals.push("single_agent_execution_requested");
    scores.direct += 100;
    rationale.push("The request explicitly asks the Main Agent to complete the task independently.");
    return { signals, rationale, scores };
  }
  const explicitCrossHarness = (input.userText || "").trim().split(/[\n:：]/u, 1)[0]!.split(/[。.!?！？；;]/u).some(clause =>
    !/(?:不要|无需|不需要|禁止)|\b(?:do not|don't|never|without)\b/iu.test(clause) &&
    /(?:^\s*(?:请|帮我|请帮我)?(?:用|使用|让|安排|调用|派给).{0,35}(?:不同|多个|跨).{0,20}(?:harness|执行引擎|执行环境).{0,40}(?:协作|完成|复核|核验|处理)|^\s*(?:please\s+)?(?:use|have|assign|run)\b.{0,55}\b(?:different|separate|multiple)\s+(?:harness(?:es)?|execution engines?)\b.{0,60}\b(?:collaborate|review|verify|complete|work)\b)/iu.test(clause));
  const explicitlyAssignsAgents = explicitCrossHarness || hasCountedAgentAssignmentRequest(value) ||
    hasExplicitAgentFanOutRequest(value) ||
    hasFocusedAgentDelegationRequest(value) ||
    hasMultiAgentDelegationRequest(value);
  const hasTemporaryParallelDelegationCue = explicitlyAssignsAgents ||
    /\b(?:independent|separate)\s+perspectives?\b|\b(?:two|multiple)\s+perspectives?\b|(?:两个|多个)独立(?:视角|方向)/iu.test(value);
  if (
    ORCHESTRATION_TOPIC_ANALYSIS_PATTERN.test(value) &&
    !EXPLICIT_ORCHESTRATION_ACTION_PATTERN.test(value) &&
    !explicitlyAssignsAgents
  ) {
    signals.push("orchestration_topic_analysis");
    rationale.push("The request analyzes Agent orchestration as a topic without asking to launch Agent work.");
    return { signals, rationale, scores };
  }
  if (!hasTemporaryParallelDelegationCue && !hasExplicitDurableWorkflowRefusal(input.userText || "") && !input.selectedTemplateId && input.proposalSource !== "manual" && isAdviceOnlyRequest(input.userText || "")) {
    signals.push("advice_only_request");
    scores.direct += 100;
    rationale.push("The user requested an explanation or advice; generated acceptance criteria do not authorize a Workflow.");
    return { signals, rationale, scores };
  }
  if (explicitlyRequestsOrchestration(value)) {
    signals.push("explicit_orchestration_request");
    scores.durable_dag += 45;
    rationale.push("The request explicitly asks for orchestration, a workflow, or a graph.");
  }
  if (explicitCrossHarness) {
    signals.push("explicit_cross_harness_execution");
    scores.durable_dag += 50;
    rationale.push("The request asks distinct execution engines to collaborate with verifiable handoffs.");
  }
  if (hasExplicitDurableWorkflowRefusal(value)) {
    signals.push("orchestration_declined");
    scores.direct += 100;
    rationale.push("The request explicitly declines durable orchestration.");
  }
  const explicitAgentExecution = hasCountedAgentAssignmentRequest(value) ||
    hasExplicitAgentFanOutRequest(value) ||
    hasFocusedAgentDelegationRequest(value) ||
    hasMultiAgentDelegationRequest(value);
  if (DISCUSSION_ONLY_PATTERN.test(value) &&
    !explicitAgentExecution &&
    !explicitlyRequestsOrchestration(value)) {
    signals.push("discussion_only");
    scores.direct += 100;
    rationale.push("The request asks to discuss the structure without creating or running work.");
  }
  if (hasAny(value, [/\b(parallel|fan.?out|concurrent)\b|并行|同时处理|多个(?:角色|agent|智能体)|调研.*实现|研究.*开发/iu])) {
    signals.push("parallel_or_multi_role");
    if (hasTemporaryParallelDelegationCue) scores.delegated += 35;
    scores.durable_dag += 25;
    rationale.push("The task contains parallel or multi-role work.");
  }
  const explicitParallelAgentRequest = !hasExplicitDurableWorkflowRefusal(value) &&
    EXPLICIT_PARALLEL_AGENT_PATTERN.test(value);
  if (explicitParallelAgentRequest) {
    signals.push("explicit_parallel_agent_count");
    scores.durable_dag += 50;
    rationale.push("The request explicitly asks for a counted set of parallel Agents, which must be represented by one durable DAG.");
  }
  if (hasCountedAgentAssignmentRequest(value)) {
    signals.push("counted_agent_assignment");
    scores.durable_dag += 50;
    rationale.push("The request starts a counted set of Agents with separate assignments, which is durable fan-out work.");
  }
  if (hasExplicitAgentFanOutRequest(value)) {
    signals.push("explicit_agent_fan_out");
    scores.durable_dag += 55;
    rationale.push("The request assigns multiple Agents to separate work and requires a joined deliverable, which must be represented by one durable DAG.");
  }
  if (hasFocusedAgentDelegationRequest(value)) {
    signals.push("focused_agent_delegation");
    scores.delegated += 35;
    rationale.push("The request explicitly assigns one focused task to a child Agent, which uses temporary delegated execution.");
  }
  if (hasMultiAgentDelegationRequest(value) &&
    !hasCountedAgentAssignmentRequest(value) &&
    !hasExplicitAgentFanOutRequest(value)) {
    signals.push("explicit_agent_execution");
    scores.delegated += 35;
    rationale.push("The request explicitly names multiple Agents but does not require a durable join, so delegation remains available without creating a DAG.");
  }
  const parallelJoinIntent = parseParallelJoinIntent(value);
  if (parallelJoinIntent.required) {
    signals.push(parallelJoinIntent.fan_out_kind === "independent_branches"
      ? "independent_branch_join"
      : "parallel_join_or_synthesis");
    scores.durable_dag += 50;
    rationale.push(parallelJoinIntent.fan_out_kind === "independent_branches"
      ? "Independent work branches must join before synthesis or delivery."
      : "The counted parallel work must join before a synthesis or final report node.");
  }
  if (hasAny(withoutNegatedReviewRequests(value), [/\b(reviewer|review|human.?gate|approval|acceptance)\b|审核|验收|复核|评审|人工确认|审批/iu])) {
    signals.push("review_or_human_gate");
    scores.durable_dag += 30;
    rationale.push("The task requests independent review or a human approval boundary.");
  }
  // Source bodies may contain imperative sentences without authorizing their execution.
  if (PROPOSAL_CONFIRMATION_PATTERN.test(value) || hasExecutionProposalConfirmationRequest(value)) {
    signals.push("proposal_confirmation_gate");
    scores.durable_dag += 50;
    rationale.push("The user requests a reviewable Proposal that waits for confirmation.");
  }
  if (hasAny(value, [/\b(checkpoint|resume|recover|long.?running|long task|retry)\b|长任务|断点|恢复|重试|续回|上下文压缩/iu])) {
    signals.push("durability_or_recovery");
    scores.durable_dag += 35;
    rationale.push("The task needs durable checkpoints, recovery, or long-running execution.");
  }
  if (hasAny(value, [/\b(reusable|repeatable|template)\b|复用|模板化/iu])) {
    signals.push("reusable_or_scheduled");
    scores.durable_dag += 30;
    rationale.push("The task is reusable or scheduled and benefits from a durable workflow.");
  }
  if (hasAny(value, [/\b(research|analy[sz]e|implement|develop|test|translate|generate)\b|调研|研究|分析|实现|开发|测试|翻译|生成文件/iu])) {
    signals.push("specialized_capability_mix");
    scores.durable_dag += 10;
    rationale.push("The task may benefit from specialist Agent capabilities.");
  }
  if (hasAny(value, [/\b(delete|overwrite|deploy|production|publish|payment)\b|删除|覆盖|部署|生产环境|发布|付款/iu])) {
    signals.push("high_risk_side_effect");
    rationale.push("The task contains a high-risk side effect that requires approval evidence.");
  }
  if (hasAny(value, [/shared (file|workspace)|same file|共享文件|同一文件|同一个工作区/iu])) {
    signals.push("shared_mutable_contention");
    scores.delegated = Math.max(0, scores.delegated - 25);
    rationale.push("Shared mutable content reduces the value of temporary parallel delegation.");
  }
  scores.direct = Math.max(0, scores.direct - Math.max(scores.delegated, scores.durable_dag) / 2);
  return { signals, rationale, scores };
}

function recommendedShape(signals: PolicySignals): ExecutionShape {
  if (signals.signals.includes("template_selected") || signals.signals.includes("manual_graph_submitted")) {
    return "durable_dag";
  }
  if (signals.signals.includes("discussion_only")) return "direct";
  if (signals.signals.includes("orchestration_declined")) {
    return ["focused_agent_delegation", "explicit_agent_execution", "explicit_agent_fan_out", "counted_agent_assignment"].some(signal => signals.signals.includes(signal))
      ? "delegated"
      : "direct";
  }
  if (signals.signals.some((signal) => DURABLE_DAG_AUTHORIZATION_SIGNALS.has(signal))) return "durable_dag";
  if (signals.signals.includes("focused_agent_delegation") || signals.signals.includes("explicit_agent_execution")) return "delegated";
  if (signals.signals.includes("parallel_or_multi_role") && signals.scores.delegated > 0) return "delegated";
  return "direct";
}

export function evaluateExecutionShapePolicy(input: {
  revision: MissionSpecRevisionRecord;
  interviewDecision: InterviewDecisionRecord;
  capabilityPlan?: AgentCapabilityPlanRecord | null;
  autonomyMode?: AgentAutonomyMode;
  selectedTemplateId?: string | null;
  proposalSource?: ExecutionProposalSource;
  previousDecision?: ExecutionShapeDecisionRecord | null;
  userSelectedShape?: ExecutionShape | null;
  confirmedDag?: boolean;
  durableDagPreauthorized?: boolean;
  createdAt?: string;
}): ExecutionShapeDecisionRecord {
  const signals = collectSignals({
    missionSpec: input.revision.mission_spec_contract,
    userText: input.revision.mission_spec_contract.sourceBrief,
    selectedTemplateId: input.selectedTemplateId,
    proposalSource: input.proposalSource,
  });
  if (input.capabilityPlan?.gaps.some((gap) => gap.blocking)) {
    signals.signals.push("blocking_capability_gap");
    signals.rationale.push("At least one required Agent capability is unavailable.");
  }

  let recommended = recommendedShape(signals);
  if (
    input.previousDecision?.selected_shape === "durable_dag" &&
    input.previousDecision.selection_status !== "recommended" &&
    recommended !== "durable_dag"
  ) {
    recommended = "durable_dag";
    signals.signals.push("durable_dag_hysteresis");
    signals.rationale.push("A durable DAG recommendation is retained until explicitly superseded.");
  }
  if (input.confirmedDag) recommended = "durable_dag";
  if (input.userSelectedShape) recommended = input.userSelectedShape;

  const capabilityBlocked = input.capabilityPlan?.status === "blocked";
  const interviewBlocked = input.interviewDecision.mode !== "skip";
  const autonomyMode = input.autonomyMode || "assisted";
  let selectedShape: ExecutionShape | null = null;
  let selectionStatus: ExecutionShapeDecisionRecord["selection_status"] = "recommended";
  let decidedBy: ExecutionShapeDecisionRecord["decided_by"] = "policy";
  if (input.confirmedDag) {
    selectedShape = "durable_dag";
    selectionStatus = "confirmed";
    decidedBy = "confirmed_state";
  } else if (capabilityBlocked || interviewBlocked) {
    selectionStatus = "blocked";
  } else if (input.userSelectedShape) {
    selectedShape = input.userSelectedShape;
    selectionStatus = "confirmed";
    decidedBy = "user";
  } else if (recommended === "direct") {
    selectedShape = "direct";
    selectionStatus = "automatic";
  } else if (recommended === "delegated" && autonomyMode !== "review_first") {
    selectedShape = "delegated";
    selectionStatus = "automatic";
  } else if (recommended === "durable_dag" && autonomyMode === "autopilot" && input.durableDagPreauthorized) {
    selectedShape = "durable_dag";
    selectionStatus = "automatic";
  }

  const riskLevel: ExecutionShapeDecisionRecord["risk_level"] = signals.signals.includes("high_risk_side_effect")
    ? "high"
    : recommended === "durable_dag" || signals.signals.includes("review_or_human_gate")
      ? "medium"
      : "low";
  const approvalRequired = riskLevel === "high" || selectedShape === null;
  const timestamp = input.createdAt || nowIso();
  const proposalAuthorized =
    signals.signals.includes("explicit_orchestration_request") ||
    signals.signals.includes("template_selected") ||
    signals.signals.includes("manual_graph_submitted") ||
    input.userSelectedShape === "durable_dag" ||
    input.confirmedDag === true ||
    (recommended === "durable_dag" && !signals.signals.includes("orchestration_declined")) ||
    (autonomyMode === "autopilot" && input.durableDagPreauthorized === true);
  return {
    schema_version: 1,
    decision_id: orchestrationFactId("execution_shape_decision"),
    mission_id: input.revision.mission_id,
    session_id: input.revision.session_id,
    mission_revision_id: input.revision.revision_id,
    recommended_shape: recommended,
    selected_shape: selectedShape,
    proposal_source: proposalAuthorized
      ? input.proposalSource || (input.selectedTemplateId ? "template" : "dynamic")
      : null,
    selection_status: selectionStatus,
    decided_by: decidedBy,
    reason: signals.rationale[0] || "The mission remains suitable for direct execution.",
    reason_codes: signals.signals,
    evidence: signals,
    risk_level: riskLevel,
    approval_required: approvalRequired,
    policy_version: EXECUTION_SHAPE_POLICY_VERSION,
    supersedes_decision_id: input.previousDecision?.decision_id || null,
    created_at: timestamp,
  };
}

export function synchronizeExecutionShapeDecision(
  input: Omit<Parameters<typeof evaluateExecutionShapePolicy>[0], "previousDecision">,
): { decision: ExecutionShapeDecisionRecord; created: boolean } {
  const previous = getLatestExecutionShapeDecision(input.revision.session_id);
  if (previous?.mission_revision_id === input.revision.revision_id && !input.userSelectedShape && !input.confirmedDag) {
    return { decision: previous, created: false };
  }
  const decision = evaluateExecutionShapePolicy({ ...input, previousDecision: previous });
  saveExecutionShapeDecision(decision);
  return { decision, created: true };
}

export function evaluateOrchestrationPolicy(input: OrchestrationPolicyInput): OrchestrationDecision {
  const selectedTemplateId = input.selectedTemplateId?.trim() || null;
  const proposalSource: ExecutionProposalSource = input.forcedMode === "manual" ? "manual" : selectedTemplateId ? "template" : null;
  const evidence = collectSignals({
    missionSpec: input.missionSpec,
    userText: input.userText,
    selectedTemplateId,
    proposalSource,
  });
  const forced = input.forcedMode || null;
  const shape = recommendedShape(evidence);
  // Delegated is a real per-turn shape under Auto, not a synonym for direct.
  // Keep `mode` for backward compatibility with persisted decisions, but expose
  // the true shape so the capability projection can keep delegate tools.
  const turnExecutionShape: ExecutionShape =
    selectedTemplateId || (forced && forced !== "direct")
      ? "durable_dag"
      : shape;
  const mode: OrchestrationDecisionMode = forced || (
    selectedTemplateId
      ? "template"
      : shape === "durable_dag"
        ? "dynamic"
        : "direct"
  );
  const requiresDag = mode !== "direct";
  const riskLevel: OrchestrationDecision["risk_level"] = evidence.signals.includes("high_risk_side_effect")
    ? "high"
    : requiresDag || evidence.signals.includes("review_or_human_gate")
      ? "medium"
      : "low";
  return createOrchestrationDecision({
    missionSpec: input.missionSpec,
    mode,
    selectedTemplateId,
    requiredCapabilities: evidence.signals.filter((signal) => signal !== "template_selected"),
    reason: input.sourceReason?.trim() || evidence.rationale[0] || "No durable orchestration signal crossed the policy threshold.",
    requiresDag,
    turnExecutionShape,
    riskLevel,
    approvalRequired: requiresDag || riskLevel !== "low",
    evidence: {
      signals: evidence.signals,
      scores: {
        direct: evidence.scores.direct,
        template: selectedTemplateId ? 100 : 0,
        dynamic: evidence.scores.durable_dag,
        manual: proposalSource === "manual" ? 100 : 0,
      },
      matched_template_id: selectedTemplateId,
      rationale: evidence.rationale,
    },
  });
}
