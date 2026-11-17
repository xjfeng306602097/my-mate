

import { getRuntimeWorkspaceChangeSet } from "../runtime/workspace-change-set.js";
import { getConversationCodingTransaction } from "../conversation-coding-workspace.js";

import { agentDagAcceptanceGate } from "../agent-dag-delivery.js";

import { hasExplicitDurableWorkflowRefusal } from "../orchestration-policy.js";

import { listSessionMessages } from "../session-message-store.js";

import { runJsonStorageTransaction } from "../storage-backend.js";

import { type ConversationProviderEvidence } from "../conversation-provider.js";

import { routeConversationIntent } from "../conversation-intent-router.js";

import { getLatestTaskCheckpoint, listTaskCheckpoints, transitionTaskCheckpoint } from "../task-checkpoint-store.js";

import { getSession, listSessions, saveSession } from "../session-store.js";

import { getAgentRun } from "../agent-runtime-store.js";

import { getAgentDag, getAgentTask, listAgentDagGates, listAgentResults } from "../agent-orchestration-store.js";

import type { OrchestrationDecision, SessionRecord, SessionMessageRecord } from "../types.js";
import { isPlainObject, nowIso } from "../utils.js";

import { settleCompletedDirectConversationTask, getSessionMetadataObject, getSessionRouteStaleState } from "./session-state.js";
import { buildSessionThreadMessages } from "./session-summary.js";

export function workspaceChangeSetAcceptanceGate(changeSet: ReturnType<typeof getRuntimeWorkspaceChangeSet>): { allowed: boolean; reason: string | null } {
  if (!changeSet?.session_id) return { allowed: true, reason: null };
  const linkedSession = getSession(changeSet.session_id);
  const linkedChangeSetId = typeof linkedSession?.metadata?.latest_workspace_change_set_id === "string"
    ? linkedSession.metadata.latest_workspace_change_set_id
    : null;
  const linkedDagId = linkedChangeSetId === changeSet.change_set_id && typeof linkedSession?.metadata?.workspace_change_set_agent_dag_id === "string"
    ? linkedSession.metadata.workspace_change_set_agent_dag_id
    : null;
  const decision = linkedSession?.metadata?.orchestration_decision;
  const checkpointRoute = getLatestTaskCheckpoint(changeSet.session_id)?.route_profile;
  const directRoute = isPlainObject(decision) && decision.requires_dag === false || checkpointRoute?.orchestration_decision.requires_dag === false;
  const dagId = linkedDagId || (changeSet.origin === "conversation" && !directRoute &&
    typeof linkedSession?.metadata?.latest_agent_dag_id === "string" ? linkedSession.metadata.latest_agent_dag_id : null);
  if (dagId) {
    const dag = getAgentDag(linkedSession?.workspace_id || "default", dagId);
    return dag ? agentDagAcceptanceGate(dag) : { allowed: false, reason: "The Agent DAG acceptance record is unavailable." };
  }
  // Generated artifact batches have their own Desktop review boundary. They
  // are staged before publication and do not represent a direct task result,
  // so a task checkpoint contract must not block the artifact approval flow.
  if (changeSet.origin === "artifact") return { allowed: true, reason: null };
  if (changeSet.origin === "conversation") {
    // Conversation coding Change Sets are created only after the governed
    // workspace transaction reaches its durable review boundary. The Task
    // checkpoint remains waiting_human until Desktop applies the reviewed
    // files, so requiring checkpoint=completed here would deadlock the
    // normal change-review flow.
    const transaction = getConversationCodingTransaction(changeSet.session_id);
    if (transaction?.status === "awaiting_review" && transaction.change_set_id === changeSet.change_set_id) {
      return { allowed: true, reason: null };
    }
  }
  if (!dagId) {
    // Direct/provider work has no Agent DAG to supply acceptance evidence.
    // Fail closed unless the persisted checkpoint contains a completed,
    // satisfied completion contract. A pending Change Set by itself is not
    // proof that the requested task finished successfully.
    const checkpoint = getLatestTaskCheckpoint(changeSet.session_id);
    const checkpointStatus = String(checkpoint?.status || "").toLowerCase();
    const contractStatus = isPlainObject(checkpoint?.provider_state) && isPlainObject(checkpoint.provider_state.completion_contract)
      ? String(checkpoint.provider_state.completion_contract.status || "").toLowerCase()
      : "";
    const orchestrationDecision = isPlainObject(linkedSession?.metadata?.orchestration_decision)
      ? linkedSession.metadata.orchestration_decision
      : null;
    // Legacy runtime Change Sets are already governed by the Run boundary;
    // direct conversation Change Sets are identified by the persisted
    // requires_dag=false decision and must use the checkpoint contract.
    if (changeSet.origin === "runtime" && orchestrationDecision === null) {
      return { allowed: true, reason: null };
    }
    if (checkpointStatus !== "completed" || contractStatus !== "satisfied") {
      return {
        allowed: false,
        reason: "The direct task has not produced a completed, satisfied acceptance contract.",
      };
    }
    return { allowed: true, reason: null };
  }
  const dag = getAgentDag(linkedSession?.workspace_id || "default", dagId);
  return dag ? agentDagAcceptanceGate(dag) : { allowed: false, reason: "The Agent DAG acceptance record is unavailable." };
}

export function reconcilePersistedConversationCompletions(selectedSession?: SessionRecord, startedBefore?: string): number {
  let reconciled = 0;
  for (const session of selectedSession ? [selectedSession] : listSessions()) {
    const latestCheckpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
    if (startedBefore && latestCheckpoint && latestCheckpoint.updated_at >= startedBefore) continue;
    if (latestCheckpoint?.status === "completed" &&
      ["draft", "planning", "ready_to_run"].includes(session.status) &&
      session.metadata.subagent !== true) {
      const messages = listSessionMessages(session.session_id);
      const latestUser = messages.filter((message) => message.role === "user").at(-1);
      const assistant = messages.find((message) => message.message_id === latestCheckpoint.source_assistant_message_id);
      const contract = assistant?.content.completion_contract as ConversationProviderEvidence["completion_contract"] | undefined;
      if (latestUser?.message_id === latestCheckpoint.source_user_message_id &&
        assistant?.role === "orchestrator" && assistant.kind === "text" &&
        contract?.status === "satisfied" && !contract.failed_action_ids?.length &&
        settleCompletedDirectConversationTask({
          sessionId: session.session_id, session, checkpoint: latestCheckpoint, completionContract: contract,
        })) {
        saveSession(session);
        reconciled += 1;
      }
    }
    for (const checkpoint of listTaskCheckpoints(session.session_id, session.workspace_id)) {
    const completedChildAtLoopLimit = checkpoint.checkpoint_id === latestCheckpoint?.checkpoint_id &&
      checkpoint.status === "resumable" && ["tool_round_limit", "continuation_limit"].includes(checkpoint.reason) &&
      session.metadata.subagent === true && session.status === "completed";
    if ((checkpoint.status !== "in_progress" && !completedChildAtLoopLimit) || !checkpoint.source_assistant_message_id) continue;
    const assistantMessage = listSessionMessages(checkpoint.session_id)
      .find((message) => message.message_id === checkpoint.source_assistant_message_id);
    if (!assistantMessage || assistantMessage.role !== "orchestrator" || assistantMessage.kind !== "text") continue;
    const content = assistantMessage.content || {};
    const messageContract = isPlainObject(content.completion_contract)
      ? content.completion_contract as { status?: unknown; failed_action_ids?: unknown[]; awaiting_user_reply?: unknown }
      : null;
    const checkpointContract = checkpoint.provider_state?.completion_contract;
    const finishReason = content.finish_reason || checkpoint.provider_state?.finish_reason;
    if (
      messageContract?.status !== "satisfied" ||
      checkpointContract?.status !== "satisfied" ||
      finishReason !== "stop" ||
      (messageContract.failed_action_ids?.length || checkpointContract.failed_action_ids.length) > 0 ||
      messageContract.awaiting_user_reply === true ||
      checkpointContract.awaiting_user_reply === true
    ) continue;
    if (completedChildAtLoopLimit) {
      const workspaceId = session.workspace_id || "default";
      const task = typeof session.metadata.agent_task_id === "string"
        ? getAgentTask(workspaceId, session.metadata.agent_task_id) : null;
      const dag = typeof session.metadata.agent_dag_id === "string"
        ? getAgentDag(workspaceId, session.metadata.agent_dag_id) : null;
      const node = dag?.nodes.find((candidate) => candidate.task_id === task?.task_id);
      const result = task ? listAgentResults(task.task_id).at(-1) : null;
      const run = result ? getAgentRun(result.agent_run_id) : null;
      const latestUser = listSessionMessages(session.session_id).filter((message) => message.role === "user").at(-1);
      if (!dag || task?.status !== "completed" || node?.status !== "completed" ||
        result?.status !== "completed" || result.verification.status !== "verified" ||
        result.summary !== content.text || run?.status !== "completed" || run.session_id !== session.session_id ||
        run.agent_run_id !== session.metadata.parent_agent_run_id ||
        latestUser?.message_id !== checkpoint.source_user_message_id ||
        listAgentDagGates(workspaceId, dag.dag_id).some((gate) => gate.node_id === node.node_id && gate.status === "pending")) continue;
    }
    runJsonStorageTransaction(() => {
      const reconciling = checkpoint.status === "resumable" ? transitionTaskCheckpoint(checkpoint, {
        status: "in_progress", reason: "server_restart",
        detail: "Startup recovery is reconciling a completed child result without Provider replay.",
        autoResumeEligible: false,
      }) : checkpoint;
      transitionTaskCheckpoint(reconciling, {
        status: "completed",
        reason: "turn_completed",
        detail: "Startup recovery found a persisted terminal Provider response; replay was suppressed.",
        sourceAssistantMessageId: assistantMessage.message_id,
        nextAction: null,
        autoResumeEligible: false,
        completionContract: checkpointContract,
      });
    });
    if (session.status !== "completed") {
      session.status = "completed";
      session.updated_at = nowIso();
      saveSession(session);
    }
    reconciled += 1;
    }
  }
  return reconciled;
}

export function normalizeTextForIntent(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function includesIntentFragment(text: string, fragments: string[]): boolean {
  return fragments.some((fragment) => text.includes(fragment));
}

export function detectSessionMessageIntent(userText: string): {
  intent:
    | "capture_goal"
    | "clarify"
    | "add_constraint"
    | "ask_draft"
    | "ask_plan"
    | "ask_revise"
    | "ask_confirm"
    | "ask_run";
  directiveText: string | null;
} {
  const normalized = normalizeTextForIntent(userText);
  const asksDraft =
    /(^|\b)(draft dag|draft workflow|璧疯崏dag|璧疯崏宸ヤ綔娴亅鍏堝嚭dag|鐢熸垚dag鑽夋)(\b|$)/i.test(userText);
  if (asksDraft) {
    return { intent: "ask_draft", directiveText: null };
  }

  const asksPlan =
    /(^|\b)(create plan|make a plan|plan this|鍑烘柟妗坾鐢熸垚鏂规|寮€濮嬭鍒抾缁欐垜鏂规|涓ゅ鏂规|plan options)(\b|$)/i.test(
      userText,
    );
  if (asksPlan) {
    return { intent: "ask_plan", directiveText: null };
  }

  const asksRun =
    /(^|\b)(run this|start run|execute now|launch run|鐩存帴鎵ц|寮€濮嬫墽琛寍杩愯杩欎釜鏂规)(\b|$)/i.test(userText);
  if (asksRun) {
    return { intent: "ask_run", directiveText: null };
  }

  const asksConfirm =
    /(^|\b)(confirm plan|confirm this|閿佸畾鏂规|纭鏂规|纭杩欎釜鏂规)(\b|$)/i.test(userText);
  if (asksConfirm) {
    return { intent: "ask_confirm", directiveText: null };
  }

  const revisePrefixes = [
    "revise plan:",
    "revise:",
    "淇敼鏂规:",
    "璋冩暣鏂规:",
    "璋冩暣璁″垝:",
    "淇鏂规:",
  ];
  const matchedPrefix = revisePrefixes.find((prefix) =>
    normalizeTextForIntent(userText).startsWith(normalizeTextForIntent(prefix)),
  );
  if (matchedPrefix) {
    return {
      intent: "ask_revise",
      directiveText: userText.slice(matchedPrefix.length).trim() || userText.trim(),
    };
  }

  const asksRevise =
    /(^|\b)(revise|adjust|change the plan|淇敼|璋冩暣|淇)(\b|$)/i.test(userText) &&
    /plan|鏂规|璁″垝|workflow|dag/i.test(userText);
  if (asksRevise) {
    return { intent: "ask_revise", directiveText: userText.trim() };
  }

  const looksConstraint =
    /(must|should|need to|don't|do not|without|include|exclude|tone|audience|deadline|budget|闇€瑕亅蹇呴』|涓嶈|鍖呭惈|鎺掗櫎|鍙ｅ惢|鍙椾紬|鎴|棰勭畻)/i.test(
      userText,
    );
  if (looksConstraint) {
    return { intent: "add_constraint", directiveText: null };
  }

  if (userText.trim().length <= 120) {
    return { intent: "clarify", directiveText: null };
  }

  return { intent: "capture_goal", directiveText: null };
}

export function detectSessionMessageIntentRefined(userText: string): {
  intent:
    | "capture_goal"
    | "clarify"
    | "ask_status"
    | "add_constraint"
    | "ask_draft"
    | "ask_plan"
    | "ask_revise"
    | "ask_confirm"
    | "ask_run";
  directiveText: string | null;
} {
  const normalized = normalizeTextForIntent(userText);
  if (!normalized) {
    return { intent: "clarify", directiveText: null };
  }

  const asksStatus = includesIntentFragment(normalized, [
    "what is the progress",
    "what's the progress",
    "status now",
    "current status",
    "where are we",
    "where is this at",
    "what changed",
    "what changed in the mission",
    "next best move",
    "next move",
    "what should we do next",
    "summarize what changed",
    "give me the progress",
    "progress now",
    "\u8fdb\u5ea6",
    "\u73b0\u5728\u5230\u54ea\u4e86",
    "\u76ee\u524d\u600e\u4e48\u6837",
    "\u73b0\u5728\u600e\u4e48\u6837",
    "\u4e0b\u4e00\u6b65",
    "\u63a5\u4e0b\u6765\u600e\u4e48\u505a",
    "\u603b\u7ed3\u4e0b\u53d8\u5316",
    "\u8bf4\u4e0b\u73b0\u5728\u72b6\u6001",
  ]);
  if (asksStatus) {
    return { intent: "ask_status", directiveText: null };
  }

  const asksDraft = includesIntentFragment(normalized, [
    "draft dag",
    "draft the dag",
    "draft workflow",
    "draft the workflow",
    "generate dag draft",
    "create dag draft",
    "dag draft",
    "\u8d77\u8349dag",
    "\u751f\u6210dag",
    "\u8349\u62dfdag",
    "\u5de5\u4f5c\u6d41\u8349\u6848",
  ]);
  if (asksDraft) {
    return { intent: "ask_draft", directiveText: null };
  }

  const asksPlan = includesIntentFragment(normalized, [
    "create plan",
    "make a plan",
    "plan this",
    "build a plan",
    "plan options",
    "compare plans",
    "compare plan options",
    "full plan",
    "alternative plan",
    "alternative plans",
    "\u751f\u6210\u65b9\u6848",
    "\u51fa\u65b9\u6848",
    "\u8ba1\u5212\u65b9\u6848",
    "\u4e24\u5957\u65b9\u6848",
    "\u6bd4\u8f83\u65b9\u6848",
  ]);
  if (asksPlan) {
    return { intent: "ask_plan", directiveText: null };
  }

  const asksRun = includesIntentFragment(normalized, [
    "run this",
    "run the plan",
    "start run",
    "execute now",
    "execute this",
    "execute this plan",
    "launch run",
    "start execution",
    "\u76f4\u63a5\u6267\u884c",
    "\u5f00\u59cb\u6267\u884c",
    "\u5f00\u59cb\u8fd0\u884c",
    "\u8fd0\u884c\u8fd9\u4e2a\u65b9\u6848",
  ]);
  if (asksRun) {
    return { intent: "ask_run", directiveText: null };
  }

  const asksConfirm = includesIntentFragment(normalized, [
    "confirm plan",
    "confirm this",
    "confirm this plan",
    "lock this plan",
    "lock the plan",
    "\u786e\u8ba4\u65b9\u6848",
    "\u786e\u8ba4\u8fd9\u4e2a\u65b9\u6848",
    "\u9501\u5b9a\u65b9\u6848",
    "\u9501\u5b9a\u8ba1\u5212",
  ]);
  if (asksConfirm) {
    return { intent: "ask_confirm", directiveText: null };
  }

  const revisePrefixes = [
    "revise plan:",
    "revise:",
    "adjust plan:",
    "change plan:",
    "\u4fee\u6539\u65b9\u6848:",
    "\u8c03\u6574\u65b9\u6848:",
    "\u8c03\u6574\u8ba1\u5212:",
    "\u4fee\u8ba2\u65b9\u6848:",
  ];
  const matchedPrefix = revisePrefixes.find((prefix) => normalized.startsWith(normalizeTextForIntent(prefix)));
  if (matchedPrefix) {
    return {
      intent: "ask_revise",
      directiveText: userText.slice(matchedPrefix.length).trim() || userText.trim(),
    };
  }

  const asksRevise =
    (/(^|\b)(revise|adjust|rework|modify|change the plan)(\b|$)/i.test(userText) ||
      includesIntentFragment(normalized, [
        "\u4fee\u6539",
        "\u8c03\u6574",
        "\u4fee\u8ba2",
        "\u91cd\u65b0\u89c4\u5212",
      ])) &&
    (/(^|\b)(plan|workflow|dag|route)(\b|$)/i.test(userText) ||
      includesIntentFragment(normalized, ["\u65b9\u6848", "\u8ba1\u5212", "\u6d41\u7a0b"]));
  if (asksRevise) {
    return { intent: "ask_revise", directiveText: userText.trim() };
  }

  const asksQuestion =
    /[?]\s*$/.test(userText.trim()) ||
    /^(what|which|how|why|when|where|who|can we|could we|should we|do we|is it|are we|what if|how about)\b/i.test(
      normalized,
    ) ||
    includesIntentFragment(normalized, [
      "\u4e0b\u4e00\u6b65",
      "\u63a5\u4e0b\u6765",
      "\u600e\u4e48",
      "\u5982\u4f55",
      "\u4e3a\u4ec0\u4e48",
      "\u662f\u5426",
      "\u8981\u4e0d\u8981",
    ]);
  if (asksQuestion) {
    return { intent: "clarify", directiveText: null };
  }

  const startsWithConstraintVerb =
    /^(keep|make|add|include|exclude|avoid|focus|highlight|surface|use|target|limit|cap)\b/i.test(normalized) ||
    includesIntentFragment(normalized, [
      "\u4fdd\u6301",
      "\u52a0\u4e0a",
      "\u8865\u5145",
      "\u5305\u542b",
      "\u6392\u9664",
      "\u4e0d\u8981",
      "\u907f\u514d",
      "\u7a81\u51fa",
      "\u5f3a\u8c03",
      "\u805a\u7126",
      "\u63a7\u5236\u5728",
    ]);
  const mentionsConstraintDetail = includesIntentFragment(normalized, [
    "keep it",
    "keep the",
    "make it",
    "make the",
    "must be",
    "need to",
    "needs to",
    "without",
    "do not",
    "don't",
    "tone",
    "audience",
    "deadline",
    "budget",
    "call to action",
    "cta",
    "top 3",
    "next action",
    "next actions",
    "risk",
    "risks",
    "concise",
    "crisp",
    "practical",
    "warm",
    "direct",
    "low fluff",
    "surface",
    "highlight",
    "focus on",
    "success criteria",
    "deliverable",
    "wording",
    "\u53d7\u4f17",
    "\u53e3\u543b",
    "\u8bed\u6c14",
    "\u622a\u6b62",
    "\u9884\u7b97",
    "\u98ce\u9669",
    "\u884c\u52a8",
    "\u7b80\u6d01",
    "\u76f4\u63a5",
    "\u4ea4\u4ed8\u7269",
      "\u7a81\u51fa",
      "\u5f3a\u8c03",
    ]);
  const looksLikeStatusQuestion = includesIntentFragment(normalized, [
    "what is the progress",
    "what's the progress",
    "status now",
    "current status",
    "where are we",
    "where is this at",
    "what changed",
    "next best move",
    "next move",
    "what should we do next",
    "summarize what changed",
    "give me the progress",
    "progress now",
    "\u8fdb\u5ea6",
    "\u73b0\u5728\u5230\u54ea\u4e86",
    "\u73b0\u5728\u600e\u4e48\u6837",
    "\u76ee\u524d\u600e\u4e48\u6837",
  ]);
  if ((startsWithConstraintVerb || mentionsConstraintDetail) && !looksLikeStatusQuestion) {
    return { intent: "add_constraint", directiveText: null };
  }

  const looksLikeGoalRefresh =
    /^(prepare|build|create|write|research|design|analyze|review|summarize|produce|generate|organize)\b/i.test(
      normalized,
    ) ||
    includesIntentFragment(normalized, [
      "\u51c6\u5907",
      "\u521b\u5efa",
      "\u751f\u6210",
      "\u64b0\u5199",
      "\u7814\u7a76",
      "\u8bbe\u8ba1",
      "\u5206\u6790",
      "\u603b\u7ed3",
      "\u6574\u7406",
    ]);
  if (looksLikeGoalRefresh) {
    return { intent: "capture_goal", directiveText: null };
  }

  if (userText.trim().length <= 160) {
    return { intent: "clarify", directiveText: null };
  }

  return { intent: "capture_goal", directiveText: null };
}

export function summarizeSessionConstraints(messages: SessionMessageRecord[], currentGoal: string | null): string | null {
  const userTexts = messages
    .filter((message) => message.role === "user" && message.kind === "text")
    .map((message) => (typeof message.content.text === "string" ? message.content.text.trim() : ""))
    .filter((text) => !!text);
  const constraintTexts = userTexts.filter((text) => {
    if (text === currentGoal) {
      return false;
    }
    const intent = routeConversationIntent(text).intent;
    return intent === "add_constraint";
  });
  const constraints = [...new Set(constraintTexts)].slice(-3);
  if (constraints.length === 0) {
    return null;
  }
  return constraints.join(" | ");
}

export function compactText(value: string, maxLength = 140): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trim()}...`;
}

export function inferSessionOpenQuestions(
  sessionId: string,
  session: SessionRecord,
  orchestrationDecision?: OrchestrationDecision | null,
): string[] {
  const messages = buildSessionThreadMessages(sessionId);
  const hasDraft = messages.some((message) => message.kind === "draft_card");
  const hasPlan = messages.some(
    (message) => message.kind === "plan_card" || message.kind === "plan_options_card",
  );
  const metadata = getSessionMetadataObject(session);
  const constraintsSummary =
    typeof metadata.constraints_summary === "string" ? metadata.constraints_summary.trim() : "";
  const workingGoal =
    typeof metadata.working_goal === "string" && metadata.working_goal.trim()
      ? metadata.working_goal.trim()
      : session.current_goal || "";
  const questions: string[] = [];
  const directConversationCanProceed =
    orchestrationDecision?.mode === "direct" &&
    orchestrationDecision.requires_dag === false &&
    !hasPlan;
  if (!directConversationCanProceed && !constraintsSummary && !hasConstraintSignalsInBrief(workingGoal)) {
    questions.push("What constraints or success criteria matter most for this task?");
  }
  if (hasPlan && session.confirmed_plan_revision === null) {
    questions.push("Which plan option should be confirmed for execution?");
  }
  return questions.slice(0, 3);
}

export function isMetaDraftChoiceQuestion(question: string): boolean {
  return /draft a DAG first|go straight to full plan options/i.test(question);
}

export function pickPrimaryOpenQuestion(questions: string[]): string | null {
  for (const question of questions) {
    if (!isMetaDraftChoiceQuestion(question)) {
      return question;
    }
  }
  return null;
}

// A resumed/failed Task may retain an old capture_goal and its unanswered
// brief questions. An explicit request to submit/create/continue the
// workflow is a new routing instruction and must take precedence.
export function isExplicitOrchestrationContinuation(userText: string): boolean {
  if (hasExplicitDurableWorkflowRefusal(userText)) return false;
  const text = normalizeTextForIntent(userText);
  return /(?:\b(?:submit|provide|send|create|generate|propose|draft)\b.{0,80}\b(?:complete|full|entire|final)?\s*(?:plan|dag|workflow|proposal)\b|\b(?:execute|run|continue|resume|proceed)\b.{0,40}\b(?:plan|dag|workflow|proposal|task)\b|(?:提交|提供|创建|生成|提出|起草).{0,40}(?:完整|全部|全套)?\s*(?:方案|dag|工作流|流程方案|提案)|(?:执行|继续|恢复|开始).{0,40}(?:方案|dag|工作流|任务|流程)|(?:按照|按|使用|采用).{0,24}(?:你|您的)?(?:推荐|建议).{0,24}(?:方式|方案|路线|做|执行)|\b(?:use|follow|go with|proceed with)\b.{0,24}\b(?:your|the)\s+(?:recommended|recommendation|suggested)\b)/iu.test(text);
}

export function hasConstraintSignalsInBrief(text: string | null): boolean {
  if (!text) {
    return false;
  }
  const normalized = normalizeTextForIntent(text);
  return includesIntentFragment(normalized, [
    "keep it",
    "keep the",
    "make it",
    "make the",
    "must be",
    "need to",
    "needs to",
    "without",
    "do not",
    "don't",
    "tone",
    "audience",
    "deadline",
    "budget",
    "top 3",
    "next action",
    "next actions",
    "risk",
    "risks",
    "concise",
    "crisp",
    "practical",
    "warm",
    "direct",
    "review",
    "checkpoint",
    "approval",
    "sign-off",
    "parallel",
    "fan-out",
    "multi-agent",
    "safe",
    "safest",
    "compare",
    "route first",
    "show me",
    "include",
    "highlight",
    "focus on",
    "success criteria",
    "deliverable",
    "不要",
    "无需",
    "不需要",
    "只用",
    "仅用",
    "必须",
    "验收",
    "约束",
    "鍙椾紬",
    "鍙ｅ惢",
    "璇皵",
    "鎴",
    "棰勭畻",
    "椋庨櫓",
    "琛屽姩",
    "concise",
    "鐩存帴",
    "deliverable",
    "绐佸嚭",
    "寮鸿皟",
    "瀹℃壒",
    "澶嶆牳",
    "妫€鏌ョ偣",
    "骞惰",
    "澶氳矾",
    "瀹夊叏",
    "绋冲Ε",
  ]);
}

export function hasRouteShapingConstraintCue(text: string | null): boolean {
  if (!text) {
    return false;
  }
  const normalized = normalizeTextForIntent(text);
  return includesIntentFragment(normalized, [
    "research",
    "context collection",
    "discovery",
    "summary",
    "conclusion",
    "recap",
    "review",
    "approval",
    "checkpoint",
    "sign-off",
    "parallel",
    "fan-out",
    "fanout",
    "multi-agent",
    "鑳屾櫙",
    "璋冪爺",
    "context",
    "鎬荤粨",
    "鎽樿",
    "缁撹",
    "瀹℃壒",
    "澶嶆牳",
    "妫€鏌ョ偣",
    "骞惰",
    "澶氳矾",
  ]);
}

export function inferConstraintEffect(constraintsSummary: string | null): string | null {
  if (!constraintsSummary) {
    return null;
  }
  const normalized = normalizeTextForIntent(constraintsSummary);
  const effects: string[] = [];

  if (includesIntentFragment(normalized, ["research", "context collection", "discovery", "context"])) {
    effects.push("opening with a research and context-collection step");
  }
  if (includesIntentFragment(normalized, ["summary", "conclusion", "recap", "recovery summary", "鎬荤粨", "鎽樿", "缁撹"])) {
    effects.push("adding a dedicated summary step near the end");
  }
  if (includesIntentFragment(normalized, ["review", "approval", "checkpoint", "sign-off", "瀹℃壒", "澶嶆牳", "妫€鏌ョ偣"])) {
    effects.push("inserting a review checkpoint before final delivery");
  }
  if (includesIntentFragment(normalized, ["parallel", "fan-out", "fanout", "multi-agent", "骞惰", "澶氳矾", "澶?agent"])) {
    effects.push("splitting part of the workflow into a wider fan-out");
  }
  if (includesIntentFragment(normalized, ["safe", "safest", "risk", "risks", "瀹夊叏", "绋冲Ε", "椋庨櫓"])) {
    effects.push("biasing the early route toward safer comparison and risk checks");
  }
  if (includesIntentFragment(normalized, ["concise", "practical", "direct"])) {
    effects.push("keeping the deliverable compact and execution-focused");
  }

  const uniqueEffects = [...new Set(effects)].slice(0, 2);
  if (uniqueEffects.length === 0) {
    return null;
  }
  if (uniqueEffects.length === 1) {
    return uniqueEffects[0];
  }
  return `${uniqueEffects[0]} and ${uniqueEffects[1]}`;
}

export function buildOrchestratorDecisionText(
  sessionId: string,
  intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"],
  session: SessionRecord,
): string {
  const { planStale } = getSessionRouteStaleState(sessionId, session);
  switch (intent) {
    case "ask_status":
      return "Summarizing the current mission state and the next recommended move.";
    case "ask_draft":
      return "Preparing the next DAG draft from the current task framing.";
    case "ask_plan":
      return "Compiling comparable plan options from the current task framing.";
    case "ask_revise":
      return "Using the latest instruction as plan revision guidance.";
    case "ask_confirm":
      return planStale
        ? "The last instruction changed the task framing, so the route should be revised before confirmation."
        : "A plan confirmation target is needed before the execution source can be locked.";
    case "ask_run":
      return "A confirmed plan is preferred before opening a real run.";
    case "add_constraint":
      return "The task brief was tightened with new constraints and is ready for the next orchestration step.";
    case "clarify":
      return "The latest message was treated as a follow-up question or note without mutating the active route.";
    case "capture_goal":
    default:
      return "The task objective was refreshed. Continue the conversation until the outcome and important constraints are clear.";
  }
}

export function buildSessionTurnSummary(input: {
  intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"];
  userText: string;
  workingGoal: string | null;
  constraintsSummary: string | null;
  routeShouldGoStale: boolean;
  staleReason: string | null;
  primaryOpenQuestion: string | null;
  constraintEffect: string | null;
  shouldAutoDraft: boolean;
}): string {
  const userRead = compactText(input.userText, 120);
  switch (input.intent) {
    case "ask_status":
      return "I reviewed the live mission state and surfaced the next best move.";
    case "ask_draft":
      return "I am turning the current mission into a DAG draft so we can inspect the first workflow shape.";
    case "ask_plan":
      return "I am compiling complete route options for the current mission so we can compare tradeoffs.";
    case "ask_revise":
      return `I am revising the active route using: "${userRead}".`;
    case "ask_run":
      return "I am moving the selected route toward a real run.";
    case "ask_confirm":
      return "I am locking the current route as the execution source.";
    case "add_constraint":
      if (input.shouldAutoDraft) {
        return input.constraintEffect
          ? `I absorbed the new constraint and now have enough context to draft the first workflow shape by ${input.constraintEffect}.`
          : "I absorbed the new constraint and now have enough context to draft the first workflow shape.";
      }
      return input.constraintsSummary
        ? `I absorbed this into the mission brief: ${compactText(input.constraintsSummary, 140)}. The next draft or route will use the updated constraints.`
        : `I absorbed this into the mission brief: "${userRead}". The next draft or route will use the updated constraints.`;
    case "clarify":
      return input.routeShouldGoStale
        ? input.staleReason || "The mission changed enough that the current route now needs a refresh."
        : "I treated this as a follow-up without changing the active route.";
    case "capture_goal":
    default:
      if (input.primaryOpenQuestion) {
        return `I anchored the mission and surfaced the next detail to clarify before choosing an execution route: ${compactText(input.primaryOpenQuestion, 140)}.`;
      }
      return input.workingGoal
        ? `I anchored the mission around: ${compactText(input.workingGoal, 140)}. There is no active route yet.`
        : `I captured the latest instruction as the active mission: "${userRead}".`;
  }
}

export function buildSessionTurnUserRead(input: {
  intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"];
  userText: string;
  workingGoal: string | null;
  constraintsSummary: string | null;
}): string | null {
  switch (input.intent) {
    case "ask_status":
      return "You want a live readback of mission progress, route state, and the next best move.";
    case "ask_draft":
      return "You want the current brief translated into a draft workflow.";
    case "ask_plan":
      return "You want the current brief compiled into comparable plan options.";
    case "ask_revise":
      return `You want the route adjusted using: ${compactText(input.userText, 120)}`;
    case "ask_run":
      return "You want the selected route moved into real execution.";
    case "ask_confirm":
      return "You want the current route locked as the execution source.";
    case "add_constraint":
      return input.constraintsSummary
        ? `You added a constraint set: ${compactText(input.constraintsSummary, 120)}`
        : `You added a new constraint: ${compactText(input.userText, 120)}`;
    case "clarify":
      return `You asked for more context or explanation around: ${compactText(input.userText, 120)}`;
    case "capture_goal":
    default:
      return input.workingGoal
        ? `You set the working goal to: ${compactText(input.workingGoal, 120)}`
        : `You defined the task around: ${compactText(input.userText, 120)}`;
  }
}

export function buildSessionWorkspaceImpact(input: {
  intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"];
  pendingDecision: string | null;
  routeShouldGoStale: boolean;
  staleReason: string | null;
  workingGoal: string | null;
  constraintsSummary: string | null;
  primaryOpenQuestion: string | null;
  constraintEffect: string | null;
  shouldAutoDraft: boolean;
}): string {
  if (input.routeShouldGoStale) {
    return input.staleReason || "The current route is stale and needs a refresh before it should be confirmed or run.";
  }
  switch (input.intent) {
    case "ask_status":
      return "The workspace stayed in readback mode without mutating the active route.";
    case "ask_draft":
      return "The workspace is moving from briefing into DAG drafting.";
    case "ask_plan":
      return "The workspace is moving from task framing into plan comparison.";
    case "ask_revise":
      return "The workspace is holding the latest instruction as route revision guidance.";
    case "ask_run":
      return "The workspace is preparing to open a real run from the selected route.";
    case "ask_confirm":
      return "The workspace is checking whether one route can be locked as the execution source.";
    case "add_constraint":
      if (input.shouldAutoDraft) {
        return input.constraintEffect
          ? `The mission brief is complete enough to move directly into DAG drafting, and the next workflow will change by ${input.constraintEffect}.`
          : "The mission brief is complete enough to move directly into DAG drafting.";
      }
      return input.constraintsSummary
        ? "The mission brief changed, and the next draft or route will use the updated constraints."
        : "The mission brief was tightened with a new instruction.";
    case "clarify":
      return input.workingGoal
        ? "The workspace kept the active route unchanged while answering the follow-up."
        : "The workspace kept the active mission unchanged while answering the follow-up.";
    case "capture_goal":
    default:
      if (input.primaryOpenQuestion) {
        return `The workspace is waiting on one detail before it chooses an execution route: ${input.primaryOpenQuestion}`;
      }
      return input.workingGoal
        ? "The working goal was refreshed and is ready for orchestration."
        : input.pendingDecision || "The task context was updated for the next orchestration pass.";
  }
}

export function buildSessionGeneratedOutputs(input: {
  intent: ReturnType<typeof detectSessionMessageIntentRefined>["intent"];
  workingGoal: string | null;
  constraintsSummary: string | null;
  openQuestions: string[];
  routeShouldGoStale: boolean;
  workspaceState: Record<string, unknown>;
  primaryOpenQuestion: string | null;
  constraintEffect: string | null;
}): string[] {
  const outputs: string[] = [];
  if (input.workingGoal) {
    outputs.push(`Working goal: ${compactText(input.workingGoal, 72)}`);
  }
  if (input.constraintsSummary) {
    outputs.push(`Constraints: ${compactText(input.constraintsSummary, 72)}`);
  }
  const actionableOpenQuestions = input.openQuestions.filter(
    (question) => !isMetaDraftChoiceQuestion(question),
  );
  if (actionableOpenQuestions.length > 0) {
    outputs.push(`Open questions: ${actionableOpenQuestions.length}`);
  }
  if (input.primaryOpenQuestion) {
    outputs.push(`Need answer: ${compactText(input.primaryOpenQuestion, 72)}`);
  }
  if (input.constraintEffect) {
    outputs.push(`Route change: ${compactText(input.constraintEffect, 72)}`);
  }
  if (input.routeShouldGoStale) {
    outputs.push("Route status: refresh required");
  }
  const stage =
    typeof input.workspaceState.stage === "string" && input.workspaceState.stage.trim()
      ? input.workspaceState.stage.trim()
      : null;
  if (stage) {
    outputs.push(`Workspace stage: ${stage}`);
  }
  switch (input.intent) {
    case "ask_status":
      outputs.push("Requested output: mission status readback");
      break;
    case "ask_draft":
      outputs.push("Requested output: DAG draft");
      break;
    case "ask_plan":
      outputs.push("Requested output: plan options");
      break;
    case "ask_revise":
      outputs.push("Requested output: route revision");
      break;
    case "ask_confirm":
      outputs.push("Requested output: execution lock");
      break;
    case "ask_run":
      outputs.push("Requested output: real run");
      break;
    default:
      break;
  }
  return outputs.slice(0, 5);
}
