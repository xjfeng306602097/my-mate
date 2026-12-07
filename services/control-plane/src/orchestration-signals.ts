const COUNTED_AGENT_ASSIGNMENT_PATTERN = /(?:\b(?:create|start|launch|open|run|use|delegate|assign)\b.{0,32}\b\d+\s+(?:agents?|workers?)\b.{0,72}\b(?:respectively|separately|each|per)\b|\b\d+\s+(?:agents?|workers?)\b.{0,72}\b(?:respectively|separately|each)\b|(?:\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d).{0,24}\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005).{0,80}(?:\u5206\u522b|\u5404\u81ea|\u5206\u5de5|\u8c03\u7814|\u7814\u7a76|\u5206\u6790|\u8bc4\u4f30|\u8d1f\u8d23)|\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005).{0,80}(?:\u5206\u522b|\u5404\u81ea|\u5206\u5de5))/iu;
const NEGATED_COUNTED_AGENT_ASSIGNMENT_PATTERN = /(?:\b(?:do not|don't|never|without|avoid)\b[^.!?;,\n\u3002\uff01\uff1f\uff1b\uff0c]{0,48}\b(?:create|start|launch|open|run|delegate|assign)\b[^.!?;,\n\u3002\uff01\uff1f\uff1b\uff0c]{0,32}\b\d+\s+(?:agents?|workers?)\b|(?:\u4e0d\u8981|\u65e0\u9700|\u4e0d\u9700\u8981|\u7981\u6b62|\u52ff|\u5148\u4e0d|\u6682\u4e0d)[^.!?;,\n\u3002\uff01\uff1f\uff1b\uff0c]{0,32}(?:\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d)?\s*\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005))/iu;
const MULTI_AGENT_REFERENCE_PATTERN = /(?:\b(?:multiple|several|many|two|three|four|five|six|seven|eight|nine|ten|[2-9]|[1-9]\d)\b|(?:\u591a\u4e2a|\u591a\u540d|\u82e5\u5e72|\u591a\u8def)|(?:[\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]|[2-9]|[1-9]\d)\s*(?:\u4e2a|\u540d|\u8def))\s*[\p{L}\p{N}._:/-]{0,24}(?:\s+[\p{L}\p{N}._:/-]+){0,8}\s*(?:sub[\s-]?agents?|agents?|workers?|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005)\b/iu;
const AGENT_ASSIGNMENT_VERB_PATTERN = /(?:\b(?:create|start|launch|open|run|use|delegate|assign|dispatch)\b|\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d|\u6d3e\u51fa|\u8c03\u7528|\u4f7f\u7528)/iu;
const PER_ITEM_AGENT_WORK_PATTERN = /(?:\b(?:respectively|separately|each|per)\b|\u5206\u522b|\u5404\u81ea|\u5206\u5de5|\u6bcf\u4e2a(?:\u57ce\u5e02|\u5730\u533a|\u5bf9\u8c61|\u8282\u70b9)?).{0,64}(?:\b(?:research|analy[sz]e|handle|cover|work on)\b|\u8c03\u7814|\u7814\u7a76|\u5206\u6790|\u8d1f\u8d23|\u5904\u7406|\u6267\u884c)/iu;
const SYNTHESIS_WORK_PATTERN = /(?:\b(?:synthesi[sz]e|merge|combine|aggregate|final report|summary report)\b|\u6c47\u603b|\u7edf\u7b79|\u5408\u5e76|\u7efc\u5408|\u603b\u7ed3|\u751f\u6210(?:\u4e00?\u4efd)?\u62a5\u544a|\u6700\u7ec8\u62a5\u544a)/iu;
const NEGATED_AGENT_DELEGATION_PATTERN = /(?:\b(?:do not|don't|never|without|avoid)\b[^.!?;,\n\u3002\uff01\uff1f\uff1b\uff0c]{0,64}(?:agents?|workers?|delegate|sub[\s-]?agents?)\b|(?:\u4e0d\u8981|\u65e0\u9700|\u4e0d\u9700\u8981|\u7981\u6b62|\u52ff|\u5148\u4e0d|\u6682\u4e0d)[^.!?;,\n\u3002\uff01\uff1f\uff1b\uff0c]{0,48}(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005))/iu;
const FOCUSED_AGENT_ASSIGNMENT_PATTERN = /(?:\b(?:create|start|launch|open|run|use|delegate|assign|dispatch)\b[^.!?;,\n。！？；，]{0,96}\b(?:sub[\s-]?agents?|agents?|workers?)\b|(?:\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d|\u6d3e\u51fa|\u8c03\u7528|\u4f7f\u7528)[^.!?;,\n。！？；，]{0,96}(?:\u5b50\s*agent|agent|\u667a\u80fd\u4f53|\u5de5\u4f5c\u8005))/iu;
const SHORT_NEGATED_AGENT_DELEGATION_PATTERN = /(?:不|未|别)\s*(?:委派|调用|使用|创建|启动|开启|分配|安排)[^.!?;,\n。！？；，]{0,48}(?:agent|智能体|工作者)/iu;
const PARALLEL_SPECIALIST_REQUEST = /(?:^|[.!?。！？\n]\s*)(?:please\s+|can you\s+)?(?:use|ask|get|bring in|have)\s+(?:(?:parallel|concurrent)\s+(?:specialists?|specialist help)\b|(?:\w+\s+){0,3}specialists?\b[^.!?\n]{0,48}\b(?:in parallel|concurrently)\b)|(?:^|[。！？\n])\s*(?:请|帮我|麻烦你)?\s*(?:(?:并行|同时)\s*(?:找|请|安排|叫|让)\s*(?:几位|几名|几个|多个|不同的?)?\s*(?:专家|专业助手|专员)|(?:找|请|安排|叫|让)\s*(?:几位|几名|几个|多个|不同的?)?\s*(?:专家|专业助手|专员)[^。！？\n]{0,28}(?:并行|同时|分别))/iu;

export function withoutNegatedReviewRequests(value: string): string {
  return value.replace(/(?:\b(?:do not|don't|never|no|without|avoid)\b|不要|无需|不需要|没有|禁止|勿|无)[^.!?;,\n。！？；，]{0,48}(?:\b(?:reviewers?|reviews?|audit|quality\s+gate)\b|审核|审查|评审|复核|验收|返工|质量关卡)/giu, "");
}

/** A requested execution plan awaits review; quoted source text grants no work. */
export function hasExecutionProposalConfirmationRequest(value: string): boolean {
  const request = value.split(/(?:正文|原文|这段话|这句话)[^。！？;；\n:：]{0,40}[:：]|(?:把|将)\s*(?:下面|以下)(?:的)?(?:原文|正文|文本|文字|内容)[^\n]{0,160}\n|(?:^|\n)[ \t]*(?:```|~~~|>|[“‘「])/u, 1)[0] || "";
  if (!/执行(?:节点的)?(?:提案|计划|方案)|\b(?:dag|workflow)\b|工作流|并行(?:调研|研究|执行)/iu.test(request)) return false;
  return /(?:^|[。！？;；:：\n])\s*(?:请(?:帮我)?|帮我|麻烦(?:你)?)?\s*(?:先)?(?:创建|生成|起草|提出)[^。！？;；\n,，“”‘’"'「」《》]{0,96}(?:执行(?:节点的)?(?:提案|计划|方案)|提案)\s*(?:供(?:我|人工)(?:确认|审批|批准)|[,，]?\s*(?:等(?:待)?(?:我|人工)(?:确认|审批|批准)|(?:我|人工)(?:确认|审批|批准)后(?:再)?(?:开始|执行|启动)))/u.test(request);
}

/** Detect durable fan-out wording without importing policy or storage code. */
export function hasCountedAgentAssignmentRequest(value: string | null | undefined): boolean {
  const text = typeof value === "string" ? value : "";
  return (COUNTED_AGENT_ASSIGNMENT_PATTERN.test(text) || explicitModelAgentGroups(text).length > 0) && !NEGATED_COUNTED_AGENT_ASSIGNMENT_PATTERN.test(text) && !SHORT_NEGATED_AGENT_DELEGATION_PATTERN.test(text);
}

/** Numeric, model-qualified assignments represent real independent executions. */
export function explicitModelAgentGroups(value: string): Array<{ count: number; model: string; review: boolean }> {
  if (NEGATED_AGENT_DELEGATION_PATTERN.test(value) || SHORT_NEGATED_AGENT_DELEGATION_PATTERN.test(value)) return [];
  const pattern = /(?:开启|启动|创建|委派|安排|使用|\b(?:start|launch|create|assign|use)\b)\s*(\d{1,2})\s*(?:个|名)?\s*([a-z][a-z0-9._:/-]{1,63})\s+agents?\b/giu;
  return [...value.matchAll(pattern)].filter((match) => Number(match[1]) > 1).map((match) => ({
    count: Number(match[1]), model: match[2]!,
    review: /^(?:\s|的)*(?:评审|评分|审核|review|judg)/iu.test(value.slice(match.index + match[0].length)),
  }));
}

export function hasMultiAgentDelegationRequest(value: string | null | undefined): boolean {
  const text = typeof value === "string" ? value : "";
  if (!text || NEGATED_AGENT_DELEGATION_PATTERN.test(text) || SHORT_NEGATED_AGENT_DELEGATION_PATTERN.test(text)) return false;
  return MULTI_AGENT_REFERENCE_PATTERN.test(text) && AGENT_ASSIGNMENT_VERB_PATTERN.test(text);
}

export function hasExplicitAgentFanOutRequest(value: string | null | undefined): boolean {
  const text = typeof value === "string" ? value : "";
  if (!hasMultiAgentDelegationRequest(text)) return false;
  return PER_ITEM_AGENT_WORK_PATTERN.test(text) || SYNTHESIS_WORK_PATTERN.test(text)
    || /(?:调研|研究|research|investigate).{0,160}(?:评审|评估|排名|top\s*\d+|review|rank)/iu.test(text);
}

/** Detect one explicitly requested child Agent without upgrading the Task to a durable DAG. */
export function hasFocusedAgentDelegationRequest(value: string | null | undefined): boolean {
  const text = typeof value === "string" ? value : "";
  if (!text || NEGATED_AGENT_DELEGATION_PATTERN.test(text) || SHORT_NEGATED_AGENT_DELEGATION_PATTERN.test(text)) return false;
  if (MULTI_AGENT_REFERENCE_PATTERN.test(text) || hasCountedAgentAssignmentRequest(text) || hasExplicitAgentFanOutRequest(text)) return false;
  return FOCUSED_AGENT_ASSIGNMENT_PATTERN.test(text) || PARALLEL_SPECIALIST_REQUEST.test(text.trim().split(/[\n:：]/u, 1)[0]!);
}
