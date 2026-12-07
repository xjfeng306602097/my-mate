export interface DagIntentTopologyNode {
  node_id: string;
  name: string;
  role?: string | null;
  agent_id?: string | null;
  aliases?: string[];
}

export interface DagIntentTopologyEdge {
  from_node_id: string;
  to_node_id: string;
}

export interface DagIntentTopologyResult {
  required: boolean;
  edges: DagIntentTopologyEdge[];
  parallel_pairs: Array<[string, string]>;
  exclusive_dependencies: Array<{ node_id: string; depends_on: string[] }>;
  mentioned_node_ids: string[];
  gaps: string[];
  /**
   * Statements that look like topology but that the parser could not read. They
   * are a limit of this parser, not a defect of the Proposal, so they are shown
   * to the reviewer instead of blocking review (docs/146 U-04).
   */
  warnings: string[];
}

export interface ParallelJoinIntent {
  required: boolean;
  parallel_agent_count: number | null;
  fan_out_kind: "counted_agents" | "independent_branches" | null;
}

const TOPOLOGY_SYNTAX = /(?:\bdepends?\s+(?:only\s+)?on\b|\bin\s+parallel\b|\bparallel\s+with\b|\bconcurrently\b|(?:->|→)|依赖(?!关系)|并行|同时执行)/iu;
const NO_PREREQUISITES = /(?:无前置依赖|无依赖|不依赖|(?:没有|没)(?:前置|上游)?依赖|no\s+(?:prerequisite|upstream|prior)\s+dependenc)/iu;
const PARALLEL_JOIN_SEMANTICS = /(?:\bwait\s+for\s+all\b|\bafter\s+all\s+(?:agents?\s+)?(?:complete|finish|return|report)\b|\bsynthesi[sz]e\b|\b(?:comparison|final|combined|summary)\s+report\b|全部(?:完成|结束|返回)(?:之后|以后|后)?|全部结果|汇总|合并|综合|对比|最终报告)/iu;
const ENGLISH_PARALLEL_COUNT = /(?:\b(?:parallel|concurrent|fan.?out)\b.{0,48}?\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:agents?|workers?)\b|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:agents?|workers?)\b.{0,48}?\b(?:parallel|concurrent|fan.?out)\b)/iu;
const CHINESE_PARALLEL_COUNT = /(?:并行|并发|同时|多路).{0,24}?(?:开|启|运行|调用|委派)?\s*(?<!第\s{0,8})(?<![一二两三四五六七八九十\d])([一二两三四五六七八九十\d]{1,3})\s*(?:个|路)?\s*(?:[a-z0-9._/-]+(?:\s+|的\s*)){0,3}(?:agent|子\s*agent|工作者)/iu;
// Chinese requests commonly put the count before the scheduling verb, for
// example "安排4个Agent并行调研...". Keep this separate from the existing
// pattern so a later "另安排一个汇总Agent" is not mistaken for the fan-out.
const CHINESE_COUNT_BEFORE_PARALLEL = /(?:安排|开|启|启动|开启|委派)?\s*(?<!第\s{0,8})(?<![一二两三四五六七八九十\d])([一二两三四五六七八九十\d]{1,3})\s*(?:个|路)?\s*(?:[a-z0-9._/-]+(?:\s+|的\s*)){0,3}(?:agent|子\s*agent|工作者).{0,24}?(?:并行|并发|同时)/iu;
const ENGLISH_INDEPENDENT_BRANCH_COUNT = /\b(?:([a-z0-9]+)\s+(?:independent|separate|distinct)\s+|(?:independent|separate|distinct)\s+([a-z0-9]+)\s+)(?:branches|workstreams|tracks|research\s+streams|lines\s+of\s+(?:inquiry|work))\b/iu;
const ENGLISH_INDEPENDENT_BRANCH_UNCOUNTED = /\b(?:multiple|several)\s+(?:independent|separate|distinct)\s+(?:branches|workstreams|tracks|research\s+streams|lines\s+of\s+(?:inquiry|work))\b/iu;
const CHINESE_INDEPENDENT_BRANCH_COUNT = /([一二两三四五六七八九十\d]{1,3})\s*(?:个|条|路)?\s*(?:独立|不同|分开)\s*(?:调研|研究|工作)?(?:分支|路径|方向|工作流)/iu;
const CHINESE_INDEPENDENT_BRANCH_UNCOUNTED = /(?:多个|若干)\s*(?:独立|不同|分开)\s*(?:调研|研究|工作)?(?:分支|路径|方向|工作流)/iu;
const PARALLEL_COUNT_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
  "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
};

const ROLE_GROUP_ALIASES: Record<string, string[]> = {
  architecture: ["architects", "architecture agents", "architecture nodes"],
  frontend: ["frontend agents", "frontend nodes", "frontends"],
  implementation: ["core implementers", "implementation agents"],
  research: ["researchers", "research agents", "research nodes"],
  analyst: ["analysts", "analysis agents", "analysis nodes"],
  documentation: ["writers", "technical writers", "documentation agents", "documentation nodes"],
  test: ["testers", "test agents", "test nodes"],
  review: ["reviewers", "review agents", "review nodes"],
};

function normalized(value: string): string {
  return value.toLowerCase().replace(/[_-]+/gu, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function parallelCount(value: string | undefined): number | null {
  if (!value) return null;
  const normalizedValue = value.trim().toLowerCase();
  if (/^\d{1,2}$/u.test(normalizedValue)) return Number(normalizedValue);
  if (PARALLEL_COUNT_WORDS[normalizedValue]) return PARALLEL_COUNT_WORDS[normalizedValue]!;
  const chinese = normalizedValue.match(/^十([一二三四五六七八九])$/u);
  return chinese?.[1] ? 10 + (PARALLEL_COUNT_WORDS[chinese[1]] || 0) : null;
}

export function parseParallelJoinIntent(value: string): ParallelJoinIntent {
  const objective = String(value || "");
  const english = objective.match(ENGLISH_PARALLEL_COUNT);
  const chinese = objective.match(CHINESE_PARALLEL_COUNT);
  const chineseCountBeforeParallel = objective.match(CHINESE_COUNT_BEFORE_PARALLEL);
  const agentCount = parallelCount(
    english?.[1] || english?.[2] || chinese?.[1] || chineseCountBeforeParallel?.[1],
  );
  const englishBranches = objective.match(ENGLISH_INDEPENDENT_BRANCH_COUNT);
  const chineseBranches = objective.match(CHINESE_INDEPENDENT_BRANCH_COUNT);
  const branchCount = parallelCount(englishBranches?.[1] || englishBranches?.[2] || chineseBranches?.[1]);
  const countedAgents = agentCount !== null && agentCount > 1;
  const independentBranches = (branchCount !== null && branchCount > 1) ||
    ENGLISH_INDEPENDENT_BRANCH_UNCOUNTED.test(objective) ||
    CHINESE_INDEPENDENT_BRANCH_UNCOUNTED.test(objective);
  return {
    required: (countedAgents || independentBranches) && PARALLEL_JOIN_SEMANTICS.test(objective),
    parallel_agent_count: countedAgents ? agentCount : independentBranches ? branchCount : null,
    fan_out_kind: countedAgents ? "counted_agents" : independentBranches ? "independent_branches" : null,
  };
}

function aliasesFor(node: DagIntentTopologyNode): string[] {
  const nodeIdMarker = normalized(node.node_id.match(/^(?:node[_-])?([a-z])(?:[_-]|$)/iu)?.[1] || "");
  const nameMarker = normalized(node.name.match(/^(?:节点\s*)?([a-z])(?:[\s:：·-]|$)/iu)?.[1] || "");
  // A descriptive name may begin with another node's marker, for example
  // "A 设计的状态冲突..." on node B. Only expose a name marker when it agrees
  // with the stable node id; the id remains the authoritative short alias.
  const namedMarker = nameMarker && (!nodeIdMarker || nameMarker === nodeIdMarker) ? nameMarker : "";
  return unique([
    // Stable node IDs are the least ambiguous reference in a user-authored
    // topology (for example, "research -> tester"). Keep human names and
    // roles as fallbacks, but never require the model to repeat display copy.
    node.node_id,
    nodeIdMarker,
    namedMarker,
    node.name,
    node.name.replace(/节点$/u, ""),
    // "north.csv 提取" is commonly referenced as "north" in an explicit chain.
    node.name.match(/^([a-z][a-z0-9_-]*)\.(?:csv|json|txt)(?:\s|$)/iu)?.[1] || "",
    node.role || "",
    node.agent_id || "",
    ...(node.aliases || []),
  ].map(normalized).filter((alias) => alias.length >= 2 || alias === normalized(node.node_id)
    || alias === nodeIdMarker || alias === namedMarker));
}

function referenceIds(value: string, nodes: DagIntentTopologyNode[]): string[] {
  const text = normalized(value);
  if (!text) return [];
  const aliases = new Map<string, DagIntentTopologyNode[]>();
  for (const node of nodes) {
    for (const alias of aliasesFor(node)) {
      const entries = aliases.get(alias) || [];
      entries.push(node);
      aliases.set(alias, entries);
    }
  }

  const matches: Array<{ start: number; end: number; alias: string; nodes: DagIntentTopologyNode[] }> = [];
  for (const [alias, matchingNodes] of aliases.entries()) {
    const referenceText = alias.length === 1 ? value.toLowerCase() : text;
    let offset = 0;
    while (offset < referenceText.length) {
      const start = referenceText.indexOf(alias, offset);
      if (start < 0) break;
      const end = start + alias.length;
      const before = start === 0 ? " " : referenceText[start - 1]!;
      const after = end === referenceText.length ? " " : referenceText[end]!;
      const identifierBoundary = /^[a-z0-9 ]+$/iu.test(alias) ? /[_a-z0-9-]/iu : /[a-z0-9_]/iu;
      if (!identifierBoundary.test(before) && !identifierBoundary.test(after)) {
        matches.push({ start, end, alias, nodes: matchingNodes });
      }
      offset = start + 1;
    }
  }

  const longestMatches = matches.filter((candidate) => !matches.some((other) =>
    other !== candidate &&
    other.start <= candidate.start &&
    other.end >= candidate.end &&
    other.alias.length > candidate.alias.length
  ));
  const matchedIds = longestMatches
    .sort((left, right) => left.start - right.start || right.alias.length - left.alias.length)
    .flatMap((match) => match.nodes.map((node) => node.node_id));

  for (const node of nodes) {
    const role = normalized(node.role || "");
    if (!role) continue;
    const groupAliases = ROLE_GROUP_ALIASES[role] || [];
    if (groupAliases.some((alias) => text.includes(normalized(alias)))) matchedIds.push(node.node_id);
  }
  if (/\b(?:both\s+)?implementation\s+(?:agents|nodes)\b/iu.test(text)) {
    matchedIds.push(...nodes
      .filter((node) => ["frontend", "implementation"].includes(normalized(node.role || "")))
      .map((node) => node.node_id));
  }
  return unique(matchedIds);
}

function pairKey(left: string, right: string): string {
  return [left, right].sort().join("|");
}

function topologyText(value: string, nodes: DagIntentTopologyNode[] = []): string {
  // Package constraints describe the implementation, rather than graph prerequisites.
  return String(value || "").replace(/\b(?:execution_purpose|requires_upstream_evidence|evidence_mode|requires_live_verification)\s*=\s*[a-z_]+/giu, " ")
    .replace(/无(?:第三方|外部)?依赖(?:的)?\s*(?=(?:node(?:\.?js)?|javascript|typescript|python|http)\b|服务|应用|脚本|实现|项目)|不依赖(?:任何)?(?:第三方|外部)(?:库|包|模块|框架)/giu, "")
    .replace(/(?:不(?:可|能|得)?|不要|无需|禁止)\s*依赖\s*(?:[a-z][a-z0-9_-]*\s*)?(?:的\s*)?默认(?:模型|配置|绑定)/giu, "")
    .replace(/^[\t ]*【([^】\r\n]*)】[\t ]*/gmu, (_match, heading: string) => {
    const text = heading.trim();
    const dependency = text.match(/^(.+?)\s*(?:同时)?依赖\s*(.+)$/u);
    const nodeReference = /^(?:节点\s*)?[a-z](?:\s*节点)?$|^(?:节点\s*)?[一二两三四五六七八九十\d]+(?:\s*个?节点)?$|^nodes?\s+\d+$/iu;
    const explicitDependency = /^.+?\s+(?:depends?|must\s+depend)\s+on\s+\S/iu.test(text) || Boolean(dependency && (
      referenceIds(dependency[1]!, nodes).length || referenceIds(dependency[2]!, nodes).length ||
      nodeReference.test(dependency[1]!.trim()) || nodeReference.test(dependency[2]!.trim())
    ));
    const explicitParallel = /\bin\s+parallel\b|\bparallel\s+with\b|\bconcurrently\b/iu.test(text) ||
      /并行|同时执行/u.test(text) && (referenceIds(text, nodes).length > 0 || /节点|[a-z]\s*(?:和|与|、|and)|[、,，]/iu.test(text));
    return /->|→/u.test(text) || explicitDependency || explicitParallel ? `${heading}。` : "";
  });
}

export function hasExplicitDagTopologyIntent(value: string): boolean {
  return TOPOLOGY_SYNTAX.test(topologyText(value));
}

/**
 * Resolves only explicit dependency language. Partial statements (a named node
 * the Proposal does not have) remain gaps so a Proposal cannot silently replace
 * the user's topology; sentences the parser cannot read at all become warnings
 * the reviewer sees on the plan.
 */
export function resolveExplicitDagIntentTopology(
  value: string,
  nodes: DagIntentTopologyNode[],
): DagIntentTopologyResult {
  // Resolve a local pronoun only inside an unambiguous numbered declaration.
  // Other uses of "this node" remain gaps rather than guessing a graph edge.
  const objective = topologyText(value, nodes).replace(
    /^(\s*\d{1,2}[.、)]\s*)([^:：\r\n]+)([:：])([^\r\n]*)/gmu,
    (line, prefix: string, label: string, separator: string, body: string) => {
      const ids = referenceIds(label, nodes);
      return ids.length === 1 ? `${prefix}${label}${separator}${body.replace(/(?:此|该|本)节点/gu, ids[0]!)}` : line;
    },
  );
  const required = hasExplicitDagTopologyIntent(objective);
  const edgeMap = new Map<string, DagIntentTopologyEdge>();
  const parallelMap = new Map<string, [string, string]>();
  const exclusiveDependencies: DagIntentTopologyResult["exclusive_dependencies"] = [];
  const mentioned = new Set<string>();
  const gaps: string[] = [];
  const warnings: string[] = [];
  const ordinalNodeIds = new Map<number, string>();
  for (const line of objective.split(/\r?\n/u)) {
    const ordinal = Number(line.match(/^\s*(\d{1,2})[.、)]/u)?.[1]);
    if (!Number.isInteger(ordinal) || ordinal <= 0) continue;
    const ids = referenceIds(line.match(/^\s*\d{1,2}[.、)]\s*([^:：\r\n]+)[:：]/u)?.[1] || line, nodes);
    if (ids.length === 1) ordinalNodeIds.set(ordinal, ids[0]!);
  }
  // Counted entity references must agree with names explicitly present in the
  // request. Do not guess from every worker (which may include a reviewer).
  const cityNodes = nodes.filter(node => {
    const label = node.name.match(/^[\u3400-\u9fff]+/u)?.[0]?.replace(/(?:节点|调研|研究|薪酬).*$/u, "") || "";
    return label.length >= 2 && label.length <= 8 &&
      new RegExp(`(?:${label}\\s*[、，,和与及]|[、，,和与及]\\s*${label})`, "u").test(value);
  }).map(node => node.node_id);
  const references = (text: string): string[] => unique([
    ...referenceIds(text, nodes),
    ...(() => {
      const count = parallelCount(text.match(/([一二两三四五六七八九十\d]+)\s*(?:个城市|座城市|城)(?:结果)?/u)?.[1]);
      return count && count === cityNodes.length ? cityNodes : [];
    })(),
    ...(/汇总(?:\s*[/+与和]\s*PDF)?(?:节点|\s*agent)/iu.test(text) ? (() => {
      const targets = nodes.filter(node => /汇总/u.test(node.name));
      return targets.length === 1 ? [targets[0]!.node_id] : [];
    })() : []),
    ...[...text.matchAll(/(?:节点\s*([一二两三四五六七八九十\d]+)|\bnodes?\s+(\d+)\b|第\s*([一二两三四五六七八九十\d]+)\s*个?节点)/giu)]
      .flatMap((match) => {
        const ordinal = parallelCount(match[1] || match[2] || match[3]);
        return ordinal ? ordinalNodeIds.get(ordinal) || nodes[ordinal - 1]?.node_id || [] : [];
      }),
  ]);

  const addReferences = (ids: string[]): void => ids.forEach((id) => mentioned.add(id));
  const addEdges = (sources: string[], targets: string[], statement: string): void => {
    addReferences(sources);
    addReferences(targets);
    if (!sources.length || !targets.length) {
      gaps.push(`Could not resolve every node in explicit dependency: ${statement.trim()}`);
      return;
    }
    for (const source of sources) {
      for (const target of targets) {
        if (source === target) continue;
        edgeMap.set(`${source}->${target}`, { from_node_id: source, to_node_id: target });
      }
    }
  };
  const addParallel = (ids: string[], statement: string): void => {
    addReferences(ids);
    if (ids.length < 2) {
      gaps.push(`Could not resolve every node in explicit parallel group: ${statement.trim()}`);
      return;
    }
    for (let left = 0; left < ids.length; left += 1) {
      for (let right = left + 1; right < ids.length; right += 1) {
        parallelMap.set(pairKey(ids[left]!, ids[right]!), [ids[left]!, ids[right]!]);
      }
    }
  };

  // Preserve file names and versioned model identifiers such as README.md and
  // gpt-5.6-terra while still separating ordinary prose sentences.
  const statements = objective.split(/(?:\r?\n|[;。；]+|\.(?=\s|$))/u).map((item) => item.trim()).filter(Boolean);
  const previouslyReferenced = new Set<string>();
  for (const statement of statements) {
    const priorReferences = [...previouslyReferenced];
    references(statement).forEach(id => previouslyReferenced.add(id));
    const antecedentSources = (targets: string[], count = 2): string[] => {
      const parallel = unique([...parallelMap.values()].flat());
      const antecedents = parallel.length === count ? parallel : priorReferences;
      return antecedents.length === count && !antecedents.some(id => targets.includes(id)) ? antecedents : [];
    };
    if (!TOPOLOGY_SYNTAX.test(statement)) continue;

    // A saved workflow can name its workers by count rather than by ID. Only
    // resolve this when the entire worker set is unambiguous; never include
    // the named join target in the parallel group.
    const countedJoin = statement.match(/^(?:保留|使用|安排)?\s*([一二两三四五六七八九十\d]{1,3})\s*个?\s*(?:互不依赖的?|独立的?)?\s*并行\s*(?:workers?|agents?|工作者)\s*(?:再|然后)?\s*汇入\s*(.+)$/iu);
    if (countedJoin) {
      const count = parallelCount(countedJoin[1]);
      const targets = references(countedJoin[2]!);
      const workers = nodes.filter(node => node.agent_id && !targets.includes(node.node_id)).map(node => node.node_id);
      if (count && count > 1 && targets.length === 1 && workers.length === count) {
        addParallel(workers, statement);
        addEdges(workers, targets, statement);
      } else gaps.push(`Could not resolve the counted parallel workers and join target: ${statement}`);
      continue;
    }

    // A counted fan-out followed by synthesis has its own structural
    // contract. Treating every mentioned Agent as parallel would incorrectly
    // include the synthesis node and reject its required incoming edges.
    if (parseParallelJoinIntent(statement).required) continue;

    const arrowGroups = statement.split(/\s*(?:->|→)\s*/u);
    if (arrowGroups.length > 1) {
      if (/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*[^\n]*?(?:->|→)\s*[1-5][0-9]{2}\b/iu.test(statement)) continue;
      const groups = arrowGroups.map((group) => references(group));
      groups.forEach(addReferences);
      if (groups.some((group) => group.length === 0)) {
        const phaseOverview = !groups[0]!.length
          && /(?:流程|阶段|workflow|phases?)\s*[:：]/iu.test(arrowGroups[0]!)
          && /并行|并发|\bparallel\b|\bconcurrent\b/iu.test(arrowGroups[0]!);
        if (phaseOverview) warnings.push(`Could not resolve the phase overview into exact nodes; explicit node dependencies are checked separately: ${statement}`);
        else gaps.push(`Could not resolve every node in explicit dependency chain: ${statement}`);
      } else {
        for (let index = 0; index < groups.length - 1; index += 1) {
          addEdges(groups[index]!, groups[index + 1]!, statement);
        }
      }
      continue;
    }

    const parallelAfter = statement.match(/^(.+?)\s+(?:run|execute|work)\s+in\s+parallel\s+after\s+(.+)$/iu);
    if (parallelAfter) {
      const targets = references(parallelAfter[1] || "");
      const sources = references(parallelAfter[2] || "");
      addParallel(targets, statement);
      addEdges(sources, targets, statement);
      continue;
    }
    const afterParallel = statement.match(/^after\s+(.+?)[,:，]?\s+(.+?)\s+(?:run|execute|work)\s+in\s+parallel$/iu);
    if (afterParallel) {
      const sources = references(afterParallel[1] || "");
      const targets = references(afterParallel[2] || "");
      addParallel(targets, statement);
      addEdges(sources, targets, statement);
      continue;
    }
    const chineseParallelAfter = statement.match(/^(.+?)(?:在|于)?(.+?)(?:之后|后)(?:并行|同时执行)$/u);
    if (chineseParallelAfter) {
      const targets = references(chineseParallelAfter[1] || "");
      const sources = references(chineseParallelAfter[2] || "");
      addParallel(targets, statement);
      addEdges(sources, targets, statement);
      continue;
    }

    const postposedDependency = statement.match(/依赖\s*(两者|二者)\s*的\s*(.+)$/u);
    if (postposedDependency) {
      const targets = references(postposedDependency[2]!.split(/[，,]/u)[0]!);
      addEdges(antecedentSources(targets), targets, statement);
      continue;
    }

    // Here "依赖结果" is a noun: the named reader consumes the preceding
    // sources. Later prose about a four-city table must not become an operand.
    const dependencyResults = statement.match(/^(.+?)读取(.+?)依赖结果(?:[，,]|$)/u);
    if (dependencyResults) {
      addEdges(references(dependencyResults[2]!), references(dependencyResults[1]!), statement);
      continue;
    }

    const dependency = statement.match(/^(.+?)\s+(?:depends?|must\s+depend)\s+(?:only\s+)?on\s+(?:only\s+)?(?:both\s+)?(.+)$/iu)
      || statement.match(/^(.+?)\s*(?:同时)?依赖\s*(.+)$/u);
    if (dependency) {
      if (/(?:安装|下载|升级|卸载)(?:项目|额外)?\s*$/u.test(dependency[1]!)) continue;
      if (NO_PREREQUISITES.test(statement)) {
        const roots = references(statement);
        addReferences(roots);
        if (!roots.length) gaps.push(`Could not resolve the root node in explicit dependency: ${statement}`);
        if (/互不依赖|并行|并发|同时执行/u.test(statement)) addParallel(roots, statement);
      } else {
        const sourceText = (dependency[2] || "").replace(/^(nodes?|节点)\s*[:：]\s*/iu, "$1 ")
          .split(/[，,]\s*(?:不(?:再|直接)?依赖|不得依赖|without depending|do not depend)/iu)[0]!
          .split(/[，,](?=\s*(?:然后|随后|必须|需要|明确|仅用|只用|使用|通过|工具|(?:节点\s*)?[a-z]\s*(?:是|为|负责|仅|用|读取|生成|检查)))/iu)[0] || "";
        const sources = references(sourceText.split(/[:：]/u)[0] || "");
        let targetText = dependency[1] || "";
        const parallelPrefix = targetText.match(/^(.+?(?:并行[^，,]*|[^，,]*并行))[，,]\s*(?:然后|随后|再由|再)?\s*(.+)$/u);
        if (parallelPrefix) {
          addParallel(references(parallelPrefix[1]!), statement);
          targetText = parallelPrefix[2]!;
        }
        const targets = references(targetText);
        if (!sources.length && /^(?:两者|二者|both|both\s+of\s+them)$/iu.test(sourceText.trim())) {
          sources.push(...antecedentSources(targets));
        }
        const countedAntecedent = sourceText.match(/^(?:这|上述|以上|前述)([一二两三四五六七八九十\d]+)\s*个\s*(?:节点|agents?)(?=[、，,\s]|$)/iu);
        const antecedentCount = parallelCount(countedAntecedent?.[1]);
        if (!sources.length && antecedentCount && antecedentCount > 1) {
          sources.push(...antecedentSources(targets, antecedentCount));
        }
        const workerGroup = sourceText.match(/^(?:全部|所有|all)\s*([一二两三四五六七八九十\d]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)?\s*个?\s*workers?\b/iu);
        if (workerGroup && targets.length === 1) {
          sources.length = 0;
          const workers = nodes.filter((node) => !targets.includes(node.node_id) && (!node.role || node.role === "worker"));
          const expectedCount = parallelCount(workerGroup[1]);
          if (workers.length > 0 && (expectedCount === null || expectedCount === workers.length)) {
            sources.push(...workers.map((node) => node.node_id));
          }
        }
        if (!sources.length && !targets.length && !workerGroup && !/(?:节点|\bnodes?\b)/iu.test(statement)
          && !dependency.slice(1).some((operand) => /^[a-z]$/iu.test(operand.trim()))) {
          warnings.push(`Unsupported explicit topology statement: ${statement}`);
          continue;
        }
        if (!sources.length && /^(?:原始结构|结果|成果|数据|内容)(?:读取|核对|阅读|\s|，|,|$)/u.test((dependency[2] || "").trim())) continue;
        addEdges(sources, targets, statement);
        if (sources.length && targets.length === 1 && /(?:只|仅)(?:直接)?依赖|\bdepends?\s+(?:only\s+on|on\s+only)\b/iu.test(statement)) {
          exclusiveDependencies.push({ node_id: targets[0]!, depends_on: sources });
        }
      }
      continue;
    }

    if (NO_PREREQUISITES.test(statement)) {
      const roots = references(statement);
      addReferences(roots);
      if (!roots.length) gaps.push(`Could not resolve the root node in explicit dependency: ${statement}`);
      if (!/(?:\bin\s+parallel\b|\bparallel\s+with\b|并行|并发|同时执行)/iu.test(statement)) continue;
    }

    const parallel = statement.match(/^(.+?)\s+(?:run|execute|work)\s+in\s+parallel(?:[,:，].*)?$/iu)
      || statement.match(/^(.+?)(?:并行(?:执行)?|同时执行)(?:[，,].*)?$/u)
      || statement.match(/^(?:[一二两三四五六七八九十\d]+\s*个?\s*)?并行节点(.+?)(?:分别|[，,]|$)/u);
    if (parallel) {
      addParallel(references(parallel[1] || ""), statement);
      continue;
    }

    const broadAgentParallel = /\b(?:all|multiple)\b[\s\S]{0,120}\b(?:agents?|branches?|tasks?|nodes?)\b[\s\S]{0,40}\b(?:in\s+parallel|concurrently)\b/iu.test(statement)
      || /\b(?:agents?|branches?|tasks?|nodes?)\b[\s\S]{0,40}\b(?:in\s+parallel|concurrently)\b/iu.test(statement);
    if (broadAgentParallel) {
      addParallel(nodes.filter((node) => Boolean(node.agent_id)).map((node) => node.node_id), statement);
      continue;
    }

    if (/(?:\bdepends?\s+on\b|\bin\s+parallel\b|\bconcurrently\b|依赖|并行|同时执行)/iu.test(statement)) {
      warnings.push(`Unsupported explicit topology statement: ${statement}`);
    }
  }

  return {
    required,
    edges: [...edgeMap.values()],
    parallel_pairs: [...parallelMap.values()],
    exclusive_dependencies: exclusiveDependencies,
    mentioned_node_ids: [...mentioned],
    gaps: unique(gaps),
    warnings: unique(warnings),
  };
}
