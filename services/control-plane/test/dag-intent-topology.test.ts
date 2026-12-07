import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hasExplicitDagTopologyIntent, parseParallelJoinIntent, resolveExplicitDagIntentTopology } from "../src/dag-intent-topology.js";
import { buildProposalAgentRequirements } from "../src/dag-proposal-store.js";
import { generateDagDraft } from "../src/planner/index.js";
import { dagDefinitionFromPlannerDraft, evaluateExplicitDagIntentConformance, inferExplicitDagConcurrency, inferExplicitDagNodeCount, normalizeDagDefinition } from "../src/orchestration-protocol.js";
import type { DagDefinition } from "../src/types.js";

test("inline runtime settings do not become part of an explicit node reference", () => {
  const objective = "PDF节点execution_purpose=integration，requires_upstream_evidence=true、evidence_mode=mixed、requires_live_verification=false，仅依赖汇总，明确使用pdf_create和agent_dependency_result_read。";
  const nodes = [{ node_id: "summary", name: "汇总节点" }, { node_id: "pdf", name: "PDF节点" }];
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.edges, [{ from_node_id: "summary", to_node_id: "pdf" }]);
  assert.ok(resolveExplicitDagIntentTopology(objective, nodes.slice(1)).gaps.length);
});

test("the live four-city quantified reference resolves only the named city tasks and its join", () => {
  const cities = ["广州", "深圳", "北京", "上海"];
  const objective = "调研广州、深圳、北京、上海的 AI 工程师薪酬。请直接使用多 Agent DAG 执行，四个城市并行，汇总节点依赖四个城市结果。";
  const nodes = [...cities.map((city, index) => ({ node_id: `city_${index}`, name: `${city} AI 工程师薪酬调研 Agent`, agent_id: "researcher" })),
    { node_id: "summary", name: "四城汇总 Agent", agent_id: "synthesizer" }];
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.equal(topology.parallel_pairs.length, 6);
  assert.deepEqual(topology.edges, cities.map((_, index) => ({ from_node_id: `city_${index}`, to_node_id: "summary" })));
  const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "cities", revision: 1, title: "Cities", objective, source: { kind: "model" },
    nodes: nodes.map(node => ({ ...node, kind: "agent_task", agent_selector: { agent_id: node.agent_id, role: "worker" }, allowed_tools: [],
      depends_on: node.node_id === "summary" ? nodes.slice(0, 4).map(node => node.node_id) : [] })), edges: [] } as unknown as DagDefinition);
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
  definition.nodes.at(-1)!.depends_on.pop();
  definition.edges = definition.edges.filter(edge => edge.from_node_id !== "city_3");
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed", "still enforce every required dependency");
  assert.ok(resolveExplicitDagIntentTopology(objective, nodes.slice(1)).gaps.length, "missing named city must not be guessed");
  assert.ok(resolveExplicitDagIntentTopology(objective, [...nodes, { ...nodes[0]!, node_id: "duplicate" }]).gaps.length, "duplicate city is ambiguous");
  assert.ok(resolveExplicitDagIntentTopology(objective, [...nodes, { node_id: "summary2", name: "独立汇总 Agent" }]).gaps.length, "ambiguous join must not be guessed");
});

test("a compound summary PDF join does not turn counted city workers into mutual dependencies", () => {
  const cities = ["北京", "上海", "广州", "深圳"];
  const nodes = [...cities.map((city, index) => ({ node_id: `city_${index}`, name: `${city} AI/大模型岗位薪酬调研`, agent_id: "researcher" })),
    { node_id: "summary", name: "对照汇总与 PDF 交付", agent_id: "synthesizer" }];
  const objective = "研究北京、上海、广州、深圳薪酬。先创建提案等我确认：四城分别并行调研，再由一个汇总/PDF节点依赖全部四城成功。汇总节点读取四城依赖结果，交付四城样本对照表、原始口径、局限和可读来源URL，用pdf_create生成真实PDF并提供下载链接。";
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.equal(topology.parallel_pairs.length, 6);
  assert.deepEqual(topology.edges, cities.map((_, index) => ({ from_node_id: `city_${index}`, to_node_id: "summary" })));
  assert.ok(resolveExplicitDagIntentTopology(objective, nodes.slice(1)).gaps.length);
  assert.ok(resolveExplicitDagIntentTopology(objective, [...nodes, { node_id: "other_summary", name: "另一个汇总" }]).gaps.length);
});

test("explicit concurrency is independent of node counts and rejects invalid limits", () => {
  for (const request of ["五个工作节点，并发上限 4", "最大并发数：四", "maximum concurrency=4"]) assert.equal(inferExplicitDagConcurrency(request), 4);
  for (const request of ["四个调研节点", "并发上限 0", "最大并发 33"]) assert.equal(inferExplicitDagConcurrency(request), null);
});

test("single-node wording is an exact executable-node contract", () => {
  for (const request of ["创建一个单节点DAG", "Use a single-node DAG", "Use a one-node workflow"]) {
    assert.equal(inferExplicitDagNodeCount(request), 1, request);
  }
});
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

test("provided CSV data is input evidence rather than a promised deliverable", () => {
  const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "input-data", revision: 1, title: "Input data", objective: "Read inputs", source: { kind: "model" },
    nodes: [{ node_id: "deliver", name: "deliver", kind: "agent_task", agent_selector: { agent_id: "worker", role: "worker" }, depends_on: [], allowed_tools: [],
      output_contract: { expected_artifacts: ["result.xlsx", "result.pdf"] } }], edges: [] } as unknown as DagDefinition);
  for (const sources of [
    "north.csv、south.csv、refunds.csv、fees.csv 是人工测试数据，按 DATA-README.txt 规则处理，禁止修改原 CSV。",
    "输入文件 north.csv 和 DATA-README.txt 已有，禁止修改。",
    "Provided source files north.csv and DATA-README.txt are read-only.",
  ]) {
    const assessment = evaluateExplicitDagIntentConformance({ objective: `${sources} 创建 result.xlsx 和 result.pdf。`, definition });
    assert.deepEqual(assessment.required_artifacts, ["result.xlsx", "result.pdf"]);
    assert.deepEqual(assessment.missing_artifacts, []);
  }
});

test("review blocks extra dependencies, missing required input and unrequested chat-only files", () => {
  const objective = "读取必要输入 incoming/base.csv，工作区只读。不生成文件。left 和 right 并行。final 只直接依赖 left 和 right。";
  const make = (correct: boolean) => normalizeDagDefinition({ schema_version: 1, definition_id: "file-intent", revision: 1, title: "Read", objective,
    source: { kind: "model" }, edges: [], nodes: ["left", "right", "support", "final"].map(id => ({ node_id: id, name: id, kind: "agent_task",
      agent_selector: { agent_id: "worker", role: "worker" }, allowed_tools: id === "left" ? ["workspace_read_text"] : [],
      depends_on: id === "final" ? ["left", "right", ...(correct ? [] : ["support"])] : [],
      output_contract: id === "final" ? correct ? { delivery_mode: "conversation" } : { expected_artifacts: ["report.md"] } : {},
      metadata: id === "left" ? correct ? { required_workspace_inputs: ["incoming/base.csv"] } : { optional_workspace_inputs: ["incoming/base.csv"] } : {},
    })) } as unknown as DagDefinition);
  const bad = evaluateExplicitDagIntentConformance({ objective, definition: make(false) });
  assert.equal(bad.status, "failed");
  assert.match(bad.gaps.join("\n"), /required input incoming\/base\.csv as optional/u);
  assert.match(bad.gaps.join("\n"), /final adds a file deliverable/u);
  assert.match(bad.gaps.join("\n"), /Remove direct dependencies on support/u);
  const good = make(true);
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition: good }).status, "passed");
  good.nodes.find(n => n.node_id === "support")!.depends_on = ["left"];
  good.nodes.find(n => n.node_id === "right")!.depends_on = ["support"];
  assert.match(evaluateExplicitDagIntentConformance({ objective, definition: good }).gaps.join("\n"), /must remain parallel/u);
});

test("a file extraction group resolves short names in a seven-node arrow chain", () => {
  const inputs = ["north", "south", "refunds", "fees"];
  const nodes = [...inputs.map(id => ({ node_id: `extract_${id}`, name: `${id}.csv 提取` })),
    ...["reconcile", "review", "deliver"].map(id => ({ node_id: id, name: id }))];
  const topology = resolveExplicitDagIntentTopology("严格 7 节点：north、south、refunds、fees 四个独立提取节点同时启动 → reconcile 汇总 → review 独立审查 → deliver 交付。", nodes);
  assert.deepEqual(topology.gaps, []);
  for (const id of inputs) assert.ok(topology.edges.some(edge => edge.from_node_id === `extract_${id}` && edge.to_node_id === "reconcile"));
  const withModelConstraint = resolveExplicitDagIntentTopology("north → reconcile → review → deliver。后面三个节点也必须设置，不可依赖 default-agent 默认模型。", nodes);
  assert.deepEqual(withModelConstraint.gaps, []);
});

test("Chinese node names in continuous prose preserve parallel relationships", () => {
  const nodes = [{ node_id: "frontend", name: "前端" }, { node_id: "backend", name: "后端" }, { node_id: "join", name: "整合" }];
  const topology = resolveExplicitDagIntentTopology("请创建 DAG：前端和后端并行，完成后整合。", nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.parallel_pairs, [["frontend", "backend"]]);
});

test("counted parallel workers can join a named End without treating End as a worker", () => {
  const objective = "保留两个互不依赖的并行worker再汇入End。";
  const nodes = ["calc", "conflict", "end"].map(id => ({ node_id: id, name: id === "end" ? "End" : id,
    ...(id === "end" ? {} : { agent_id: "worker" }) }));
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.parallel_pairs, [["calc", "conflict"]]);
  assert.deepEqual(topology.edges, [{ from_node_id: "calc", to_node_id: "end" }, { from_node_id: "conflict", to_node_id: "end" }]);
  const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "counted-end", revision: 1,
    title: "Counted workers join", objective, source: { kind: "model" }, nodes: nodes.map(node => ({ ...node,
      kind: node.node_id === "end" ? "end" : "agent_task", agent_selector: node.node_id === "end" ? null : { agent_id: "worker", role: "worker" },
      depends_on: node.node_id === "end" ? ["calc", "conflict"] : [], allowed_tools: [] })), edges: [] } as unknown as DagDefinition);
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
  definition.nodes.at(-1)!.depends_on = ["calc"];
  definition.edges = definition.edges.filter(edge => edge.from_node_id !== "conflict");
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  assert.ok(resolveExplicitDagIntentTopology(objective, [...nodes, { node_id: "extra", name: "extra", agent_id: "worker" }]).gaps.length);
  assert.ok(resolveExplicitDagIntentTopology(objective, nodes.filter(node => node.node_id !== "conflict")).gaps.length);
});

test("a postposed End node resolves both previously named tasks and still enforces both edges", () => {
  const nodes = [
    { node_id: "calc", name: "金额核算", role: "worker" },
    { node_id: "conflict", name: "版本判断", role: "worker" },
    { node_id: "end", name: "End" },
  ];
  for (const reference of ["两者", "二者"]) for (const dependency of [
    `另设一个依赖${reference}的End控制节点，不增加Reviewer、人类Gate或第三个汇总Agent`,
    `End依赖${reference}`,
  ]) {
    const objective = `calc 节点核算金额。conflict 节点判断版本。两个节点同时启动；${dependency}。`;
    const topology = resolveExplicitDagIntentTopology(objective, nodes);
    assert.deepEqual(topology.gaps, [], objective);
    assert.deepEqual(topology.edges, [
      { from_node_id: "calc", to_node_id: "end" },
      { from_node_id: "conflict", to_node_id: "end" },
    ]);
    const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "both-end", revision: 1,
      title: "Both tasks join", objective, source: { kind: "model" },
      nodes: nodes.map(node => ({ ...node, kind: node.node_id === "end" ? "end" : "agent_task",
        agent_selector: node.node_id === "end" ? null : { agent_id: "worker", role: "worker" },
        depends_on: node.node_id === "end" ? ["calc", "conflict"] : [], allowed_tools: [] })), edges: [] } as unknown as DagDefinition);
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
    definition.nodes.at(-1)!.depends_on = ["calc"];
    definition.edges = definition.edges.filter(edge => edge.from_node_id !== "conflict");
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  }
  for (const objective of ["另设一个依赖二者的End控制节点。", "calc 节点核算。conflict 节点判断。extra 节点检查。另设一个依赖二者的End控制节点。"]) {
    assert.ok(resolveExplicitDagIntentTopology(objective, [...nodes, { node_id: "extra", name: "extra" }]).gaps.length > 0,
      "missing or ambiguous antecedents must not be guessed");
  }
});

test("input contract documents are not required outputs and Chinese prose is not part of an output path", () => {
  const objective = "将现有实现交付到 README.md 与 workboard/docs/architecture.md 的契约。integration 首先读取实际源码并运行测试，真实记录失败、退出码、源码摘要到workboard/docs/baseline.md。acceptance 仅在approved时复跑测试并写workboard/docs/acceptance.md。";
  const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "input-docs", revision: 1,
    title: "Validate current implementation", objective, source: { kind: "model" },
    nodes: ["integration", "acceptance"].map(id => ({ node_id: id, name: id, kind: "agent_task",
      agent_selector: { agent_id: "worker", role: "worker" }, allowed_tools: ["workspace_apply_operations"], depends_on: [],
      output_contract: { expected_artifacts: [`workboard/docs/${id === "integration" ? "baseline" : "acceptance"}.md`] } })),
    edges: [] } as unknown as DagDefinition);
  const check = () => evaluateExplicitDagIntentConformance({ objective, definition });
  assert.deepEqual(check().required_artifacts, ["workboard/docs/baseline.md", "workboard/docs/acceptance.md"]);
  assert.equal(check().status, "passed");
  definition.nodes[1]!.output_contract = {};
  assert.deepEqual(check().missing_artifacts, ["workboard/docs/acceptance.md"]);
  assert.equal(check().status, "failed");
});

test("stage-local parallel node references do not compress a complete Kanban workflow", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/kanban-stage-parallel.json", import.meta.url), "utf8"));
  const definition = normalizeDagDefinition(fixture.definition);
  for (const objective of [fixture.objective,
    "UX and architecture: two nodes can run in parallel, then implementation, review and human acceptance.",
    "先安排两个节点并发执行，之后开发、评审、人工审核和验收。",
  ]) {
    assert.equal(inferExplicitDagNodeCount(objective), null, objective);
  }
  const conformance = evaluateExplicitDagIntentConformance({ objective: fixture.objective, definition });
  assert.notEqual(conformance.status, "failed", JSON.stringify(conformance));
  assert.deepEqual(conformance.gaps, []);
  assert.equal(conformance.expected_node_count, null);
  assert.equal(conformance.actual_node_count, 7);
  for (const prefix of ["总共两个节点。", "必须包含两个节点。", "Use exactly two nodes. "]) {
    const objective = prefix + fixture.objective;
    assert.equal(inferExplicitDagNodeCount(objective), 2);
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  }
  assert.equal(definition.nodes.find(node => node.node_id === "review")?.rework?.return_to_node_id, "review");
  assert.equal(definition.nodes.find(node => node.node_id === "human_acceptance")?.rework?.return_to_node_id, "review");
});

test("model-qualified parallel worker counts do not count an ordinal synthesis Agent", () => {
  for (const model of ["deepseek-v4-pro", "deepseek flash", "deepseek flash的"]) {
    for (const text of [
      `安排4个 ${model} Agent 同时分别负责广州、深圳、北京、上海，第5个 Agent 汇总四个结果。`,
      `同时启动4个 ${model} Agent 分别调研四城，第 5 个 Agent 汇总。`,
    ]) assert.deepEqual(parseParallelJoinIntent(text), { required: true, parallel_agent_count: 4, fan_out_kind: "counted_agents" }, text);
  }
  assert.equal(parseParallelJoinIntent("多个 Agent 同时分别调研，第5个 Agent 汇总。").parallel_agent_count, null);
});

test("an explicit reviewable total outranks references to saved results from four nodes", () => {
  for (const count of ["恰好5个可审批节点", "总共五个可执行节点", "共计5个节点"]) {
    assert.equal(inferExplicitDagNodeCount(`建立${count}：4个独立并行研究worker，最后一个synthesis依赖全部四个worker。整合四个节点的已存成果。`), 5);
  }
});

test("a forbidden extra ordinal node is not a requested workflow total", () => {
  assert.equal(inferExplicitDagNodeCount("DAG 恰好四个工作节点。不额外创建第五个节点。"), 4);
  for (const objective of ["不额外创建第五个节点。", "不要增加五个节点。", "禁止使用五个节点。", "Do not add five nodes."]) {
    assert.equal(inferExplicitDagNodeCount(objective), null, objective);
  }
  assert.equal(inferExplicitDagNodeCount("恰好五个工作节点。"), 5);
});

test("numbered node pronouns and counted prior dependencies preserve the complete review fan-in", () => {
  const objective = "DAG 恰好四个工作节点，并发上限 2：\n1. north_extract：只读取 north.csv。\n2. south_extract：只读取 south.csv。此节点与 north_extract 无依赖，应并行运行。\n3. join：依赖上述两个节点，只使用它们的结构化结果。\n4. review：依赖前述三个节点，独立检查。\n不额外创建第五个节点。";
  const nodes = ["north_extract", "south_extract", "join", "review"].map(node_id => ({ node_id, name: node_id }));
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.parallel_pairs, [["south_extract", "north_extract"]]);
  assert.deepEqual(topology.edges.map(edge => `${edge.from_node_id}->${edge.to_node_id}`).sort(),
    ["north_extract->join", "south_extract->join", "north_extract->review", "south_extract->review", "join->review"].sort());
  const definition = normalizeDagDefinition({ schema_version: 1, definition_id: "numbered-review", revision: 1,
    title: "Numbered review", objective, source: { kind: "model" }, edges: [],
    nodes: nodes.map(node => ({ ...node, kind: "agent_task", agent_selector: { agent_id: "worker", role: "worker" }, allowed_tools: [],
      depends_on: node.node_id === "review" ? ["north_extract", "south_extract", "join"] : node.node_id === "join" ? ["north_extract", "south_extract"] : [] })),
  } as unknown as DagDefinition);
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
  definition.nodes.at(-1)!.depends_on = ["north_extract", "south_extract"];
  definition.edges = definition.edges.filter(edge => edge.from_node_id !== "join");
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  assert.ok(resolveExplicitDagIntentTopology("此节点与 north_extract 无依赖，应并行运行。", nodes).gaps.length);
});

test("a counted all-worker join resolves upstream nodes without treating the synthesis as its own dependency", () => {
  const workers = ["population", "gender", "age", "methodology"].map(node_id => ({ node_id, name: node_id, role: "worker", depends_on: [] as string[] }));
  const synthesis = { node_id: "synthesis", name: "synthesis", role: "worker", depends_on: workers.map(worker => worker.node_id) };
  const nodes = [...workers, synthesis];
  for (const statement of [
    "最后一个 synthesis 也使用本会话 deepseek-v4-pro，依赖全部四个 worker，读取真实依赖成果后只汇总交付一次。",
    "synthesis depends on all four workers.",
  ]) {
    const topology = resolveExplicitDagIntentTopology(statement, nodes);
    assert.deepEqual(topology.gaps, []);
    assert.deepEqual(topology.edges, workers.map(worker => ({ from_node_id: worker.node_id, to_node_id: synthesis.node_id })));
    const objective = `建立恰好5个可审批节点，整合四个节点的已存成果。${statement}`;
    const definition = { nodes: nodes.map(node => ({ ...node, kind: "agent_task", agent_selector: { role: "worker" }, allowed_tools: [], output_contract: {}, metadata: {} })), edges: [] } as unknown as DagDefinition;
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
    definition.nodes.at(-1)!.depends_on = [workers[0]!.node_id];
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  }
  assert.ok(resolveExplicitDagIntentTopology("synthesis依赖全部三个worker。", nodes).gaps.length > 0);
  assert.ok(resolveExplicitDagIntentTopology("unknown依赖全部四个worker。", nodes).gaps.length > 0);
});

test("an abstract parallel phase overview warns without blocking explicit node dependencies", () => {
  const nodes = ["ux_design", "architecture", "frontend", "backend", "review", "human_acceptance", "testing_passed"].map(node_id => ({ node_id, name: node_id }));
  const topology = resolveExplicitDagIntentTopology("保留原流程：UX与API架构并行→前后端实现→Review→人工验收→最终Testing。ux_design和architecture无依赖；frontend依赖ux_design和architecture；backend依赖architecture；review依赖frontend和backend；human_acceptance依赖review；testing_passed依赖human_acceptance。", nodes);
  assert.deepEqual(topology.gaps, []);
  assert.equal(topology.warnings.length, 1);
  assert.ok(topology.edges.some(edge => edge.from_node_id === "architecture" && edge.to_node_id === "frontend"));
  assert.ok(topology.edges.some(edge => edge.from_node_id === "human_acceptance" && edge.to_node_id === "testing_passed"));
  for (const statement of ["frontend→missing→review", "流程：missing→review"]) {
    assert.ok(resolveExplicitDagIntentTopology(statement, nodes).gaps.length, statement);
  }
});

test("Chinese mutual independence resolves names after the negative dependency phrase", () => {
  const objective = "仅两个互不依赖的 worker，名字分别为 clock-check、loop-check，均使用 deepseek-flash。没有 Reviewer。";
  const nodes = ["clock-check", "loop-check"].map(node_id => ({ node_id, name: node_id }));
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.edges, []);
  assert.deepEqual(topology.parallel_pairs, [["clock-check", "loop-check"]]);
});

test("Chinese no-dependency parallel roots do not become an unresolved dependency", () => {
  const nodes = ["ux_design", "architecture", "frontend", "backend", "review"].map(node_id => ({ node_id, name: node_id }));
  for (const negative of ["没有依赖", "没有前置依赖", "无依赖", "互不依赖"]) {
    for (const parallel of ["并发", "并行", "同时执行"]) {
      const topology = resolveExplicitDagIntentTopology(`ux_design与architecture${negative}${parallel}；frontend仅依赖ux_design；backend仅依赖architecture；review仅依赖frontend和backend。`, nodes);
      assert.deepEqual(topology.gaps, [], `${negative}${parallel}`);
      assert.deepEqual(topology.parallel_pairs, [["ux_design", "architecture"]]);
      assert.deepEqual(topology.edges, [
        { from_node_id: "ux_design", to_node_id: "frontend" },
        { from_node_id: "architecture", to_node_id: "backend" },
        { from_node_id: "frontend", to_node_id: "review" },
        { from_node_id: "backend", to_node_id: "review" },
      ]);
    }
  }
  assert.ok(resolveExplicitDagIntentTopology("ux_design与missing没有依赖并发。", nodes).gaps.length);
  assert.ok(resolveExplicitDagIntentTopology("frontend依赖missing。", nodes).gaps.length);
});

test("software dependency constraints do not become workflow node dependencies", () => {
  const nodes = ["frontend", "backend", "review"].map(node_id => ({ node_id, name: node_id }));
  for (const requirement of [
    "保留现有无依赖 Node.js 服务和小计行为。",
    "使用无依赖的 HTTP 服务。",
    "保留无第三方依赖的脚本。",
    "该实现不依赖第三方库。",
  ]) {
    const topology = resolveExplicitDagIntentTopology(requirement, nodes);
    assert.equal(topology.required, false, requirement);
    assert.deepEqual(topology.gaps, [], requirement);
    assert.deepEqual(topology.edges, [], requirement);
    const combined = resolveExplicitDagIntentTopology(`${requirement}review依赖frontend和backend。`, nodes);
    assert.deepEqual(combined.gaps, [], requirement);
    assert.deepEqual(combined.edges, [
      { from_node_id: "frontend", to_node_id: "review" },
      { from_node_id: "backend", to_node_id: "review" },
    ], requirement);
  }
});

test("named A/B parallel workers and C synthesis preserve three-node Chinese briefs", () => {
  const objective = "三个 worker 节点固定 deepseek-flash：A 和 B 并行，A 写需求，B 写用例；C 依赖 A、B，必须读取两个节点的完整成果。";
  const nodes = ["A", "B", "C"].map((node_id) => ({ node_id, name: node_id, kind: "agent_task", agent_selector: null,
    depends_on: node_id === "C" ? ["A", "B"] : [], allowed_tools: [], metadata: {} }));
  assert.equal(inferExplicitDagNodeCount(objective), 3);
  assert.equal(inferExplicitDagNodeCount("C 读取两个节点的完整成果。"), null);
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.parallel_pairs, [["A", "B"]]);
  assert.deepEqual(topology.edges, [{ from_node_id: "A", to_node_id: "C" }, { from_node_id: "B", to_node_id: "C" }]);
  const namedNodes = nodes.map((node) => ({ ...node, node_id: `${node.node_id.toLowerCase()}_worker`, name: `${node.node_id} 任务` }));
  const namedTopology = resolveExplicitDagIntentTopology(objective, namedNodes);
  assert.deepEqual(namedTopology.gaps, []);
  assert.deepEqual(namedTopology.parallel_pairs, [["a_worker", "b_worker"]]);
  assert.deepEqual(namedTopology.edges, [{ from_node_id: "a_worker", to_node_id: "c_worker" }, { from_node_id: "b_worker", to_node_id: "c_worker" }]);
  const definition = { nodes, edges: [] } as unknown as DagDefinition;
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
  definition.nodes[2]!.depends_on = ["A"];
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
});

test("reading dependency data is not an extra graph edge", () => {
  const nodes = [{ node_id: "A", name: "A" }, { node_id: "B", name: "B" }];
  const topology = resolveExplicitDagIntentTopology("B依赖A。续跑复用成功产物，仅执行依赖原始结构读取核对并返回completed。", nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.edges, [{ from_node_id: "A", to_node_id: "B" }]);
  assert.ok(resolveExplicitDagIntentTopology("节点2依赖不存在的节点。", nodes).gaps.length);
});

test("descriptive names cannot turn an unrelated leading marker into a reverse edge", () => {
  const nodes = [
    { node_id: "A", name: "离线计数器完整设计" },
    { node_id: "B", name: "A 设计的状态冲突与修正建议分析" },
    { node_id: "C", name: "最终汇总与可下载源文件生成" },
  ];
  const objective = "A（node_id=A）无依赖、无工具。B（node_id=B）依赖 A，是连续任务而非汇总，context_inheritance={mode:selected_snapshot,sources:[{node_id:A,field:typed_output,path:[report]}]}。C（node_id=C）依赖 A/B，是唯一 final_aggregate。";
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.edges, [
    { from_node_id: "A", to_node_id: "B" },
    { from_node_id: "A", to_node_id: "C" },
    { from_node_id: "B", to_node_id: "C" },
  ]);
});

test("parallel branch descriptions before a Chinese join do not become reverse dependencies", () => {
  const nodes = ["A", "B", "C"].map((node_id) => ({ node_id, name: `${node_id} · Contract` }));
  for (const objective of [
    "两个并行节点A、B，然后C依赖A和B，C是唯一final_aggregate。",
    "A、B并行，然后C依赖A,B，C生成最终报告。",
  ]) {
    const topology = resolveExplicitDagIntentTopology(objective, nodes);
    assert.deepEqual(topology.gaps, []);
    assert.deepEqual(topology.edges, [{ from_node_id: "A", to_node_id: "C" }, { from_node_id: "B", to_node_id: "C" }]);
    assert.deepEqual(topology.parallel_pairs, [["A", "B"]]);
  }
  assert.deepEqual(resolveExplicitDagIntentTopology("A,B依赖C。", nodes).edges,
    [{ from_node_id: "C", to_node_id: "A" }, { from_node_id: "C", to_node_id: "B" }]);
  assert.ok(resolveExplicitDagIntentTopology("A、B并行，然后C依赖不存在的节点。", nodes).gaps.length);
});

test("dependency reader instructions warn instead of inventing unresolved nodes", () => {
  const nodes = [{ node_id: "A", name: "A" }, { node_id: "B", name: "B" }];
  const topology = resolveExplicitDagIntentTopology("节点B依赖A。state_input无需重复映射全文，依赖reader可读取。", nodes);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.edges, [{ from_node_id: "A", to_node_id: "B" }]);
  assert.equal(topology.warnings.length, 1);
  for (const objective of ["B依赖reader。", "节点Z依赖reader。", "Z依赖X。", "unknown node depends on missing node."]) {
    assert.equal(resolveExplicitDagIntentTopology(objective, nodes).gaps.length, 1, objective);
  }
});

test("P3 dependency pagination brief ignores its heading and resolves marked IDs with descriptive names", () => {
  const objective = "【Harness依赖分页验收 P3】主Agent使用当前deepseek-v4-pro。请实际dag_propose可审批的两节点串行DAG，使用现有 Harness P2 计数器分析 Worker，全部节点固定deepseek-flash，fallback=forbid。节点A：为虚构离线计数器生成80条完整中文验收用例，编号AC-001至AC-080，每条都包含有意义的前置条件、操作步骤、期望结果，涵盖加减、刷新、异常存储、并发、恢复；最后单独写出尾部标记END-OF-P3-80-CASES。节点B依赖A：通过权限内的完整依赖成果，读取并核对全部80条的编号连续性和尾部标记，整理覆盖概览，原样引用AC-076至AC-080和尾部标记，生成唯一可下载harness-page-p3.md。不要重建缺页或臆造上游原文，不把分页当成数据截断；普通状态调度器处理，最终只汇总一次。不联网、不读写本地项目，无人为产出字数限制。";
  const nodes = [
    { node_id: "node_a_generate_cases", name: "生成80条计数器验收用例", depends_on: [] as string[] },
    { node_id: "node_b_verify_synthesize", name: "核对用例并生成harness-page-p3.md", depends_on: ["node_a_generate_cases"] },
  ].map((node) => ({ ...node, kind: "agent_task", agent_selector: null, allowed_tools: [], metadata: {},
    output_contract: { expected_artifacts: node.depends_on.length ? ["harness-page-p3.md"] : [] } }));
  const topology = resolveExplicitDagIntentTopology(objective, nodes);
  assert.equal(topology.required, true);
  assert.deepEqual(topology.edges, [{ from_node_id: nodes[0]!.node_id, to_node_id: nodes[1]!.node_id }]);
  assert.deepEqual(topology.gaps, []);
  assert.deepEqual(topology.warnings, []);
  assert.deepEqual(topology.parallel_pairs, []);
  const definition = { nodes, edges: [], objective } as unknown as DagDefinition;
  assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
  nodes[1]!.depends_on = [];
  nodes[0]!.depends_on = [nodes[1]!.node_id];
  const wrong = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(wrong.status, "failed");
  assert.ok(wrong.gaps.some((gap) => gap.includes("node_a_generate_cases -> node_b_verify_synthesize")));
});

test("dependency headings and task prose cannot hide unknown nodes, reversed edges or cycles", () => {
  const nodes = [
    { node_id: "node_a_generate_cases", name: "生成用例", depends_on: [] as string[] },
    { node_id: "node_b_verify_synthesize", name: "核对用例", depends_on: ["node_a_generate_cases"] },
  ];
  const heading = "【Harness依赖分页验收 P3】主Agent使用当前deepseek-v4-pro";
  assert.equal(hasExplicitDagTopologyIntent(heading), false);
  const headerOnly = resolveExplicitDagIntentTopology(heading, nodes);
  assert.equal(headerOnly.required, false);
  assert.deepEqual(headerOnly.gaps, []);
  assert.deepEqual(headerOnly.warnings, []);
  for (const heading of ["依赖分页验收", "依赖分析评审", "Release QA 依赖分页验收", "Integration依赖分析评审", "Dependency pagination acceptance", "Dependency analysis review"]) {
    const objective = `【${heading}】主Agent整理材料。`;
    const editorial = resolveExplicitDagIntentTopology(objective, nodes);
    assert.equal(hasExplicitDagTopologyIntent(objective), false, heading);
    assert.equal(editorial.required, false, heading);
    assert.deepEqual(editorial.edges, [], heading);
    assert.deepEqual(editorial.gaps, [], heading);
    assert.deepEqual(editorial.warnings, [], heading);
  }
  const inline = resolveExplicitDagIntentTopology("【依赖分页验收】节点B依赖A：核对B的报告。", nodes);
  assert.deepEqual(inline.edges, [{ from_node_id: nodes[0]!.node_id, to_node_id: nodes[1]!.node_id }]);
  assert.deepEqual(inline.gaps, []);
  for (const objective of ["【B依赖A】核对完整成果。", "【B depends on A】核对完整成果。", "【A -> B】核对完整成果。", "B depends on node: A.", "节点B依赖节点：A：核对成果。", "B depends on node: A: verify B's report."]) {
    const explicit = resolveExplicitDagIntentTopology(objective, nodes);
    assert.equal(hasExplicitDagTopologyIntent(objective), true);
    assert.deepEqual(explicit.gaps, [], objective);
    assert.deepEqual(explicit.edges, [{ from_node_id: nodes[0]!.node_id, to_node_id: nodes[1]!.node_id }], objective);
  }
  for (const objective of ["【A和B并行】分别执行。", "【A and B run in parallel】分别执行。"]) {
    const parallel = resolveExplicitDagIntentTopology(objective, nodes);
    assert.equal(hasExplicitDagTopologyIntent(objective), true);
    assert.deepEqual(parallel.gaps, [], objective);
    assert.deepEqual(parallel.parallel_pairs, [[nodes[0]!.node_id, nodes[1]!.node_id]], objective);
  }
  for (const objective of ["节点B依赖Z：读取A的完整成果。", "节点Z依赖A：交给B核对。", "节点B依赖ABC：读取A的成果。", "节点B依赖node_a_missing：读取A的成果。", "【Z依赖A】读取B的成果。", "【Z依赖X】读取B的成果。", "【Z -> A】读取B的成果。", "【Z and A run in parallel】读取B的成果。", "B depends on node: Z: read A's report."]) {
    const unknown = resolveExplicitDagIntentTopology(objective, nodes);
    assert.equal(unknown.gaps.length, 1, objective);
    assert.deepEqual(unknown.edges, [], objective);
  }
  const definition = { schema_version: 1, objective: "节点B依赖A。", nodes, edges: [] } as unknown as DagDefinition;
  const cyclic = resolveExplicitDagIntentTopology("节点B依赖A：核对。节点A依赖B：返工。", nodes);
  assert.deepEqual(cyclic.edges, [
    { from_node_id: nodes[0]!.node_id, to_node_id: nodes[1]!.node_id },
    { from_node_id: nodes[1]!.node_id, to_node_id: nodes[0]!.node_id },
  ]);
  nodes[0]!.depends_on = [nodes[1]!.node_id];
  assert.throws(() => normalizeDagDefinition(definition, { allowUnassignedAgentSelectors: true }),
    (error: { code?: string }) => error.code === "dag_definition_cycle");
  nodes[0]!.depends_on = [];
  nodes[1]!.depends_on = ["unknown"];
  assert.throws(() => normalizeDagDefinition(definition, { allowUnassignedAgentSelectors: true }),
    (error: { code?: string }) => error.code === "dag_definition_dependency_invalid");
});

test("Chinese-adjacent Latin node references preserve parallel branches and final dependencies", () => {
  const objective = "两个并行节点A和B分别为虚构离线计数器应用分析加一/减一的验收点与刷新持久化的验收点；最后节点C依赖A、B，读取两节点完整成果，创建唯一可下载harness-recovery-p2.md，返回文件引用。";
  for (const named of [false, true]) {
    const nodes = ["A", "B", "C"].map((marker) => ({
      node_id: named ? `${marker.toLowerCase()}_worker` : marker,
      name: `节点${marker}：验收分析`, kind: "agent_task", agent_selector: null,
      depends_on: marker === "C" ? (named ? ["a_worker", "b_worker"] : ["A", "B"]) : [],
      output_contract: { expected_artifacts: marker === "C" ? ["harness-recovery-p2.md"] : [] },
      allowed_tools: [], metadata: {},
    }));
    const topology = resolveExplicitDagIntentTopology(objective, nodes);
    assert.deepEqual(topology.gaps, []);
    assert.deepEqual(topology.warnings, []);
    assert.deepEqual(topology.parallel_pairs, [[nodes[0]!.node_id, nodes[1]!.node_id]]);
    assert.deepEqual(topology.edges, [
      { from_node_id: nodes[0]!.node_id, to_node_id: nodes[2]!.node_id },
      { from_node_id: nodes[1]!.node_id, to_node_id: nodes[2]!.node_id },
    ]);
    const definition = { nodes, edges: [] } as unknown as DagDefinition;
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
    nodes[2]!.depends_on.pop();
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
    assert.ok(resolveExplicitDagIntentTopology("最后节点D依赖A、B。", nodes).gaps.length);
    assert.ok(resolveExplicitDagIntentTopology("节点ABC依赖A、B。", nodes).gaps.length);
  }
});

test("a completion reference to two upstream nodes is not an exact total DAG size", () => {
  const objective = "请执行两个并行 deepseek-flash Sub Agent。两个节点完成后，由主 Agent 只汇总一次。";
  assert.equal(inferExplicitDagNodeCount(objective), null);
  assert.equal(inferExplicitDagNodeCount("必须包含三个节点。两个节点完成后执行汇总。"), 3);
  assert.equal(inferExplicitDagNodeCount("只要两个节点，不需要汇总。"), 2);
  const definition = {
    nodes: ["beijing", "shanghai", "summary"].map((node_id) => ({
      node_id, name: node_id, kind: "agent_task", agent_selector: null,
      depends_on: node_id === "summary" ? ["beijing", "shanghai"] : [],
      allowed_tools: [], metadata: {},
    })), edges: [],
  } as unknown as DagDefinition;
  assert.deepEqual(evaluateExplicitDagIntentConformance({ objective, definition }).gaps, []);
});

function seedRoleAgent(profileId: string, name: string, roles: string[]): void {
  seedAgentProfile({
    profile_id: profileId,
    name,
    description: `${name} for explicit DAG regression`,
    default_skills: [],
    allowed_tools: [
      "workspace_read_text",
      "workspace_search",
      "web_search",
      "workspace_apply_operations",
      "workspace_run_command",
    ],
    policy_tags: roles,
  });
}

test("ordinal dependencies resolve Chinese and numeric references without rewriting valid plans", () => {
  const nodes = [
    { node_id: "constraints_worker", name: "离线待办功能约束梳理" },
    { node_id: "testcase_worker", name: "40条测试用例设计" },
  ];
  for (const objective of [
    "节点一列出离线待办应用的5项功能约束；节点二依赖节点一，设计40条测试用例，每条包括前置条件、操作、预期结果，必须真实读取节点一的成果。",
    "节点2依赖节点1。",
    "Node 2 depends on node 1.",
  ]) {
    const topology = resolveExplicitDagIntentTopology(objective, nodes);
    assert.deepEqual(topology.gaps, []);
    assert.deepEqual(topology.edges, [{ from_node_id: "constraints_worker", to_node_id: "testcase_worker" }]);
    const definition = {
      nodes: nodes.map((node, index) => ({ ...node, kind: "agent_task", agent_selector: null,
        depends_on: index ? ["constraints_worker"] : [], allowed_tools: [], metadata: {} })),
      edges: [],
    } as unknown as DagDefinition;
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "passed");
    definition.nodes[1]!.depends_on = [];
    assert.equal(evaluateExplicitDagIntentConformance({ objective, definition }).status, "failed");
  }
  assert.equal(resolveExplicitDagIntentTopology("节点二依赖节点九。", nodes).gaps.length, 1);
  const reordered = resolveExplicitDagIntentTopology("1. testcase_worker\n2. constraints_worker\nNode 1 depends on node 2.", nodes);
  assert.deepEqual(reordered.edges, [{ from_node_id: "constraints_worker", to_node_id: "testcase_worker" }]);
});

test("asking the planner to choose dependencies does not prescribe an explicit edge", () => {
  const nodes = [{ node_id: "analysis", name: "分析" }, { node_id: "review", name: "复核" }];
  const instruction = "自行决定如何拆解、依赖关系和分工，不要把计划节点当作执行证据。";
  const autonomous = resolveExplicitDagIntentTopology(instruction, nodes);
  assert.equal(autonomous.required, false);
  assert.deepEqual(autonomous.gaps, []);
  const constrained = resolveExplicitDagIntentTopology(instruction + "复核 依赖 分析。", nodes);
  assert.equal(constrained.required, true);
  assert.deepEqual(constrained.edges, [{ from_node_id: "analysis", to_node_id: "review" }]);
  assert.deepEqual(constrained.gaps, []);
});

test("explicit topology parser resolves named dependencies, role groups, and parallel work", () => {
  const nodes = [
    { node_id: "research-a", name: "Research A", role: "research" },
    { node_id: "research-b", name: "Research B", role: "research" },
    { node_id: "analyst", name: "Analyst", role: "analyst" },
    { node_id: "writer", name: "Writer", role: "documentation" },
    { node_id: "reviewer", name: "Reviewer", role: "review" },
  ];
  const result = resolveExplicitDagIntentTopology([
    "Research A and Research B run in parallel.",
    "Analyst depends on both researchers.",
    "Writer depends on Analyst.",
    "Reviewer depends on Writer.",
  ].join(" "), nodes);
  assert.deepEqual(new Set(result.edges.map((edge) => `${edge.from_node_id}->${edge.to_node_id}`)), new Set([
    "research-a->analyst",
    "research-b->analyst",
    "analyst->writer",
    "writer->reviewer",
  ]));
  assert.deepEqual(result.parallel_pairs, [["research-a", "research-b"]]);
  assert.deepEqual(new Set(result.mentioned_node_ids), new Set(nodes.map((node) => node.node_id)));
  assert.deepEqual(result.gaps, []);
});

test("explicit topology parser resolves stable node IDs even when display names differ", () => {
  const nodes = [
    { node_id: "research", name: "Architecture Research", role: "worker" },
    { node_id: "backend", name: "Backend Risk Review", role: "specialist" },
    { node_id: "final_end", name: "Acceptance review complete", role: "orchestrator" },
  ];
  const result = resolveExplicitDagIntentTopology([
    "research -> backend",
    "backend -> final_end",
  ].join("\n"), nodes);
  assert.deepEqual(new Set(result.edges.map((edge) => `${edge.from_node_id}->${edge.to_node_id}`)), new Set([
    "research->backend",
    "backend->final_end",
  ]));
  assert.deepEqual(result.gaps, []);
});

test("conformance treats an explicit total node count as including explicit End nodes", () => {
  const objective = [
    "Use exactly seven nodes.",
    "1. decision: kind=agent_task.",
    "2. fast_path: kind=agent_task.",
    "3. approval_gate: kind=human_gate.",
    "4. specialist_decision: kind=agent_task.",
    "5. remediation: kind=agent_task.",
    "6. direct_end: kind=end.",
    "7. final_end: kind=end.",
  ].join("\n");
  const definition = {
    nodes: [
      ["decision", "agent_task"],
      ["fast_path", "agent_task"],
      ["approval_gate", "human_gate"],
      ["specialist_decision", "agent_task"],
      ["remediation", "agent_task"],
      ["direct_end", "end"],
      ["final_end", "end"],
    ].map(([node_id, kind]) => ({
      node_id,
      name: node_id,
      kind,
      agent_selector: null,
      depends_on: [],
      allowed_tools: [],
      metadata: {},
    })),
    edges: [],
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(result.expected_node_count, 7);
  assert.equal(result.actual_node_count, 5);
  assert.deepEqual(result.gaps, []);
});

test("conformance resolves an explicit Edge that terminates at an End node", () => {
  const objective = [
    "Use exactly two nodes.",
    "1. work: kind=agent_task.",
    "2. done: kind=end.",
    "- work / success -> done / input",
  ].join("\n");
  const definition = {
    nodes: [
      { node_id: "work", name: "work", kind: "agent_task", agent_selector: null, depends_on: [], allowed_tools: [], metadata: {} },
      { node_id: "done", name: "done", kind: "end", agent_selector: null, depends_on: ["work"], allowed_tools: [], metadata: {} },
    ],
    edges: [{ from_node_id: "work", to_node_id: "done" }],
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("R12 prompt preserves five Agents, explicit topology, and deny-all permission intent", async () => {
  resetTestRoot();
  seedRoleAgent("research-a", "Research A", ["research"]);
  seedRoleAgent("research-b", "Research B", ["research"]);
  seedRoleAgent("analyst", "Analyst", ["analysis"]);
  seedRoleAgent("writer", "Writer", ["documentation"]);
  seedRoleAgent("reviewer", "Reviewer", ["review"]);
  const intent = [
    "Use exactly five Agent nodes: Research A, Research B, Analyst, Writer, and Reviewer.",
    "Research A and Research B run in parallel. Analyst depends on both researchers. Writer depends on Analyst. Reviewer depends on Writer.",
    "Do not access the web, do not modify the Workspace, and do not use command tools.",
  ].join("\n");
  const draft = await generateDagDraft({
    intent,
    inputs: { goal: "Produce a verified competitor report" },
    max_agent_nodes: 5,
  }, { minimumAgentNodes: 5 });
  assert.equal(draft.draft_template.metadata?.planner_dag_shape, "explicit_dependency_graph");
  assert.equal(draft.registry_recommendations.length, 5);
  assert.equal(draft.registry_recommendations.every((item) => item.allowed_tools.every((tool) =>
    !["web_search", "workspace_apply_operations", "workspace_run_command"].includes(tool)
  )), true);
  const idByName = new Map(draft.draft_template.nodes.map((node) => [node.name, node.id]));
  const edges = new Set(draft.draft_template.edges.map((edge) => `${edge.from}->${edge.to}`));
  assert.equal(edges.has(`${idByName.get("Research A")}->${idByName.get("Analyst")}`), true);
  assert.equal(edges.has(`${idByName.get("Research B")}->${idByName.get("Analyst")}`), true);
  assert.equal(edges.has(`${idByName.get("Analyst")}->${idByName.get("Writer")}`), true);
  assert.equal(edges.has(`${idByName.get("Writer")}->${idByName.get("Reviewer")}`), true);
  assert.equal(edges.has(`${idByName.get("Reviewer")}->node_end`), true);

  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments: draft.registry_recommendations.map((item) => ({
      node_id: item.node_id,
      node_name: item.node_name,
      agent_id: item.agent_id,
      provider: null,
      model: null,
      allowed_tools: item.allowed_tools,
      allowed_skills: item.skill_ids,
      input_context: null,
      output_contract: null,
      metadata: { required_role: item.evidence?.required_role || null },
    })),
    missionSpec: null,
    sourceKind: "model",
    title: "R12 regression",
    objective: intent,
  });
  assert.equal(evaluateExplicitDagIntentConformance({ objective: intent, definition }).status, "passed");
});

test("R15 prompt compiles architecture fanout and downstream joins", async () => {
  resetTestRoot();
  seedRoleAgent("architect", "Architect", ["architecture"]);
  seedRoleAgent("frontend", "Frontend", ["frontend"]);
  seedRoleAgent("core", "Core Implementer", ["implementation"]);
  seedRoleAgent("tester", "Tester", ["test"]);
  seedRoleAgent("writer", "Technical Writer", ["documentation"]);
  seedRoleAgent("reviewer", "Reviewer", ["review"]);
  const intent = [
    "Use exactly six Agent roles: Architect, Frontend, Core Implementer, Tester, Technical Writer, and Reviewer.",
    "Frontend and Core Implementer run in parallel after Architect.",
    "Tester depends on both implementation nodes. Technical Writer depends on Core Implementer.",
    "Reviewer depends on Tester and Technical Writer.",
  ].join("\n");
  const draft = await generateDagDraft({ intent, inputs: { goal: "Build a release-ready application" }, max_agent_nodes: 6 }, { minimumAgentNodes: 6 });
  assert.equal(draft.draft_template.metadata?.planner_dag_shape, "explicit_dependency_graph");
  const idByName = new Map(draft.draft_template.nodes.map((node) => [node.name, node.id]));
  const edges = new Set(draft.draft_template.edges.map((edge) => `${edge.from}->${edge.to}`));
  for (const expected of [
    ["Architect", "Frontend"],
    ["Architect", "Core Implementer"],
    ["Frontend", "Tester"],
    ["Core Implementer", "Tester"],
    ["Core Implementer", "Technical Writer"],
    ["Tester", "Reviewer"],
    ["Technical Writer", "Reviewer"],
  ]) assert.equal(edges.has(`${idByName.get(expected[0]!)}->${idByName.get(expected[1]!)}`), true, expected.join(" -> "));

  const assignments = draft.registry_recommendations.map((item) => ({
    node_id: item.node_id,
    node_name: item.node_name,
    agent_id: item.agent_id,
    provider: null,
    model: null,
    allowed_tools: item.allowed_tools,
    allowed_skills: item.skill_ids,
    input_context: null,
    output_contract: null,
    metadata: { required_role: item.evidence?.required_role || null, capability_tags: item.evidence?.required_role ? [item.evidence.required_role] : [] },
  }));
  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments,
    missionSpec: null,
    sourceKind: "model",
    title: "R15 regression",
    objective: intent,
  });
  const requirements = buildProposalAgentRequirements({ definition, assignments });
  const architectRequirement = requirements.find((item) => item.node_id === idByName.get("Architect"));
  const implementationRequirement = requirements.find((item) => item.node_id === idByName.get("Core Implementer"));
  assert.deepEqual(architectRequirement?.capability_tags, ["architecture"]);
  assert.deepEqual(implementationRequirement?.capability_tags, ["implementation"]);
});

test("conformance rejects an equal-size graph that rewrites an explicit dependency", () => {
  const objective = "Research A and Research B run in parallel. Analyst depends on both researchers. Writer depends on Analyst. Reviewer depends on Writer.";
  const nodes = [
    { node_id: "research-a", name: "Research A", role: "research" },
    { node_id: "research-b", name: "Research B", role: "research" },
    { node_id: "analyst", name: "Analyst", role: "analyst" },
    { node_id: "writer", name: "Writer", role: "documentation" },
    { node_id: "reviewer", name: "Reviewer", role: "review" },
  ];
  const definition = {
    definition_id: "rewritten",
    schema_version: 1 as const,
    revision: 1,
    title: "Rewritten",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: nodes.map((node) => ({
      node_id: node.node_id,
      name: node.name,
      kind: "agent_task" as const,
      objective: node.name,
      agent_selector: { agent_id: node.node_id, agent_version: null, role: "worker" as const, capability_tags: [] },
      depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
      allowed_skills: [], allowed_tools: [], input_contract: { type: "object", properties: {}, required: [] },
      output_contract: { type: "object", properties: {}, required: [] }, acceptance_criteria: [], verification_steps: [],
      retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
      max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null,
      metadata: { planner_node_role: node.role },
    })),
    edges: [
      { edge_id: "a", from_node_id: "research-a", to_node_id: "analyst", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "b", from_node_id: "research-b", to_node_id: "analyst", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "wrong", from_node_id: "analyst", to_node_id: "reviewer", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "wrong-2", from_node_id: "reviewer", to_node_id: "writer", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
    ],
    initial_state: {}, state_schema: { type: "object", properties: {} }, policy: {},
    metadata: {}, created_at: new Date().toISOString(),
  };
  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("analyst -> writer")));
});

test("Chinese minimum node count and explicit file deliverables block compressed proposals", () => {
  const objective = "DAG 至少含四个清晰节点，并明确产出 README.md 和 test-checklist.md。";
  const definition = {
    definition_id: "minimum-deliverables",
    schema_version: 1 as const,
    revision: 1,
    title: "Compressed",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: ["plan", "test"].map((nodeId) => ({
      node_id: nodeId,
      name: nodeId,
      kind: "agent_task" as const,
      objective: nodeId,
      agent_selector: { agent_id: null, agent_version: null, role: "worker" as const, capability_tags: [] },
      depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
      allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: { expected_artifacts: nodeId === "plan" ? ["README.md"] : [] },
      acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
      max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
    })),
    edges: [], initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  };
  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "failed");
  assert.equal(result.expected_node_count, 4);
  assert.deepEqual(result.required_artifacts, ["README.md", "test-checklist.md"]);
  assert.deepEqual(result.missing_artifacts, ["test-checklist.md"]);
  assert.ok(result.gaps.some((gap) => gap.includes("at least 4")));
});

test("conformance accepts Windows artifact paths and broad parallel Agent instructions", () => {
  const objective = [
    "Build the Web applications with Node.js and Express.",
    "Deliver C:\\project\\my-mate\\e2e-output\\09-team-knowledge-base\\README.md and DESIGN-TEARDOWN.md.",
    "Run all four independent branches concurrently using multiple published gpt-5.6-terra agents in parallel.",
  ].join(" ");
  const agentNodes = ["knowledge", "resume", "research", "design"].map((nodeId, index) => ({
    node_id: nodeId,
    name: nodeId,
    kind: "agent_task" as const,
    objective: nodeId,
    agent_selector: { agent_id: `terra-${nodeId}`, agent_version: null, role: "specialist" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {},
    output_contract: {
      expected_artifacts: index === 0
        ? ["C:\\project\\my-mate\\e2e-output\\09-team-knowledge-base\\README.md"]
        : index === 3
          ? ["C:\\project\\my-mate\\e2e-output\\12-saas-design-recreation\\DESIGN-TEARDOWN.md"]
          : [],
    },
    acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const definition = {
    definition_id: "parallel-delivery",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel delivery",
    objective,
    source: { kind: "template" as const, template_id: "parallel-delivery", message_id: null },
    nodes: [
      ...agentNodes,
      {
        node_id: "done", name: "done", kind: "end" as const, objective: "done", agent_selector: null,
        depends_on: agentNodes.map((node) => node.node_id), join_policy: "all" as const, join_quorum: null, condition: null,
        state_input: {}, state_output: [], human_gate: null, allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {},
        acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
        max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
      },
    ],
    edges: agentNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: "done",
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const topology = resolveExplicitDagIntentTopology(objective, definition.nodes.map((node) => ({
    node_id: node.node_id,
    name: node.name,
    role: node.agent_selector?.role || null,
    agent_id: node.agent_selector?.agent_id || null,
  })));
  assert.equal(topology.parallel_pairs.length, 6);
  assert.deepEqual(topology.gaps, []);

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(result.expected_node_count, 4);
  assert.deepEqual(result.required_artifacts, [
    "C:/project/my-mate/e2e-output/09-team-knowledge-base/README.md",
    "DESIGN-TEARDOWN.md",
  ]);
  assert.deepEqual(result.missing_artifacts, []);
});

test("counted parallel research followed by comparison requires an all-join synthesis node", () => {
  const objective = "并行开3个agent同时调研国内外不同的儿童绘本app，全部完成后汇总对比优劣点。";
  const researchNodes = ["domestic", "international", "specialist"].map((nodeId) => ({
    node_id: nodeId,
    name: `${nodeId} research`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} products`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const definition = {
    definition_id: "parallel-without-synthesis",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: researchNodes,
    edges: [], initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.required, true);
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("all-join synthesis")));
});

test("counted parallel research passes with sibling roots and one all-join synthesis node", () => {
  const objective = "Run 3 agents in parallel, wait for all results, then synthesize a comparison report.";
  const researchNodes = ["domestic", "international", "specialist"].map((nodeId) => ({
    node_id: nodeId,
    name: `${nodeId} research`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} products`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const synthesis = {
    ...researchNodes[0]!,
    node_id: "synthesis",
    name: "Comparison report synthesis",
    objective: "Synthesize every research result into the final comparison report.",
    agent_selector: { agent_id: "synthesis-agent", agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: researchNodes.map((node) => node.node_id),
    join_policy: "all" as const,
  };
  const definition = {
    definition_id: "parallel-with-synthesis",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [...researchNodes, synthesis],
    edges: researchNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: synthesis.node_id,
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("independent branches describe fan-out roots rather than the total executable node count", () => {
  const objective = [
    "Research this task with two independent branches, then synthesize both results.",
    "The reviewer must reject the first deterministic draft, rework it once, then accept the revised result.",
  ].join(" ");
  const worker = (node_id: string) => ({
    node_id,
    name: node_id,
    kind: "agent_task" as const,
    objective: `Complete ${node_id}.`,
    agent_selector: null,
    depends_on: [],
    join_policy: "all" as const,
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    allowed_skills: [],
    allowed_tools: [],
    input_contract: {},
    output_contract: {},
    acceptance_criteria: [],
    verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    autonomy_mode: "assisted" as const,
    max_tool_rounds: null,
    max_runtime_seconds: null,
    reviewer_node_id: null,
    metadata: {},
  });
  const workerA = worker("worker_a");
  const workerB = worker("worker_b");
  const synthesis = { ...worker("synthesis"), name: "Synthesis", objective: "Synthesize both branch results.", depends_on: [workerA.node_id, workerB.node_id] };
  const reviewer = { ...worker("reviewer"), name: "Reviewer", kind: "reviewer" as const, objective: "Review the synthesized result.", depends_on: [synthesis.node_id] };
  const definition = {
    definition_id: "two-branch-review",
    schema_version: 1 as const,
    revision: 1,
    title: "Two branch review",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [workerA, workerB, synthesis, reviewer, { ...worker("end"), kind: "end" as const, agent_selector: null, depends_on: [reviewer.node_id] }],
    edges: [
      { edge_id: "worker-a-synthesis", from_node_id: workerA.node_id, from_port: "success", to_node_id: synthesis.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "worker-b-synthesis", from_node_id: workerB.node_id, from_port: "success", to_node_id: synthesis.node_id, to_port: "input", condition: null, label: null, priority: 1, metadata: {} },
      { edge_id: "synthesis-reviewer", from_node_id: synthesis.node_id, from_port: "success", to_node_id: reviewer.node_id, to_port: "input", condition: null, label: null, priority: 2, metadata: {} },
      { edge_id: "reviewer-end", from_node_id: reviewer.node_id, from_port: "success", to_node_id: "end", to_port: "input", condition: null, label: null, priority: 3, metadata: {} },
    ],
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(inferExplicitDagNodeCount(objective), null);
  assert.equal(result.expected_node_count, null);
  assert.equal(result.actual_node_count, 4);
  assert.deepEqual(result.gaps, []);

  const exactNodeObjective = `Use exactly two nodes. ${objective}`;
  const exactNodeResult = evaluateExplicitDagIntentConformance({ objective: exactNodeObjective, definition });
  assert.equal(inferExplicitDagNodeCount(exactNodeObjective), 2);
  assert.equal(exactNodeResult.status, "failed");
  assert.match(exactNodeResult.gaps.join("\n"), /Expected 2 executable nodes/);
});

test("count-before-parallel Chinese fan-out recognizes a separately assigned synthesis Agent", () => {
  const objective = "请安排4个Agent并行调研广州、北京、上海、深圳的工资数据，另安排一个汇总Agent等待四城结果。";
  const researchNodes = ["guangzhou", "beijing", "shanghai", "shenzhen"].map((nodeId) => ({
    node_id: `research_${nodeId}`,
    name: `Research ${nodeId}`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} salary data`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const synthesis = {
    ...researchNodes[0]!,
    node_id: "aggregate_comparison",
    name: "Aggregate comparison",
    objective: "汇总四城结果并生成比较报告",
    agent_selector: { agent_id: "aggregate-agent", agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: researchNodes.map((node) => node.node_id),
    join_policy: "all" as const,
  };
  const definition = {
    definition_id: "salary-research-fanout",
    schema_version: 1 as const,
    revision: 1,
    title: "Salary research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [...researchNodes, synthesis],
    edges: researchNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: synthesis.node_id,
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.required, true);
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("count-before-parallel Chinese syntax still rejects a missing all-join synthesis node", () => {
  const objective = "请安排4个Agent并行调研广州、北京、上海、深圳的工资数据，另安排一个汇总Agent等待四城结果。";
  const nodes = ["guangzhou", "beijing", "shanghai", "shenzhen"].map((nodeId) => ({
    node_id: `research_${nodeId}`,
    name: `Research ${nodeId}`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} salary data`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const result = evaluateExplicitDagIntentConformance({
    objective,
    definition: {
      definition_id: "salary-research-without-join",
      schema_version: 1 as const,
      revision: 1,
      title: "Salary research",
      objective,
      source: { kind: "model" as const, template_id: null, message_id: null },
      nodes,
      edges: [],
      initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
    } as unknown as DagDefinition,
  });
  assert.equal(result.required, true);
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("all-join synthesis")));
  assert.deepEqual(result.gaps.filter((gap) => gap.includes("Unsupported explicit topology")), []);
});

test("letter-prefixed stable IDs preserve parallel intent without letter-prefixed display names", () => {
  const result = resolveExplicitDagIntentTopology("A、B并行，C仅依赖A、B，C是唯一final_aggregate。", [
    { node_id: "a_api_contract", name: "API Contract" }, { node_id: "b_frontend_state", name: "Frontend State" },
    { node_id: "c_aggregate_dedup", name: "Aggregate" },
  ]);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.edges, [{ from_node_id: "a_api_contract", to_node_id: "c_aggregate_dedup" },
    { from_node_id: "b_frontend_state", to_node_id: "c_aggregate_dedup" }]);
  assert.deepEqual(result.parallel_pairs, [["a_api_contract", "b_frontend_state"]]);
});

test("Chinese ordinal node references resolve without requiring ordinal display names", () => {
  const nodes = [
    { node_id: "constraints", name: "列出离线待办应用5项功能约束" },
    { node_id: "testcases", name: "设计80条编号测试用例" },
  ];
  for (const objective of [
    "第二节点依赖第一节点，必须通过 agent_dependency_result_read 读取第一节点的完整成果，再逐项设计80条编号测试用例。",
    "第2个节点依赖第1个节点。",
    "节点二依赖节点一。",
  ]) {
    const result = resolveExplicitDagIntentTopology(objective, nodes);
    assert.deepEqual(result.gaps, []);
    assert.deepEqual(result.edges, [{ from_node_id: "constraints", to_node_id: "testcases" }]);
  }
  assert.equal(resolveExplicitDagIntentTopology("第三节点依赖第一节点。", nodes).gaps.length, 1);
});

test("an unreadable topology sentence is a reviewer note when the plan has that structure (docs/146 U-04)", () => {
  const objective = "\u7528\u5de5\u4f5c\u6d41\u5e76\u884c\u8c03\u7814 Alpha \u548c Beta \u7684\u5b9a\u4ef7\uff0c\u6700\u540e\u6c47\u603b\u3002";
  const node = (node_id: string, depends_on: string[] = []) => ({
    node_id,
    name: node_id,
    kind: "agent_task" as const,
    objective: node_id,
    agent_selector: { agent_id: `${node_id}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on, join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  });
  const definition = (nodes: ReturnType<typeof node>[]) => ({
    schema_version: 1,
    revision: 1,
    title: "Pricing research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes,
    edges: [],
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  }) as unknown as DagDefinition;

  const parallelPlan = evaluateExplicitDagIntentConformance({
    objective,
    definition: definition([node("alpha"), node("beta"), node("summary", ["alpha", "beta"])]),
  });
  assert.equal(parallelPlan.required, true);
  assert.equal(parallelPlan.status, "passed", parallelPlan.gaps.join("\n"));
  assert.equal(parallelPlan.warnings.length, 1);
  assert.match(parallelPlan.warnings[0]!, /^Unsupported explicit topology statement: /u);

  const serialPlan = evaluateExplicitDagIntentConformance({
    objective,
    definition: definition([node("alpha")]),
  });
  assert.equal(serialPlan.status, "failed");
  assert.match(serialPlan.gaps.join("\n"), /asks for parallel work/u);
  assert.deepEqual(serialPlan.warnings, []);
});
test("REST response arrows and package installation do not create workflow dependency gaps", () => {
  const nodes = [{ node_id: "ux_design", name: "UX design" }, { node_id: "backend_arch", name: "Backend architecture" }, { node_id: "handoff", name: "Handoff" }];
  const objective = "本次不安装依赖，不增加 Reviewer 或人工验收节点。ux_design 与 backend_arch 并行；handoff 依赖两者。全局 REST 契约：GET /api/tasks → 200 {tasks:[...]}；POST /api/tasks {title,status?,position?} → 201 {task}。";
  const result = resolveExplicitDagIntentTopology(objective, nodes);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.parallel_pairs, [["ux_design", "backend_arch"]]);
  assert.deepEqual(result.edges, [{ from_node_id: "ux_design", to_node_id: "handoff" }, { from_node_id: "backend_arch", to_node_id: "handoff" }]);
  assert.ok(resolveExplicitDagIntentTopology("ux_design → missing_node。", nodes).gaps.length);
  assert.ok(resolveExplicitDagIntentTopology("handoff 依赖 missing_node。", nodes).gaps.length);
});

test("a counted upstream pronoun resolves only an unambiguous preceding group", () => {
  const ids = ["north", "south", "refunds", "fees"];
  const nodes = [...ids, "reconcile"].map(node_id => ({ node_id, name: node_id }));
  const prefix = "north、south、refunds、fees 四个提取 Agent 独立并行，分别读取数据；";
  const result = resolveExplicitDagIntentTopology(prefix + "reconcile 对账 Agent 依赖这四个节点、join_policy=all，汇总金额。", nodes);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.edges, ids.map(from_node_id => ({ from_node_id, to_node_id: "reconcile" })));
  assert.ok(resolveExplicitDagIntentTopology(prefix + "reconcile 依赖这三个节点。", nodes).gaps.length);
  assert.ok(resolveExplicitDagIntentTopology("reconcile 依赖这四个节点。", nodes).gaps.length);
});
