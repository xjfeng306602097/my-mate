import type { ConversationIntentRoute, DagProposalRecord, SessionRecord } from "./types.js";
import { hasCountedAgentAssignmentRequest, hasExplicitAgentFanOutRequest, hasFocusedAgentDelegationRequest, hasMultiAgentDelegationRequest, hasExecutionProposalConfirmationRequest } from "./orchestration-signals.js";
import { hasConversationHostCleanupIntent } from "./conversation-file-deliverable-intent.js";

const INTENTS = new Set<ConversationIntentRoute["intent"]>([
  "capture_goal", "clarify", "ask_status", "add_constraint", "ask_draft",
  "ask_plan", "ask_revise", "ask_confirm", "ask_run",
]);
const NEGATED_RUN_REQUEST = /(?:\b(?:do not|don't|never|without|avoid)\b.{0,48}\b(?:run|execute|start|launch|proceed|executing|running)\b|(?:不要|无需|不需要|禁止|勿|先不|暂不|不).{0,32}(?:直接)?(?:执行|运行|开始|启动|开启))/iu;

function normalized(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

function includesAny(text: string, values: string[]): boolean {
  return values.some((value) => text.includes(value));
}

function entities(text: string): ConversationIntentRoute["entities"] {
  const filename = /\b([\w.-]+\.(?:md|txt|json|csv|xlsx?|docx?|pdf|pptx?|py|java|ts|js|xml|ya?ml))\b/iu.exec(text)?.[1] || null;
  const parallelism = /(?:parallel(?:ism)?|concurrency|\u5e76\u884c|\u5e76\u53d1)\D{0,10}(\d{1,3})/iu.exec(text)?.[1] || null;
  const language = includesAny(normalized(text), ["\u4e2d\u6587", "chinese"])
    ? "zh"
    : includesAny(normalized(text), ["\u6cd5\u6587", "\u6cd5\u8bed", "french"])
      ? "fr"
      : includesAny(normalized(text), ["\u82f1\u6587", "\u82f1\u8bed", "english"])
        ? "en"
        : null;
  return {
    filename,
    target_language: language,
    parallelism: parallelism ? Number(parallelism) : null,
  };
}

function route(
  intent: ConversationIntentRoute["intent"],
  confidence: number,
  reason: string,
  text: string,
  directiveText: string | null = null,
): ConversationIntentRoute {
  const requiredCapability = intent === "ask_run"
    ? "runtime.execute"
    : intent === "ask_plan" || intent === "ask_draft" || intent === "ask_revise"
      ? "planner"
      : intent === "ask_status"
        ? "workspace.read"
        : null;
  return {
    schema_version: 1,
    intent,
    confidence,
    source: "deterministic",
    entities: entities(text),
    risk: intent === "ask_run" ? "medium" : "low",
    required_capability: requiredCapability,
    directive_text: directiveText,
    reason,
  };
}

export function isConversationGreeting(value: string | null | undefined): boolean {
  return /^(?:hi|hello|hey|how are you|你好|您好|嗨|哈喽|在吗|你好吗|早上好|下午好|晚上好)[?!？！.。\s]*$/iu.test(value?.trim() || "");
}

/** Update an inferred greeting title without replacing a user's explicit name. */
export function syncConversationGreetingTitle(session: SessionRecord): void {
  if (session.metadata?.title_source === "explicit" || !isConversationGreeting(session.title) ||
    !session.current_goal || isConversationGreeting(session.current_goal)) return;
  const title = session.current_goal.replace(/\s+/g, " ").trim();
  session.title = title.length <= 72 ? title : `${title.slice(0, 69).trim()}...`;
}

export function routeConversationIntent(userText: string): ConversationIntentRoute {
  const text = normalized(userText);
  if (!text) return route("clarify", 1, "The message is empty.", userText);
  // Editing an existing plan can name Agent bindings without requesting a
  // separate delegated execution. Preserve the leading editing instruction.
  if (/^(?:(?:please)\s+)?(?:revise|adjust|rework|modify|change)\b.{0,40}\b(?:proposal|plan|workflow|dag|route)\b|^(?:(?:请|帮我)\s*)?(?:修改|调整|修订|重新规划).{0,20}(?:提案|方案|计划|流程)/iu.test(userText.trim())) {
    return route("ask_revise", 0.98, "Matched an explicit plan revision before Agent binding details.", userText, userText.trim());
  }
  const negatedWorkflowDraft = /(?:\b(?:do not|don't|never|without|avoid)\b.{0,40}\b(?:create|generate|draft|recommend|propose|creating|generating|drafting)\b.{0,80}\b(?:dag|workflow|proposal)\b|(?:\u4e0d(?:\u8981)?|\u65e0\u9700|\u4e0d\u9700\u8981|\u7981\u6b62|\u52ff).{0,40}(?:\u521b\u5efa|\u751f\u6210|\u8d77\u8349|\u63a8\u8350|\u63d0\u51fa)?\s*(?:dag|workflow|proposal|\u5de5\u4f5c\u6d41|\u6d41\u7a0b\u65b9\u6848))/iu.test(userText);
  const explicitWorkflowDraft = !negatedWorkflowDraft && /(?:\b(?:create|generate|draft|recommend|propose)\b.{0,160}\b(?:dag|workflow|proposal)\b|(?:\u751f\u6210|\u521b\u5efa|\u8d77\u8349|\u63a8\u8350).{0,160}(?:dag|workflow|proposal|\u5de5\u4f5c\u6d41|\u6d41\u7a0b\u65b9\u6848))/iu.test(userText);
  if (!negatedWorkflowDraft && (explicitWorkflowDraft || hasExecutionProposalConfirmationRequest(userText) || includesAny(text, [
    "draft dag", "draft workflow", "workflow draft", "generate dag draft", "dag draft",
    "\u8d77\u8349dag", "\u751f\u6210dag", "\u5de5\u4f5c\u6d41\u8349\u7a3f",
  ]))) {
    return route("ask_draft", 0.97, "Matched an explicit workflow draft request.", userText);
  }
  if (hasCountedAgentAssignmentRequest(userText) || hasExplicitAgentFanOutRequest(userText) || hasFocusedAgentDelegationRequest(userText) || hasMultiAgentDelegationRequest(userText)) {
    return route("capture_goal", 0.98, "Matched an explicit Agent assignment that should be evaluated for delegated execution.", userText, userText);
  }
  if (includesAny(text, [
    "create plan", "make a plan", "plan this", "plan options", "compare plans",
    "\u751f\u6210\u65b9\u6848", "\u51fa\u65b9\u6848", "\u4e24\u5957\u65b9\u6848", "\u6bd4\u8f83\u65b9\u6848",
  ])) {
    return route("ask_plan", 0.97, "Matched an explicit planning request.", userText);
  }

  // A substantial creation brief often contains domain nouns such as
  // "progress" (for example, save game unlock progress). Those nouns must not
  // turn the whole first turn into a read-only mission status request.
  const explicitGoalLead = /^(?:(?:(?:please|i want you to|i would like you to)\s+)?(?:help\s+me\s+)?(?:build|create|develop|implement|make|write|research|design|produce|generate)\b|(?:(?:\u8bf7|\u5e2e\u6211|\u9ebb\u70e6\u4f60|\u6211(?:\u60f3|\u9700\u8981)(?:\u4f60)?(?:\u5e2e\u6211)?)\s*)?(?:\u4ece\u96f6\s*)?(?:\u5f00\u53d1|\u521b\u5efa|\u642d\u5efa|\u6784\u5efa|\u5b9e\u73b0|\u5236\u4f5c|\u7f16\u5199|\u64b0\u5199|\u7814\u7a76|\u8c03\u7814|\u8bbe\u8ba1|\u5206\u6790|\u603b\u7ed3|\u6574\u7406|\u5b8c\u6210|\u4fee\u590d))/iu.test(userText.trim());
  if (explicitGoalLead) {
    return route("capture_goal", 0.96, "Matched an explicit actionable outcome before incidental status vocabulary.", userText);
  }

  const statusRequest = /(?:\b(?:what is|what's|show me|check|report|give me)\b.{0,32}\b(?:progress|status|next (?:best )?move)\b|\b(?:current|task|mission|run)\s+(?:progress|status)\b|\bwhere are we\b|\bwhat changed\b|^(?:progress|status|task status)[?!.\s]*$)/iu.test(text) ||
    /(?:(?:\u8bf7|\u5e2e\u6211|\u9ebb\u70e6\u4f60)?(?:\u67e5\u770b|\u68c0\u67e5|\u6c47\u62a5|\u544a\u8bc9\u6211|\u8bf4\u4e00\u4e0b|\u770b\u4e00\u4e0b|\u770b\u4e0b)?(?:\u5f53\u524d|\u76ee\u524d|\u8fd9\u4e2a\u4efb\u52a1|\u4efb\u52a1|\u8fd0\u884c|\u6267\u884c).{0,12}(?:\u8fdb\u5ea6|\u72b6\u6001|\u5230\u54ea(?:\u91cc|\u513f)?\u4e86|\u600e\u4e48\u6837|\u5982\u4f55)|(?:\u8fdb\u5ea6|\u72b6\u6001).{0,8}(?:\u5982\u4f55|\u600e\u4e48\u6837|\u662f\u4ec0\u4e48|\u5230\u54ea(?:\u91cc|\u513f)?\u4e86)|\u4e0b\u4e00\u6b65(?:\u8981|\u8be5|\u5e94\u8be5|\u51c6\u5907)?(?:\u505a|\u600e\u4e48|\u662f\u4ec0\u4e48)|\u63a5\u4e0b\u6765\u600e\u4e48\u505a|^(?:\u8fdb\u5ea6|\u72b6\u6001|\u4efb\u52a1\u72b6\u6001|\u5f53\u524d\u8fdb\u5ea6|\u76ee\u524d\u8fdb\u5ea6)[?\uFF1F!\uFF01.\u3002\s]*$)/u.test(userText.trim());
  if (statusRequest) {
    return route("ask_status", 0.96, "Matched a task status or next-step request.", userText);
  }
  const negatedRunRequest = NEGATED_RUN_REQUEST.test(userText);
  if (!negatedRunRequest && includesAny(text, [
    "run this", "run the plan", "start run", "execute now", "launch run",
    "\u76f4\u63a5\u6267\u884c", "\u5f00\u59cb\u6267\u884c", "\u5f00\u59cb\u8fd0\u884c",
  ])) {
    return route("ask_run", 0.98, "Matched an explicit execution request.", userText);
  }
  const bareConfirmation = /^(?:confirm|confirmed|\u786e\u8ba4)[!\uFF01.\u3002\s]*$/iu.test(text);
  if (bareConfirmation || includesAny(text, [
    "confirm plan", "confirm this plan", "lock the plan",
    "\u786e\u8ba4\u65b9\u6848", "\u786e\u8ba4\u8fd9\u4e2a\u65b9\u6848", "\u9501\u5b9a\u65b9\u6848",
  ])) {
    return route("ask_confirm", 0.98, "Matched an explicit plan confirmation.", userText);
  }
  const revise = /(?:\b(?:revise|adjust|rework|modify|change)\b.{0,20}\b(?:proposal|plan|workflow|dag|route)\b|(?:\u4fee\u6539|\u8c03\u6574|\u4fee\u8ba2|\u91cd\u65b0\u89c4\u5212).{0,20}(?:\u63d0\u6848|\u65b9\u6848|\u8ba1\u5212|\u6d41\u7a0b))/iu.exec(userText);
  if (revise) return route("ask_revise", 0.95, "Matched a route revision instruction.", userText, userText.trim());
  const asksQuestion = /[?\uFF1F]\s*$/u.test(userText.trim()) || /^(?:what|which|how|why|when|where|who|can|could|should|is|are)\b/iu.test(text) || includesAny(text, ["\u600e\u4e48", "\u5982\u4f55", "\u4e3a\u4ec0\u4e48", "\u662f\u5426", "\u80fd\u4e0d\u80fd"]);
  if (asksQuestion) return route("clarify", 0.88, "Matched a question that does not directly mutate task state.", userText);
  if (hasConversationHostCleanupIntent(userText)) {
    return route("capture_goal", 0.96, "Matched a host cleanup operation; execution still requires Desktop confirmation.", userText);
  }
  if (negatedWorkflowDraft) {
    const affirmativeTaskText = userText.replace(
      /(?:\u4e0d\u8981|\u65e0\u9700|\u4e0d\u9700\u8981|\u7981\u6b62|\u52ff).{0,40}?(?:dag|workflow|proposal|\u5de5\u4f5c\u6d41|\u6d41\u7a0b\u65b9\u6848|\u5b50\s*agent|\u59d4\u6d3e)/giu,
      " ",
    );
    const hasAffirmativeTask = /(?:\u56de\u7b54|\u521b\u5efa|\u751f\u6210|\u64b0\u5199|\u7f16\u5199|\u7814\u7a76|\u8c03\u7814|\u8bbe\u8ba1|\u5206\u6790|\u603b\u7ed3|\u6574\u7406|\u5b8c\u6210|\u5b9e\u73b0|\u4fee\u590d|\u68c0\u67e5|\u5ba1\u67e5|\u5236\u4f5c|\u642d\u5efa)/u.test(affirmativeTaskText);
    if (hasAffirmativeTask) {
      return route("capture_goal", 0.94, "Matched an actionable goal whose orchestration exclusions are constraints, not the task intent.", userText);
    }
  }
  const constraint = /(?:\b(?:must|should|need to|without|include|exclude|avoid|deadline|budget|concise|keep|add|also make|make this|surface|suitable|tighter|tone|top\s+\d+)\b|\u5fc5\u987b|\u5e94\u8be5|\u9700\u8981|\u4e0d\u8981|\u5305\u542b|\u6392\u9664|\u9884\u7b97|\u622a\u6b62|\u7b80\u6d01|\u7edf\u4e00|\u7ea6\u5b9a)/iu.test(userText);
  if (constraint) return route("add_constraint", 0.9, "Matched a task constraint or convention.", userText);
  const goal = /^(?:prepare|build|create|write|research|design|analyze|review|summarize|produce|generate|organize)\b/iu.test(text) || /^(?:\u5e2e\u6211|\u8bf7|\u51c6\u5907|\u521b\u5efa|\u751f\u6210|\u64b0\u5199|\u7814\u7a76|\u8c03\u7814|\u8bbe\u8ba1|\u5206\u6790|\u603b\u7ed3|\u6574\u7406)/u.test(userText.trim());
  if (goal || userText.trim().length > 160) return route("capture_goal", goal ? 0.9 : 0.72, "Matched an actionable outcome or substantial task brief.", userText);
  return route("clarify", 0.58, "No high-confidence task-state intent matched.", userText);
}

export interface ConversationIntentContext {
  current_goal?: string | null;
  has_active_execution?: boolean;
  has_review_ready_proposal: boolean;
  has_confirmed_proposal: boolean;
  has_unconfirmed_plan: boolean;
  has_route: boolean;
  requires_dag: boolean;
}

/**
 * Resolve short acceptance phrases against durable Session state. A Provider
 * must never decide whether a Proposal exists or whether a DAG may start.
 */
export function resolveContextualConversationIntent(
  userText: string,
  routed: ConversationIntentRoute,
  context: ConversationIntentContext,
): ConversationIntentRoute {
  if (routed.intent === "ask_status" || routed.intent === "ask_revise") return routed;
  const text = normalized(userText);
  const acceptanceCue = /^(?:confirm|confirmed|yes|yes please|ok|okay|go ahead|do it|proceed|continue|\u786e\u8ba4|\u53ef\u4ee5|\u597d|\u597d\u7684|\u540c\u610f|\u5f00\u59cb|\u7ee7\u7eed)[!\uFF01.\u3002\s]*$/iu.test(text) ||
    includesAny(text, [
      "use your recommendation", "use the recommended approach", "follow your recommendation",
      "go with your recommendation", "proceed with the recommendation",
      "\u6309\u7167\u4f60\u63a8\u8350", "\u6309\u7167\u8fd9\u4e2a\u4f60\u63a8\u8350", "\u6309\u4f60\u63a8\u8350", "\u6309\u63a8\u8350\u7684\u65b9\u5f0f", "\u5c31\u6309\u8fd9\u4e2a", "\u5c31\u8fd9\u4e48\u505a",
    ]);
  // A greeting is conversation context, not a durable task brief. Promote
  // the first actual question/requirement only before a workflow exists.
  if (!context.has_route && !context.has_active_execution &&
    isConversationGreeting(context.current_goal) && !isConversationGreeting(userText) && !acceptanceCue &&
    (routed.intent === "add_constraint" || (routed.intent === "clarify" && routed.confidence >= 0.85))) {
    return route("capture_goal", 1, "Captured the first substantive request after a greeting.", userText);
  }
  const startCue = !NEGATED_RUN_REQUEST.test(userText) && includesAny(text, [
    "start", "run", "execute", "proceed", "continue", "go ahead",
    "\u5f00\u59cb", "\u8fd0\u884c", "\u6267\u884c", "\u542f\u52a8", "\u7ee7\u7eed",
  ]);
  if (routed.intent === "ask_run") {
    if (context.has_confirmed_proposal) return routed;
    if (context.has_review_ready_proposal) {
      return route("ask_confirm", 1, "A review-ready Proposal must be confirmed before execution.", userText);
    }
    if (!context.has_route && context.requires_dag) {
      return route("ask_draft", 1, "A durable DAG Proposal must exist before execution.", userText);
    }
    // Direct conversations intentionally have no durable route to confirm. Do
    // not silently turn an explicit execution instruction into clarification:
    // performSessionRun owns their strict validation boundary and will return
    // its actionable validation failure to the conversation.
    if (!context.requires_dag) return routed;
    return route("clarify", 1, "No confirmed executable route exists for this run request.", userText);
  }
  if (routed.intent === "ask_confirm") {
    if (context.has_review_ready_proposal || context.has_unconfirmed_plan) return routed;
    if (!context.has_route && context.requires_dag) {
      return route("ask_draft", 1, "A durable DAG Proposal must exist before confirmation.", userText);
    }
    return route("clarify", 1, "No review-ready Proposal or plan exists to confirm.", userText);
  }
  if (context.has_review_ready_proposal && (acceptanceCue || startCue)) {
    return route("ask_confirm", 1, "Resolved acceptance against a review-ready DAG proposal.", userText);
  }
  if (context.has_confirmed_proposal && (acceptanceCue || startCue)) {
    return route("ask_run", 1, "Resolved execution cue against a confirmed DAG proposal.", userText);
  }
  if (context.has_unconfirmed_plan && acceptanceCue) {
    return route("ask_confirm", 1, "Resolved acceptance against an unconfirmed plan.", userText);
  }
  if (!context.has_route && context.requires_dag && (acceptanceCue || startCue)) {
    return route("ask_draft", 1, "Resolved the required multi-Agent route into DAG drafting before execution.", userText);
  }
  return routed;
}

/** Derive greeting promotion and confirmation boundaries from durable Session state. */
export function resolveSessionConversationIntent(
  userText: string,
  routed: ConversationIntentRoute,
  session: SessionRecord,
  context: Pick<ConversationIntentContext, "has_unconfirmed_plan" | "has_route" | "requires_dag"> & {
    proposals: Pick<DagProposalRecord, "status">[];
  },
): ConversationIntentRoute {
  return resolveContextualConversationIntent(userText, routed, {
    ...context,
    current_goal: session.current_goal,
    has_active_execution: session.active_run_ids.length > 0 ||
      ["running", "waiting_human", "paused"].includes(session.status) ||
      Boolean(session.metadata?.latest_agent_dag_id || session.metadata?.latest_workspace_change_set_id),
    has_review_ready_proposal: context.proposals.some((proposal) => proposal.status === "review_ready"),
    has_confirmed_proposal: context.proposals.some((proposal) => proposal.status === "confirmed"),
  });
}

export function parseModelIntentRoute(value: string): ConversationIntentRoute | null {
  const match = /\{[\s\S]*\}/u.exec(value);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    if (!INTENTS.has(parsed.intent as ConversationIntentRoute["intent"])) return null;
    const confidence = Number(parsed.confidence);
    if (!Number.isFinite(confidence) || confidence < 0.7 || confidence > 1) return null;
    const rawEntities = parsed.entities && typeof parsed.entities === "object" && !Array.isArray(parsed.entities)
      ? parsed.entities as Record<string, unknown>
      : {};
    const safeEntities = Object.fromEntries(Object.entries(rawEntities).flatMap(([key, item]) =>
      typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null
        ? [[key.slice(0, 80), item]]
        : [],
    ));
    return {
      schema_version: 1,
      intent: parsed.intent as ConversationIntentRoute["intent"],
      confidence,
      source: "model",
      entities: safeEntities,
      risk: parsed.risk === "high" || parsed.risk === "medium" ? parsed.risk : "low",
      required_capability: typeof parsed.required_capability === "string" ? parsed.required_capability.slice(0, 160) : null,
      directive_text: typeof parsed.directive_text === "string" ? parsed.directive_text.slice(0, 2_000) : null,
      reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 500) : "Model intent classification.",
    };
  } catch {
    return null;
  }
}
