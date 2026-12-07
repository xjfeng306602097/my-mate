import type { AgentBindingSnapshot, DagDefinition, DagDefinitionNode } from "./types.js";
import { isUpstreamResultConsumer } from "./agent-task-execution-policy.js";
import { withoutNegatedResearchScopes } from "./conversation-advice-intent.js";
import { researchRequirements } from "./research-findings.js";
import { outputContractMetadata } from "./dag-state-contract.js";

export const WEB_EVIDENCE_TOOLS = new Set(["web_search", "web_fetch", "browser_navigate", "browser_snapshot"]);

/** Surface the fallback boundary before confirmation; never expand a permission ceiling. */
export function webResearchPlanningWarning(node: Pick<DagDefinitionNode, "name" | "objective" | "allowed_tools" | "metadata">): string | null {
  if (!node.metadata.allowed_tools_explicit || !node.allowed_tools.includes("web_fetch") ||
    !requiresTaskWebEvidence({ objective: node.objective, evidenceMode: node.metadata.evidence_mode,
      requiresLiveVerification: node.metadata.requires_live_verification === true })) return null;
  const missing = ["browser_navigate", "browser_snapshot", "browser_close"].filter(tool => !node.allowed_tools.includes(tool));
  return missing.length ? `${node.name}: direct Web reads are enabled, but isolated browser fallback is unavailable (missing ${missing.join(", ")}). Dynamic or blocked pages may prevent completion. Request these tools in the plan if permitted and connect Desktop, or choose sources readable without a browser.` : null;
}

export function isRequiredWebSource(request: string, url: string): boolean {
  const position = request.indexOf(url);
  if (position < 0) return false;
  const clause = request.slice(0, position).split(/\n\s*\n|[。；;]/u).at(-1) || "";
  const optional = /候选|线索|可选来源|参考链接|来源建议|\b(?:candidate|optional|seed|starting point)\b/iu.test(clause);
  return !optional || /(?:必须|务必)(?:逐一|全部)?(?:读取|打开|使用|抓取)|\b(?:must\s+(?:read|fetch|use)|required\s+(?:url|source))\b/iu.test(clause);
}

export function userAllowsResearchGaps(request: string): boolean {
  return /(?:缺乏|缺少|找不到|无法(?:获取|核验|验证)).{0,20}(?:就|则|请|时|的)?(?:明确)?(?:标明|标注|注明|列出|说明)(?:为)?(?:数据)?(?:缺失|缺口|未核实|不可用)|\b(?:mark|label|list|report|flag|note)\s+(?:(?:any|the)\s+)?(?:missing|unavailable|unverified)\s+(?:data|figures|items|metrics|evidence)\b/iu.test(request)
    && !/(?:不得|禁止|不要|不能)\s*(?:使用|提交|交付)?\s*(?:部分(?:结果|交付)|有缺失的结果)|\b(?:no|do not accept)\s+partial\b/iu.test(request);
}

export function requestsSimulatedEvidence(objective: string): boolean {
  const request = objective
    .replace(/\b(?:do\s+not|don't|never|without)\s+(?:use\s+)?(?:simulat(?:e|ed|ion)|hypothetical)\b/giu, "")
    .replace(/(?:不要|不需要|无需|禁止|不得|不能|不)(?:使用|提供|生成)?(?:模拟|假设)/gu, "");
  return /\b(?:simulate|simulated|simulation|hypothetical)\b|模拟|(?:假设|假想)(?:场景|情景|案例)/iu.test(request);
}

/** A question about this runtime's tools is answered from configuration, not public Web evidence. */
export function isConversationWebCapabilityQuestion(message: string): boolean {
  return /\b(?:web[_\s](?:search|fetch)|native\s+(?:search|browsing)|search\s+(?:tool|capability))\b|(?:搜索|联网|浏览).{0,12}(?:能力|工具|方式|机制)|(?:原生|自带|内置).{0,12}(?:搜索|联网|浏览)|(?:联网|搜索|浏览)(?:吗|么|[?？]|$)/iu.test(message)
    && /\b(?:you|your|this\s+(?:chat|session|conversation|agent)|current\s+(?:session|conversation))\b|(?:你|本会话|这个会话|当前.{0,8}会话|我们.{0,8}(?:agent|模型|会话))/iu.test(message)
    && /[?？]|\b(?:is|are|does|do|how|what|which|explain)\b|(?:是否|是不是|是用|怎么|如何|哪|解释|吗)/iu.test(message)
    && !/https?:\/\/|\b(?:search\s+(?:for|the\s+web)|look\s+up|fetch\s+https?|research|browse\s+the)\b|(?:请|帮我|再|去).{0,8}(?:查一下|查询|搜索|检索|抓取|访问)|(?:查一下|查询一下|搜索一下|联网查|网上查)|(?:今天|今日|当前).{0,12}(?:天气|气温|汇率)|\btoday.{0,12}(?:weather|forecast|price)\b/iu.test(message);
}

export function prefersOfflineWebEvidence(objective: string): boolean {
  if (/(?:不需要|无需|不要|禁止|不得)\s*(?:任何)?\s*(?:联网|网络|互联网|网页)(?:检索|查询|调研|核验|访问)/u.test(objective)) return true;
  if (/(?:无需|不需要|不要|禁止|不得)\s*检索\s*(?:任何)?(?:外部来源|外部信息|网页|网站|网络|互联网)/u.test(objective)) return true;
  if (/(?:不(?:要|得|能|允许)?|无需|禁止)\s*(?:(?:写文件|读写文件|(?:执行|运行)?命令|操作浏览器|安装依赖|提交\s*git)\s*(?:、|及|和|或)\s*)*(?:联网|(?:访问\s*)?(?:公网|外网))/iu.test(objective)) return true;
  if (/(?:不要求|不需要|无需|不必)\s*(?:(?:可下载|下载)?(?:附件|文件)\s*(?:或|和|及|与|、)\s*)?(?:联网|网页|web)\s*(?:证据|核验|验证)/iu.test(objective)) return true;
  return /(?:supplied|provided|attached|given)\s+(?:notes?|inputs?|material|sources?)|(?:do\s+not|don't|no\s+need\s+to)\s+(?:browse|search|fetch|use\s+(?:the\s+)?(?:web|internet))|without\s+(?:brows(?:ing|e)|(?:using\s+)?(?:the\s+)?(?:web|internet))|\b(?:no\s+(?:web\s+)?browsing|offline)\b|(?:已有|提供的|给定的)(?:输入|资料|笔记|来源)|(?:不要|无需|不必|不用|不需要|不得|不能|禁止|不)\s*(?:再次|再|重复)?\s*(?:浏览|搜索|检索|查询|抓取|联网|访问(?:网页|网站|网络|互联网))|离线/iu.test(objective);
}

/** Keep dispatch preflight and completion verification on the same evidence contract. */
export function requiresTaskWebEvidence(input: {
  objective: string; evidenceMode?: unknown; requiresLiveVerification?: boolean;
  requestedTools?: string[]; isJoinAggregator?: boolean;
}): boolean {
  input = { ...input, objective: withoutNegatedResearchScopes(input.objective) };
  if (input.evidenceMode === "simulated") return false;
  const requestedWebTools = (input.requestedTools || []).some((tool) => WEB_EVIDENCE_TOOLS.has(tool));
  const researchWithSourceExpectation = /\b(?:research|investigate|survey)\b|(?:调研|研究|调查)/iu.test(input.objective)
    && /\b(?:public|official|citable|verifiable|source|sources|citation|citations)\b|(?:公开|官方|可核查|可验证|来源|引用)/iu.test(input.objective);
  const externalSourceVerification = /https?:\/\/|\b(?:weather|exchange\s+rate|web\s+(?:source|page|evidence)|official\s+(?:source|data))\b|(?:天气|汇率|网页|官方(?:来源|数据)|验证来源)/iu.test(input.objective);
  if (!requestedWebTools && !researchWithSourceExpectation && !externalSourceVerification && prefersOfflineWebEvidence(input.objective)
    && (/\bsystem_clock_read\b/u.test(input.objective) || input.isJoinAggregator && /\bclock(?:_[a-z0-9]+)*\b|时钟/iu.test(input.objective))) return false;
  const forced = input.evidenceMode === "live_verified" || input.requiresLiveVerification === true;
  if (forced) return true;
  const toolFreeAnalysis = /(?:不|未)(?:调用|使用)\s*(?:任何)?\s*工具|\b(?:without|no)\s+(?:using\s+)?(?:any\s+)?tools?\b/iu.test(input.objective);
  if (toolFreeAnalysis && !requestedWebTools && !researchWithSourceExpectation && !externalSourceVerification) return false;
  if (input.evidenceMode === undefined && requestsSimulatedEvidence(input.objective)) return false;
  if (isConversationWebCapabilityQuestion(input.objective)) return false;
  if (input.isJoinAggregator) {
    // The subject of an upstream review is often a research report. Only an
    // explicit Web operation (or a frozen live contract above) requires a new read.
    return !prefersOfflineWebEvidence(input.objective) &&
      /\b(?:browse\s+the\s+(?:web|internet)|search\s+(?:the\s+)?(?:web|internet)|(?:open|visit|fetch)\s+(?:https?:\/\/|(?:the\s+)?(?:web(?:site|page)|source\s+(?:url|link))))|(?:联网|上网)\s*(?:查|搜|浏览|访问|核验|验证)|(?:打开|访问|抓取)\s*(?:https?:\/\/|(?:原始|官方)?(?:网页|网站|来源链接))/iu.test(input.objective);
  }
  // A task that explicitly works from supplied notes is an offline transform,
  // even when its prose says "sources". Keep the Web contract for live/public
  // research while allowing retries that were deliberately corrected to avoid
  // browsing.
  if (prefersOfflineWebEvidence(input.objective)) return false;
  const lookupObjective = input.objective
    // "Live" describes an already persisted model receipt in recovery work.
    // Strip only that phrase; fresh weather, source checks and other lookup
    // clauses still establish their own Web evidence requirement below.
    .replace(/\b((?:recover|restore|reuse)\s+(?:(?:a|the|an)\s+)?(?:completed|saved|persisted)\s+)live\s+(?=(?:(?:provider|model)\s+)?(?:results?|outputs?)\b)/giu, "$1")
    .replace(/\b(?:live|current|latest|online)\s+(?:(?:local|project)\s+)?(?=(?:workspace|repositor(?:y|ies)|repo|source\s+code|code|files?|sessions?|process(?:es)?|capabilities)\b)/giu, "")
    .replace(/(?:最新|实时|当前)(?:的)?(?=本地|项目|仓库|工作区|源码|代码|文件|会话|进程|工具)/gu, "")
    .replace(/(?:搜索|检索|浏览)(?:当前|本地|项目|前端|后端)?(?:硬编码|假数据|代码|源码|源代码|仓库|工作区|文件|目录)/gu, "")
    .replace(/(?:在|对)?(?:当前|本地|项目)?(?:代码|源码|源代码|仓库|工作区|文件|目录)(?:中|里|内|的)?(?:搜索|检索|浏览)/gu, "")
    .replace(/\b(?:search|browse)(?:\s+(?:for|through|in|the|a|all|local|current|project))*\s+(?:hard[-\s]?coded|mock\s+data|source\s+code|code\b|repositor(?:y|ies)\b|repo\b|workspace\b|files?\b|director(?:y|ies)\b)/giu, "");
  return researchWithSourceExpectation
    || /\b(?:research|investigate|survey)\b|调研|调查/iu.test(lookupObjective) &&
      /\b(?:salar(?:y|ies)|compensation|recruitment|prices?|market\s+(?:data|rates?|size))\b|薪酬|薪资|工资|招聘|市场(?:价格|规模|行情)|统计数据/iu.test(lookupObjective)
    || /\b(?:latest|current|today|weather|live|online|search|browse)\b/iu.test(lookupObjective)
    || /\bweb\s+(?:search|fetch|page|pages|source|sources|evidence)\b/iu.test(lookupObjective)
    || /(?:权威|实时|今天|今日|搜索|检索|联网|网页|最新|天气)/u.test(lookupObjective);
}

/** A model may refine the plan, but cannot silently lower the user's evidence bar. */
export function userResearchNodeRequiresWeb(sourceUserText: string, node: {
  kind?: string; role?: string; name: string; objective?: string; depends_on: string[]; join_policy?: string | null; metadata?: Record<string, unknown>;
}): boolean {
  if (isUpstreamResultConsumer(node) && node.metadata?.evidence_mode !== "live_verified" && node.metadata?.requires_live_verification !== true) return false;
  return requiresTaskWebEvidence({ objective: sourceUserText }) && (node.kind || "agent_task") === "agent_task" && node.role !== "reviewer" &&
    (node.depends_on.length === 0 || /\b(?:research|investigate|survey)\b|调研|调查/iu.test(`${node.name}\n${node.objective}`) && node.depends_on.length < 2);
}

export function preserveUserResearchEvidence(definition: DagDefinition, sourceUserText: string): DagDefinition {
  if (!requiresTaskWebEvidence({ objective: sourceUserText })) return definition;
  const allowsGaps = userAllowsResearchGaps(sourceUserText);
  const requestedMachineContract = /\b(?:json|csv|schema|machine[-\s]readable)\b|机器可读|结构化字段|字段结构|指定格式|接口契约/iu.test(sourceUserText);
  // Apply the user's reporting preference while drafting the plan. Preserve
  // explicit minimums, mandatory evidence, and URLs the user requires reading.
  const gapsAllowedForAllIndicators = allowsGaps &&
    !/必须|务必|不得缺失|至少|不可缺少|\b(?:must|mandatory|required|at least|minimum)\b/iu.test(sourceUserText) &&
    !(sourceUserText.match(/https?:\/\/[^\s<>"，。；]+/gu) || []).some(url => isRequiredWebSource(sourceUserText, url));
  return { ...definition, nodes: definition.nodes.map(node => {
    const research = userResearchNodeRequiresWeb(sourceUserText, { ...node, role: node.agent_selector?.role || undefined });
    if (!research) return node;
    const requirements = gapsAllowedForAllIndicators ? researchRequirements(node.output_contract) : [];
    return { ...node,
      output_contract: requirements.length && !definition.policy.require_reviewer
        ? { ...(requestedMachineContract ? node.output_contract : outputContractMetadata(node.output_contract)),
            research_requirements: requirements.map(({ basis, ...row }) => ({ ...row, required: false,
              ...(basis && (requestedMachineContract || sourceUserText.includes(basis)) ? { basis } : {}) })) }
        : node.output_contract,
      metadata: { ...node.metadata, evidence_mode: "live_verified", requires_live_verification: true,
        requires_verified_citations: true, evidence_requirement_source: "user_request", research_gaps_allowed: allowsGaps } };
  }) };
}

export function taskWebCapabilityGap(input: {
  name: string; objective: string; binding: AgentBindingSnapshot; effectiveTools: string[];
  availableTools: Iterable<string>; evidenceMode?: unknown; requiresLiveVerification?: boolean;
  requestedTools?: string[]; isJoinAggregator?: boolean;
}): string | null {
  if (!requiresTaskWebEvidence(input)) return null;
  const available = new Set(input.availableTools);
  // Search snippets alone cannot satisfy the runner's readable-source contract.
  if (input.effectiveTools.some((tool) => tool !== "web_search" && WEB_EVIDENCE_TOOLS.has(tool) && available.has(tool))) return null;
  const synthesisHint = input.isJoinAggregator
    ? " If this node only combines upstream evidence and independent live verification was not requested, use evidence_mode=mixed and requires_live_verification=false, keeping depends_on, requires_upstream_evidence=true and agent_dependency_result_read. Keep live_verified on the research nodes. Otherwise retain the live requirement and provide Web access." : "";
  return `Task ${input.name} requires Web evidence, but Agent ${input.binding.agent_id} has no effective Web tool after Agent, parent and task restrictions. Retry by setting this node's \`tools\` to ["web_search","web_fetch"] (web_fetch is required for readable sources) if the Agent and parents allow them; otherwise select an Agent with web_search and web_fetch, or fix its tool policy before dispatching.${synthesisHint} No task has been started.`;
}
