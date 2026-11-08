const SIDE_EFFECT = "(?:(?:create|write|edit|modify|implement|generate|export|save|delete|run|execute|deploy|install|design|build|orchestrate)\\b|创建|生成|写入|修改|编辑|实现|导出|保存|删除|运行|执行|部署|安装|设计|搭建|编排)";
const COMMAND = new RegExp(`(?:^(?:(?:please|can you|could you|help me)\\s+|(?:请|帮我|请帮我|我要你|我需要你|我希望你)\\s*)?${SIDE_EFFECT}|(?:\\bthen\\s+|\\band(?: also)?\\s+|然后|接着|并且|并|同时|再(?:帮我)?)(?:直接|实际|立即)?\\s*${SIDE_EFFECT})`, "iu");
const CONCEPT = /\b(?:explain|describe|discuss|compare|trade-offs?|what (?:is|are)|how (?:does|do|would|can)|give advice only|advice only)\b|解释|说明一下|讲解|什么是|如何理解|有什么好处|有什么区别|优缺点|只(?:需|要)?(?:给建议|回答|说明)|直接.{0,12}(?:回答|回复).{0,4}(?:即可|就好)/iu;

function clauses(text: string): string[] {
  return (text.length > 2_000 ? text.slice(0, 320) : text).split(/[。！？!?;；\n]|(?<=\.)\s+/u).map(value => value.trim()).filter(Boolean);
}

export function hasAffirmativeWorkflowRequest(text: string): boolean {
  return clauses(text).some(clause => !/(?:不要|无需|不需要|别|禁止)|\b(?:don't|do not|never|without)\b/iu.test(clause)
    && /(?:^(?:(?:请|帮我|请帮我|我需要|我要)\s*)?(?:创建|生成|设计|搭建|编排|启动|运行|用|使用)|(?:然后|再|并且|同时)(?:创建|生成|设计|使用)|\b(?:please\s+)?(?:create|draft|design|build|run|execute|use|orchestrate)\b)[\s\S]{0,100}(?:工作流|流程图|\b(?:workflow|dag|agents?)\b)/iu.test(clause)
    && (!CONCEPT.test(clause) || COMMAND.test(clause) || /^(?:请)?(?:用|使用)\s*(?:工作流|workflow|dag)/iu.test(clause)));
}

/** Side-effect words in an explanation or a style preference are not commands. */
export function isAdviceOnlyRequest(text: string): boolean {
  // Larger briefs keep the existing orchestration policy rather than being
  // classified from a question-like excerpt or an embedded source document.
  if (text.length > 2_000) return false;
  const parts = clauses(text);
  return parts.some(clause => CONCEPT.test(clause)) && !parts.some(clause => COMMAND.test(clause)) && !hasAffirmativeWorkflowRequest(text);
}
