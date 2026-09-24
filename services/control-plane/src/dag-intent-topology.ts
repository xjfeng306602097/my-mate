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

const TOPOLOGY_SYNTAX = /(?:\bdepends?\s+on\b|\bin\s+parallel\b|\bparallel\s+with\b|\bconcurrently\b|(?:->|→)|依赖(?!关系)|并行|同时执行)/iu;
const PARALLEL_JOIN_SEMANTICS = /(?:\bwait\s+for\s+all\b|\bafter\s+all\s+(?:agents?\s+)?(?:complete|finish|return|report)\b|\bsynthesi[sz]e\b|\b(?:comparison|final|combined|summary)\s+report\b|全部(?:完成|结束|返回)(?:之后|以后|后)?|全部结果|汇总|合并|综合|对比|最终报告)/iu;
const ENGLISH_PARALLEL_COUNT = /(?:\b(?:parallel|concurrent|fan.?out)\b.{0,48}?\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:agents?|workers?)\b|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\s+(?:agents?|workers?)\b.{0,48}?\b(?:parallel|concurrent|fan.?out)\b)/iu;
const CHINESE_PARALLEL_COUNT = /(?:并行|并发|同时|多路).{0,24}?(?:开|启|运行|调用|委派)?\s*([一二两三四五六七八九十\d]{1,3})\s*(?:个|路)?\s*(?:agent|子\s*agent|工作者)/iu;
// Chinese requests commonly put the count before the scheduling verb, for
// example "安排4个Agent并行调研...". Keep this separate from the existing
// pattern so a later "另安排一个汇总Agent" is not mistaken for the fan-out.
const CHINESE_COUNT_BEFORE_PARALLEL = /(?:安排|开|启|启动|开启|委派)?\s*([一二两三四五六七八九十\d]{1,3})\s*(?:个|路)?\s*(?:agent|子\s*agent|工作者).{0,24}?(?:并行|并发|同时)/iu;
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
  return unique([
    // Stable node IDs are the least ambiguous reference in a user-authored
    // topology (for example, "research -> tester"). Keep human names and
    // roles as fallbacks, but never require the model to repeat display copy.
    node.node_id,
    node.name,
    node.role || "",
    node.agent_id || "",
    ...(node.aliases || []),
  ].map(normalized).filter((alias) => alias.length >= 2));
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
    let offset = 0;
    while (offset < text.length) {
      const start = text.indexOf(alias, offset);
      if (start < 0) break;
      const end = start + alias.length;
      const before = start === 0 ? " " : text[start - 1]!;
      const after = end === text.length ? " " : text[end]!;
      if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) {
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

export function hasExplicitDagTopologyIntent(value: string): boolean {
  return TOPOLOGY_SYNTAX.test(String(value || ""));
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
  const objective = String(value || "");
  const required = hasExplicitDagTopologyIntent(objective);
  const edgeMap = new Map<string, DagIntentTopologyEdge>();
  const parallelMap = new Map<string, [string, string]>();
  const mentioned = new Set<string>();
  const gaps: string[] = [];
  const warnings: string[] = [];
  const ordinalNodeIds = new Map<number, string>();
  for (const line of objective.split(/\r?\n/u)) {
    const ordinal = Number(line.match(/^\s*(\d{1,2})[.、)]/u)?.[1]);
    if (!Number.isInteger(ordinal) || ordinal <= 0) continue;
    const ids = referenceIds(line, nodes);
    if (ids.length === 1) ordinalNodeIds.set(ordinal, ids[0]!);
  }
  const references = (text: string): string[] => unique([
    ...referenceIds(text, nodes),
    ...[...text.matchAll(/(?:节点|nodes?)\s*(\d{1,2})/giu)]
      .flatMap((match) => ordinalNodeIds.get(Number(match[1])) || []),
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
  for (const statement of statements) {
    if (!TOPOLOGY_SYNTAX.test(statement)) continue;

    // A counted fan-out followed by synthesis has its own structural
    // contract. Treating every mentioned Agent as parallel would incorrectly
    // include the synthesis node and reject its required incoming edges.
    if (parseParallelJoinIntent(statement).required) continue;

    const arrowGroups = statement.split(/\s*(?:->|→)\s*/u);
    if (arrowGroups.length > 1) {
      const groups = arrowGroups.map((group) => references(group));
      groups.forEach(addReferences);
      if (groups.some((group) => group.length === 0)) {
        gaps.push(`Could not resolve every node in explicit dependency chain: ${statement}`);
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

    const dependency = statement.match(/^(.+?)\s+(?:depends?|must\s+depend)\s+on\s+(?:both\s+)?(.+)$/iu)
      || statement.match(/^(.+?)\s*(?:同时)?依赖\s*(.+)$/u);
    if (dependency) {
      if (/(?:无前置依赖|no\s+(?:prerequisite|upstream|prior)\s+dependenc)/iu.test(statement)) {
        const roots = references(dependency[1] || statement);
        addReferences(roots);
        if (!roots.length) gaps.push(`Could not resolve the root node in explicit dependency: ${statement}`);
      } else {
        addEdges(references(dependency[2] || ""), references(dependency[1] || ""), statement);
      }
      continue;
    }

    if (/(?:无前置依赖|no\s+(?:prerequisite|upstream|prior)\s+dependenc)/iu.test(statement)) {
      const roots = references(statement);
      addReferences(roots);
      if (!roots.length) gaps.push(`Could not resolve the root node in explicit dependency: ${statement}`);
      if (!/(?:\bin\s+parallel\b|\bparallel\s+with\b|并行|同时执行)/iu.test(statement)) continue;
    }

    const parallel = statement.match(/^(.+?)\s+(?:run|execute|work)\s+in\s+parallel$/iu)
      || statement.match(/^(.+?)(?:并行(?:执行)?|同时执行)$/u);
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
    mentioned_node_ids: [...mentioned],
    gaps: unique(gaps),
    warnings: unique(warnings),
  };
}
