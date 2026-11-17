import assert from "node:assert/strict";
import test from "node:test";
import { marked } from "marked";
import { agentFieldLabel, parseAgentStructuredResult, visibleAgentResultEntries } from "../src/agent-conversation-presenter.js";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

const escapeHtml = value => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function harness(renderMarkdown = text => `<markdown>${escapeHtml(text)}</markdown>`) {
  const globals = { agentFieldLabel, parseAgentStructuredResult, visibleAgentResultEntries, escapeHtml,
    renderMarkdown };
  return createAppRenderHarness({ functions: ["renderAgentDagFinalDelivery"], exclude: Object.keys(globals),
    globals, state: createStudioState() }).fns;
}
const content = { orchestration_summary: true, aggregation_mode: "final_result" };

test("final narrative exposes verified child artifacts even when the model prints only a code path", () => {
  const uri = "/api/sessions/child/artifacts/pdf/download";
  const file = { kind: "generated_output", uri, name: 'report <test>.pdf' };
  const message = { content: { ...content, aggregation_mode: "main_agent", artifact_refs: [file, file,
    { ...file, uri: "javascript:alert(1)" }, { ...file, uri: "/api/sessions/child/artifacts/source/download", kind: "source" }] } };
  const render = harness(text => marked.parse(text)).renderAgentDagFinalDelivery;
  const html = render(message, `PDF created: \`${uri}\``);
  assert.match(html, /<a href="\/api\/sessions\/child\/artifacts\/pdf\/download" download>下载 report &lt;test&gt;\.pdf<\/a>/u);
  assert.equal((html.match(/<a /gu) || []).length, 1);
  assert.doesNotMatch(html, /javascript:|artifacts\/source/u);
  assert.equal((render(message, `[PDF](${uri})`).match(/<a /gu) || []).length, 1, "do not duplicate a real Markdown download link");
  assert.doesNotMatch(render({ content: { artifact_refs: [file] } }, "ordinary reply"), /<a /u);
});

test("historical final JSON renders a comparison table, conclusions, caveats and evidence", () => {
  const summary = JSON.stringify({ session_id: "internal", comparison: {
    comparison_table: [{ 指标: "人口", 广州: "1882.70万人", 深圳: "1779.01万人" },
      { 指标: "性别比", 广州: "111.98", 北京: "105.5" }],
    conclusions: Array.from({ length: 40 }, (_, index) => `结论 ${index + 1}`),
    data_caveats: ["统计年份不同"], evidence_labeling: "来自上游调研" } });
  const html = harness().renderAgentDagFinalDelivery({ content }, summary);
  assert.match(html, /<table><thead>/);
  assert.match(html, /scope="col">北京/);
  assert.match(html, /1882.70万人/);
  assert.match(html, /结论 40/);
  assert.match(html, /数据口径与限制/);
  assert.match(html, /统计年份不同/);
  assert.match(html, /来自上游调研/);
  assert.doesNotMatch(html, /internal|session_id|&quot;comparison&quot;|<markdown>/);
});

test("ordinary JSON responses, narrative reports and malformed JSON keep normal Markdown rendering", () => {
  const fns = harness();
  const json = '{"answer":"raw JSON requested"}';
  assert.match(fns.renderAgentDagFinalDelivery({ content: {} }, json), /<markdown>/);
  assert.match(fns.renderAgentDagFinalDelivery({ content: { orchestration_summary: true } }, json), /<markdown>/);
  for (const text of ["## Finished report", '{"broken":', '```js\nconst value = { done: true };\n```']) {
    assert.equal(fns.renderAgentDagFinalDelivery({ content }, text), `<markdown>${escapeHtml(text)}</markdown>`);
  }
});

test("legacy table text is escaped and nested results retain business fields", () => {
  const html = harness().renderAgentDagFinalDelivery({ content }, JSON.stringify({
    findings: [{ test: '<img src=x onerror="alert(1)">|line\nnext', passed: false, count: 0 }],
    evidence: { sources: ["https://example.com"], task_id: "hidden" } }));
  assert.match(html, /&lt;img/);
  assert.match(html, /<td>false<\/td><td>0<\/td>/);
  assert.match(html, /https:\/\/example.com/);
  assert.doesNotMatch(html, /<img|hidden/);
});

test("historical wrapped JSON reports render Markdown prose with restored newlines and Chinese section labels", () => {
  const report = { weather_comparison_table: "天气对比\\n\\n| 日期 | 广州 |\\n| --- | --- |\\n| 10-12 | 晴 33/22℃ |",
    itineraries: "第1天\\n\\n- 上午：博物馆\\n- 下午：公园", data_quality_notes: "降水量未核实",
    cities: [{ city: "广州", sources: ["https://example.com/weather"] }],
    path: "C:\\new\\notes", session_id: "internal" };
  const summary = `已读取 typed_output，现输出 JSON。\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n\n执行说明：agent_result_internal。`;
  assert.equal(parseAgentStructuredResult(summary), null);
  assert.deepEqual(parseAgentStructuredResult(summary, { allowEmbeddedJson: true }), report);
  const html = harness().renderAgentDagFinalDelivery({ content }, summary);
  assert.match(html, /四城天气对比/);
  assert.ok(html.indexOf("四城天气对比") < html.indexOf("城市与来源"));
  assert.match(html, /<markdown>天气对比\n\n\| 日期 \| 广州 \|/);
  assert.match(html, /第1天\n\n- 上午：博物馆\n- 下午：公园/);
  assert.match(html, /数据口径与未核实事项/);
  assert.match(html, /降水量未核实/);
  assert.match(html, /C:\\new\\notes/);
  assert.doesNotMatch(html, /typed_output|agent_result_internal|&quot;weather_comparison_table&quot;|```json/);
  const rendered = harness(text => marked.parse(text)).renderAgentDagFinalDelivery({ content }, summary);
  assert.match(rendered, /<table>/);
  assert.match(rendered, /<td>晴 33\/22℃<\/td>/);
  assert.match(rendered, /<li>上午：博物馆<\/li>/);
  const withNotes = harness().renderAgentDagFinalDelivery({ content },
    `仅供行程规划参考。\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n实际出发前须核实天气。`);
  assert.match(withNotes, /仅供行程规划参考/);
  assert.match(withNotes, /实际出发前须核实天气/);
  for (const text of ['说明\n```json\n{broken\n```', '示例\n```json\n{"first":1}\n```\n```json\n{"second":2}\n```']) {
    assert.equal(harness().renderAgentDagFinalDelivery({ content }, text), `<markdown>${escapeHtml(text)}</markdown>`);
  }
});
