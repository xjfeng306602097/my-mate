import assert from "node:assert/strict";
import test from "node:test";
import { assessResearchAcceptance, compileResearchAcceptance, normalizeResearchAcceptance } from "../src/agent-research-acceptance.js";
import { taskBusinessProgressKey } from "../src/agent-task-progress.js";
import { requiresTaskWebEvidence } from "../src/agent-task-web-contract.js";
import { missingSalaryEvidence } from "../src/web-research-evidence.js";

const request = "调研北京上海广州深圳当前招聘岗位薪酬，每城至少2条网页正文样本。";
const url = "https://jobs.example/jobs/detail/1?source=original";
const page = { tool_name: "web_fetch", is_error: false, content: { ok: true, url, content: "北京甲公司 AI工程师 薪资20-30K/月 正在招聘" } };

test("an offline PDF regression excludes salary research without weakening a separate affirmative research request", () => {
  const artifact = "这是独立的 PDF 工具回归，不是四城薪酬调研验收。请先创建一份仅含一个执行节点的提案，等我确认。节点只使用 pdf_create 生成中文 PDF artifact-authorization-regression.pdf，内容仅含标题“PDF 工具回归”、北京、上海、广州、深圳四个城市名，以及“此文件不包含薪酬研究数据”。不读取或写入本机项目，不运行命令，不需要文件夹。成功后提供工具实际生成的下载链接。";
  for (const text of [artifact, "Generate a PDF saying it does not include salary research data; this is not a salary research task.",
    "独立 PDF 工具回归，与四城薪酬调研无关。只调用 pdf_create，不进行任何薪酬数据检索或引用。",
    "仅调用 pdf_create 生成 PDF。严禁读取或写入本机项目文件，不需要创建文件夹，不需要检索或引用任何薪酬研究数据。",
    "只允许调用 pdf_create 工具；不要调用任何文件读取/写入、命令执行、目录创建、Web 搜索或其它工具。不要包含任何薪酬数据、薪资区间、调研结论或四城薪酬调研相关内容；本任务与该调研验收无关。",
    "只使用 pdf_create，无需检索任何外部来源。不含任何薪酬数据或调研内容。",
    "独立的 PDF 工具回归（与四城薪酬调研验收无关），也不需要任何联网检索。",
    "生成中文 PDF 工具回归文件，不需要任何薪酬数据，也不要包含薪资信息。",
    "仅生成 PDF 工具回归文件。此文件不包含薪酬研究数据。本节点不需要任何网络检索。"] ) {
    assert.equal(requiresTaskWebEvidence({ objective: text }), false, text);
    assert.equal(missingSalaryEvidence(text, []), null, text);
    assert.equal(compileResearchAcceptance(text), null, text);
    assert.equal(requiresTaskWebEvidence({ objective: text, evidenceMode: "live_verified" }), true, "A frozen live contract remains authoritative");
  }
  for (const text of [artifact + "另请调研广州招聘岗位薪资，至少2条公开网页正文样本。", "不要虚构薪酬数据，请调研广州招聘岗位薪酬，至少2条样本。",
    "不要包含薪酬数据但请调研广州招聘岗位薪资，至少2条公开网页正文样本。", request]) {
    assert.equal(requiresTaskWebEvidence({ objective: text }), true, text);
    assert.ok(missingSalaryEvidence(text, []), text);
    assert.equal(compileResearchAcceptance(text)?.minimum_samples, 2, text);
  }
});
test("parent quotas apply to the selected city and count distinct verified sources", () => {
  const contract = compileResearchAcceptance(request)!;
  const first = assessResearchAcceptance(contract, "北京调研，至少1条即可", `20-30K/月 ${url}`, [page, page]);
  assert.deepEqual(first.criteria.map(item => [item.scope, item.required, item.verified]), [["北京", 2, 1]]);
  assert.equal(first.satisfied, false);
  const secondUrl = url.replace("/1?", "/2?");
  assert.equal(assessResearchAcceptance(contract, "北京调研", `20-30K/月 ${url} ${secondUrl}`,
    [page, { ...page, content: { ...page.content, url: secondUrl } }]).satisfied, true);
  assert.equal(assessResearchAcceptance(contract, "北京调研", `20-30K/月 ${url.split("?")[0]}`, [page]).criteria[0]!.verified, 0);
  assert.equal(compileResearchAcceptance("调研北京薪酬，保留来源"), null);
});
test("business progress ignores changed search arguments and records newly verified evidence", () => {
  const contract = compileResearchAcceptance(request)!;
  const assess = (pages = [page]) => assessResearchAcceptance(contract, "北京调研", `20-30K/月 ${url}`, pages);
  const base = { missingArtifacts: [], issues: [], qualityIssues: [], artifacts: [], actionEvidence: [], acceptance: assess() };
  assert.equal(taskBusinessProgressKey(base), taskBusinessProgressKey({ ...base,
    actionEvidence: [{ tool_name: "web_search", arguments_digest: "different query", status: "succeeded" }] }));
  assert.notEqual(taskBusinessProgressKey(base), taskBusinessProgressKey({ ...base, acceptance: assess([]) }));
  const closed = { ...page, content: { ...page.content, content: `${page.content.content}\n职位已关闭` } };
  assert.equal(assess([closed]).criteria[0]!.verified, 0);
});

test("explicit Chinese quotas through the tens remain frozen", () => {
  for (const [count, expected] of [["十", 10], ["十一", 11], ["十五", 15], ["二十", 20], ["二十五", 25], ["九十九", 99]] as const) {
    const contract = compileResearchAcceptance(`调研北京上海岗位薪酬，每城至少${count}条样本。`)!;
    assert.equal(contract.minimum_samples, expected);
    assert.equal(assessResearchAcceptance(contract, "北京至少1条", `20-30K/月 ${url}`, [page]).criteria[0]!.required, expected);
  }
});

test("scopes are enumerated from the request, not a fixed city list", () => {
  const c = (text: string) => compileResearchAcceptance(text)!;
  assert.deepEqual(c("调研杭州、成都和西安的Java薪资，每个城市至少5条").scopes, ["杭州", "成都", "西安"]);
  assert.equal(c("调研杭州、成都和西安的Java薪资，每个城市至少5条").scope_dimension, "city");
  assert.deepEqual(c("Compare salaries in Berlin, Munich and Hamburg, at least 3 samples each").scopes, ["Berlin", "Munich", "Hamburg"]);
  assert.deepEqual(c("调研字节跳动、美团和腾讯的薪资，每家公司至少2条样本").scopes, ["字节跳动", "美团", "腾讯"]);
  assert.equal(c("调研字节跳动、美团和腾讯的薪资，每家公司至少2条样本").scope_dimension, "company");
  const global = c("调研Java岗位薪资，至少3条样本");
  assert.deepEqual([global.scopes, global.scope_dimension, global.minimum_samples], [[], null, 3]);
});

test("a second profile compiles and verifies quoted samples without salary logic", () => {
  const contract = compileResearchAcceptance("Research laptop prices in Berlin and Munich, at least 1 sample each")!;
  assert.deepEqual([contract.profile, contract.scopes], ["price", ["Berlin", "Munich"]]);
  const u = "https://shop.example/p/1";
  const body = { tool_name: "web_fetch", is_error: false, content: { ok: true, url: u, content: "Berlin store: ThinkPad X1 costs 1499 EUR today" } };
  const reply = "```json\n" + JSON.stringify({ samples: [{ source_url: u, quote: "ThinkPad X1 costs 1499 EUR", scope: "Berlin" }] }) + "\n```";
  const result = assessResearchAcceptance(contract, "Berlin prices", reply, [body]);
  assert.equal(result.satisfied, true);
  assert.deepEqual(result.criteria.map(item => [item.scope, item.verified]), [["Berlin", 1]]);
  assert.equal(assessResearchAcceptance(contract, "Munich prices", reply, [body]).satisfied, false);
});

test("persisted v1 contracts normalize to the salary v2 profile", () => {
  const v1 = { version: 1, source_request: request, source_digest: "d", cities: ["北京", "上海"], minimum_samples: 2 };
  assert.deepEqual(normalizeResearchAcceptance(v1), { version: 2, source_request: request, source_digest: "d", profile: "salary",
    scope_dimension: "city", scopes: ["北京", "上海"], minimum_samples: 2 });
  assert.equal(assessResearchAcceptance(v1 as never, "北京调研", `20-30K/月 ${url}`, [page]).criteria[0]!.scope, "北京");
});

test("non-tier-1 city scopes bucket evidence and reject multi-scope bodies", () => {
  const contract = compileResearchAcceptance("调研杭州、成都的薪资，每个城市至少1条样本")!;
  const hz = { ...page, content: { ...page.content, content: "杭州乙公司 后端 薪资20-30K/月 招聘" } };
  const both = { ...page, content: { ...page.content, url: url.replace("/1?", "/9?"), content: "杭州成都 薪资20-30K/月 招聘" } };
  const r = assessResearchAcceptance(contract, "杭州调研", `20-30K/月 ${url} ${both.content.url}`, [hz, both]);
  assert.deepEqual(r.criteria.map(item => [item.scope, item.verified]), [["杭州", 1]]);
});

test("planner-declared scopes add precision but are bound to the original request", () => {
  const single = "调研上海招聘岗位薪酬，至少2条样本。";
  assert.deepEqual(compileResearchAcceptance(single)!.scopes, []);
  const declared = compileResearchAcceptance(single, { scopes: ["上海"], scope_dimension: "city" })!;
  assert.deepEqual([declared.scopes, declared.scope_dimension], [["上海"], "city"]);
  assert.deepEqual(compileResearchAcceptance(single, { scopes: ["上海", "北京"] })!.scopes, ["上海"], "invented scope rejected");
  const listed = "调研杭州、成都和西安的Java薪资，每个城市至少5条";
  assert.deepEqual(compileResearchAcceptance(listed, { scopes: ["杭州"] })!.scopes, ["杭州", "成都", "西安"], "omitting parsed scopes cannot drop them");
  assert.deepEqual(compileResearchAcceptance(listed, { scopes: ["杭州", "西安", "成都"] })!.scopes, ["杭州", "成都", "西安"]);
});

test("a single scope with its own dimension marker is extracted deterministically", () => {
  const contract = compileResearchAcceptance("请在杭州市调研Java岗位薪资，至少3条样本")!;
  assert.deepEqual([contract.scopes, contract.scope_dimension], [["杭州"], "city"]);
  assert.deepEqual(compileResearchAcceptance("调研市场薪资，至少3条样本")!.scopes, []);
});

test("profile loading never throws and ignores an invalid override", () => {
  const saved = process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH;
  process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH = "C:/definitely/missing.json";
  try { assert.equal(compileResearchAcceptance(request)!.profile, "salary"); } finally {
    if (saved === undefined) delete process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH; else process.env.RESEARCH_ACCEPTANCE_PROFILES_PATH = saved;
  }
});
