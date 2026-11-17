import { routeConversationIntent } from "../conversation-intent-router.js";
import type { SessionMessageRecord } from "../types.js";

export function normalizeTextForIntent(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function includesIntentFragment(text: string, fragments: string[]): boolean {
  return fragments.some((fragment) => text.includes(fragment));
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

export function isMetaDraftChoiceQuestion(question: string): boolean {
  return /draft a DAG first|go straight to full plan options/i.test(question);
}
