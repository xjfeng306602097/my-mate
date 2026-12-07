import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentResults, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { completionContractForReply, runConversationToolCalls } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { extractedHtml } from "../src/web-capabilities.js";
import { assessResearchFindings, renderResearchReport, researchArchiveLookup, researchFallbackIndexes } from "../src/research-findings.js";
import { preserveUserResearchEvidence, requiresTaskWebEvidence, userAllowsResearchGaps } from "../src/agent-task-web-contract.js";
import { isUpstreamResultConsumer } from "../src/agent-task-execution-policy.js";
import type { DagDefinition } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const datasets = [
  { name: "Energy audits", metric: "Electricity consumption", unit: "MWh", bases: ["Metered annual total", "Metered annual total"], scopes: ["North Campus", "South Campus"], counts: [112, 74] },
  { name: "Package performance", metric: "Median response time", unit: "ms", bases: ["Warm cache fixture", "Cold cache fixture"], scopes: ["Package Cedar", "Package Maple"], counts: [112, 90] },
];

test("report validation distinguishes evidence values from labels and diagnostics", () => {
  const rows = [
    { id: "people", scope: "甲地", metric: "常住人口", period: "latest", required: false, status: "source_unavailable" as const },
    { id: "age", scope: "甲地", metric: "年龄结构分组占比", period: "latest", required: false, status: "source_unavailable" as const },
  ];
  const draft = "## 2.1 常住人口\n\n| 序号 | 指标 | 证据 |\n|---|---|---|\n"
    + "| 1 | 常住人口 | 第 1 页返回 404，TLS 失败 tls_ms=0，act_20261127T074045181Z_000_zxr8zl |\n"
    + "| 2 | 年龄结构分组占比 | 1% 人口抽样，分组口径 0–14/15–59/60+/65+ |\n\n"
    + "共 12 个“城市×指标”单元中的 1/12 项指标已核验，指标包括 2025 年常住人口和年龄结构分组占比。\n\n{{research_evidence}}";
  assert.equal(renderResearchReport(draft, rows).issue, undefined);
  assert.match(renderResearchReport(`${draft}\n\n常住人口 31 万人`, rows).issue || "", /31 万人/u);
  assert.match(renderResearchReport(`${draft}\n\n年龄结构分组占比 24%`, rows).issue || "", /24%/u);
  assert.match(renderResearchReport(`${draft}\n\n在 3 项指标中，常住人口为 31 万人。`, rows).issue || "", /31 万人/u);
  assert.match(renderResearchReport(`${draft}\n\n{{research:people}}`, rows).issue || "", /verified finding IDs/u);
});

function testResearchBinding() {
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  const provider = upsertProviderConnection({ connection_id: "research-fixture", name: "Research fixture", agent_runtime: "codex",
    provider: "openai", protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["fixture"], default_model: "fixture",
    api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(provider.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "fixture", detail: "fixture", duration_ms: 1 });
  upsertAgentDefinition({ agentId: "research-worker", name: "Research worker", createdBy: "test",
    version: { role: "worker", model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: provider.connection_id,
      model: "fixture", allow_runtime_override: false } } });
  return createAgentBindingSnapshot({ agentId: "research-worker", providerConnectionId: provider.connection_id });
}

test("explicitly requested evidence gaps still require a readable source or an observed outage", () => {
  resetTestRoot();
  assert.equal(userAllowsResearchGaps("调研用电量，缺乏同口径数据就标明缺失。"), true);
  assert.equal(userAllowsResearchGaps("Research the latest audits and mark missing metrics."), true);
  assert.equal(userAllowsResearchGaps("Research the latest audits, mark missing metrics, but do not accept partial results."), false);
  const session = createSession({ title: "Energy audit" });
  const requirement = { id: "energy", scope: "North Campus", metric: "Metered electricity", period: "2025", required: false };
  const url = "https://publisher.example/audit";
  const quote = "Metered electricity in 2025 was 31 MWh.";
  const action = (toolName: string, id: string, result: Record<string, unknown>) => completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: id,
      toolName, riskLevel: "T0", arguments: { url } }), result,
  });
  const search = action("web_search", "search", { ok: true, results: [{ url, snippet: quote }] });
  const challenge = action("web_fetch", "challenge", { ok: true, url, title: "Just a moment", content: quote });
  const landingPage = action("web_fetch", "landing-page", { ok: true, url: "https://cn.bing.com/search?q=energy", content: quote });
  const article = action("web_fetch", "publisher", { ok: true, url, title: "North Campus audit", content: quote });
  const missing = [{ id: "energy", status: "not_found", reason: "No data." }];
  const claimed = [{ id: "energy", status: "verified", value: "31", quote, observed_at: "2025", action_id: challenge.action_id }];
  assert.equal(assessResearchFindings([requirement], missing, [search]).findings[0].status, "pending");
  assert.equal(assessResearchFindings([requirement], claimed, [challenge]).findings[0].status, "pending");
  assert.equal(assessResearchFindings([requirement], [{ ...claimed[0], action_id: landingPage.action_id }], [landingPage]).findings[0].status, "pending");
  const valid = [{ ...claimed[0], action_id: article.action_id }];
  assert.equal(assessResearchFindings([requirement], valid, [article]).findings[0].status, "verified");
  assert.equal(assessResearchFindings([requirement], [{ ...valid[0], observed_at: "2026-11-27" }], [article]).findings[0].status, "pending");
  const unavailable = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "unavailable",
    toolName: "web_fetch", riskLevel: "T0", arguments: { url } });
  const failure = completeConversationAction({ action: unavailable, result: { ok: false, code: "web_request_timeout" }, errorCode: "web_request_timeout" });
  const reportedGap = assessResearchFindings([requirement],
    [{ id: "energy", status: "source_unavailable", reason: "Publisher request timed out. ".repeat(20) }], [failure]);
  assert.equal(reportedGap.findings[0].status, "source_unavailable");
  assert.ok(reportedGap.findings[0].reason!.length <= 320);
});

test("an evidence plan keeps all requested indicators and does not invent mandatory evidence", () => {
  const definition = {
    policy: {},
    nodes: [{ name: "Audit", objective: "Collect official annual audit figures", kind: "agent_task", depends_on: [],
      metadata: {}, output_contract: { expected_artifacts: ["audit-notes.md"], type: "object", properties: { city: { type: "string" } },
        research_requirements: [{ id: "metered", scope: "North Campus",
        metric: "Electricity consumption", period: "latest", required: true, basis: "Metered annual total" }] } }],
  } as unknown as DagDefinition;
  const request = "Research the campus audit from official sources. Mark missing metrics.";
  const draft = preserveUserResearchEvidence(definition, request).nodes[0];
  assert.equal(draft.metadata.research_gaps_allowed, true);
  assert.deepEqual(draft.output_contract.expected_artifacts, ["audit-notes.md"]);
  assert.equal(draft.output_contract.properties, undefined);
  assert.deepEqual(draft.output_contract.research_requirements, [{ id: "metered", scope: "North Campus",
    metric: "Electricity consumption", period: "latest", required: false }]);
  const sameBasis = preserveUserResearchEvidence(definition, `${request} Use Metered annual total as the basis.`).nodes[0];
  assert.deepEqual(sameBasis.output_contract.research_requirements, [{ id: "metered", scope: "North Campus",
    metric: "Electricity consumption", period: "latest", required: false, basis: "Metered annual total" }]);
  const mandatory = preserveUserResearchEvidence(definition, `${request} Electricity consumption must be verified.`).nodes[0];
  assert.deepEqual(mandatory.output_contract, definition.nodes[0].output_contract);
  const linked = preserveUserResearchEvidence(definition, `${request} Original source https://publisher.example/audit.`).nodes[0];
  assert.deepEqual(linked.output_contract, definition.nodes[0].output_contract);
  const machine = preserveUserResearchEvidence(definition, `${request} Include the JSON fields.`).nodes[0];
  assert.deepEqual(machine.output_contract.properties, definition.nodes[0].output_contract.properties);
});

test("a worker assigned explicitly to upstream evidence can audit gaps offline", () => {
  const node = { name: "口径与缺失审计", kind: "agent_task", role: "worker", join_policy: "all", depends_on: ["collect"],
    objective: "仅基于这些上游证据审计，给出后续检索建议。" };
  const web = { objective: node.objective, isJoinAggregator: isUpstreamResultConsumer(node) };
  assert.equal(web.isJoinAggregator, true);
  assert.equal(requiresTaskWebEvidence(web), false);
  assert.equal(requiresTaskWebEvidence({ ...web, requiresLiveVerification: true }), true);
  const audit = { ...node, name: "口径与可比性审查", objective: "基于上游两组取证结果做口径审查，给出应补齐的公报。" };
  assert.equal(isUpstreamResultConsumer(audit), true);
  assert.equal(requiresTaskWebEvidence({ objective: "基于上游两组取证结果，并访问官方来源链接。", isJoinAggregator: true }), true);
});

test("the annual label may be split between a document title and the value's exact quote", () => {
  resetTestRoot();
  const session = createSession({ title: "Energy audit" });
  const url = "https://publisher.example/audit";
  const quote = "初步统计，全年计量用电为31兆瓦时。";
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "annual",
    toolName: "web_fetch", riskLevel: "T0", arguments: { url } });
  const source = completeConversationAction({ action, result: { ok: true, url, title: "2025年用电审计", content: quote } });
  const requirement = { id: "energy", scope: "北校区", metric: "全年用电", period: "2025", required: true, unit: "兆瓦时" };
  const row = { id: "energy", status: "verified", value: "31兆瓦时", observed_at: "2025年全年", observed_basis: "初步统计", quote, action_id: action.action_id };
  const result = assessResearchFindings([requirement], [row], [source]);
  assert.equal(result.findings[0].status, "verified");
  assert.equal(result.findings[0].value, "31");
  assert.equal(result.findings[0].observed_at, "2025年");
  assert.equal(result.findings[0].observed_basis, "初步统计");
  assert.equal(result.findings[0].basis, undefined);
  assert.equal(assessResearchFindings([requirement], [{ ...row, observed_at: "2026年全年" }], [source]).findings[0].status, "pending");
});

for (const scenario of ["approved_gap", "required", "security_denial", "strict", "no_read"] as const) {
  test(`last tool round closes only an approved, attempted research gap (${scenario})`, async () => {
    resetTestRoot();
    const binding = testResearchBinding();
    binding.tool_policy.allowed_tools.push("web_fetch");
    const parent = createSession({ title: "Energy audit" });
    const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, title: "Energy audit", objective: "Audit annual metered electricity.",
      orchestratorBinding: binding, createdBy: "test", idempotencyKey: "research-boundary" });
    const worker = addAgentDagTask({ dag, binding, name: "Energy audit", objective: "Read published campus energy reports.", allowedTools: ["web_fetch"],
      maxToolRounds: 2, expectedOutput: { research_requirements: [
        { id: "consumption", scope: "North Campus", metric: "Metered electricity", period: "2025", required: true, unit: "MWh" },
        { id: "revised", scope: "North Campus", metric: "Revised electricity", period: "2025", required: scenario === "required" },
      ] }, idempotencyKey: "research-worker" });
    worker.node.metadata = { ...worker.node.metadata, evidence_mode: "live_verified", research_gaps_allowed: scenario !== "strict" };
    const synthesis = addAgentDagTask({ dag, binding, name: "Synthesis", objective: "Summarize the pinned observations offline.",
      purpose: "synthesis", requiresUpstreamEvidence: true, allowedTools: [], dependsOn: [worker.node.node_id], idempotencyKey: "synthesis" });
    saveAgentDag(dag);
    let calls = 0;
    const runner = new AgentDagRunner({ turnHandler: async input => {
      const session = getSession(input.sessionId)!;
      const reply = (body: string) => ({ session, assistantMessage: createSessionMessage({ session_id: session.session_id,
        role: "orchestrator", kind: "text", content: { text: body } }) });
      if (session.metadata.agent_task_id === synthesis.task.task_id) return reply("The metered and revised totals were handled separately.");
      calls++;
      const url = "https://publisher.example/audit";
      const content = "North Campus metered electricity in 2025 was 31 MWh.";
      const receipt = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "audit",
        toolName: scenario === "no_read" ? "web_search" : "web_fetch", riskLevel: "T0", arguments: { url } });
      const blocked = scenario === "security_denial";
      completeConversationAction({ action: receipt, result: { ok: !blocked, url, content },
        ...(blocked ? { errorCode: "web_url_private_blocked" } : {}) });
      if (scenario === "approved_gap") {
        const duplicate = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
          toolCallId: "duplicate", toolName: "web_search", riskLevel: "T0", arguments: { query: "campus audit" } });
        completeConversationAction({ action: duplicate, result: { ok: false, code: "web_search_duplicate_skipped" }, errorCode: "web_search_duplicate_skipped" });
        const oversized = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
          toolCallId: "oversized", toolName: "web_fetch", riskLevel: "T0", arguments: { url: "https://publisher.example/archive" } });
        completeConversationAction({ action: oversized, result: { ok: false, code: "web_response_too_large" }, errorCode: "web_response_too_large" });
        const badDigest = createConversationAction({ workspaceId: "default", sessionId: session.session_id,
          toolCallId: "bad-digest", toolName: "tool_result_read", riskLevel: "T0", arguments: {} });
        completeConversationAction({ action: badDigest, result: { ok: false, code: "tool_result_digest_mismatch" }, errorCode: "tool_result_digest_mismatch" });
      }
      return { ...reply(JSON.stringify({ unbacked_claim: "Revised usage was 99 MWh",
        research_findings: [{ id: "consumption", status: "verified", quote: content, observed_at: "2025", value: "31", action_id: receipt.action_id }] })),
        toolRoundsUsed: 2, providerEvidence: { response_source: "provider", provider: "test", model: "fixture",
          usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop", tool_round_limit_reached: true,
          completion_contract: { status: "incomplete", reason: "Tool budget reached.", failed_action_ids: blocked ? [receipt.action_id] : [],
            successful_action_ids: blocked ? [] : [receipt.action_id] } } as never };
    } });
    const finished = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const result = listAgentResults(worker.task.task_id).at(-1)!;
    assert.equal(calls, 1);
    if (scenario === "approved_gap") {
      assert.equal(finished.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes.map(node =>
        [node.name, node.metadata.error_message, node.metadata.completion_contract_issues])));
      assert.equal(result.status, "partial");
      assert.equal(result.verification.status, "verified");
      assert.match(result.summary, /31 MWh/u);
      assert.match(result.summary, /Revised electricity: not verified/u);
      assert.equal(result.output.unbacked_claim, undefined);
    } else {
      assert.notEqual(finished.status, "completed", JSON.stringify(result));
      assert.equal(result.status, "blocked", JSON.stringify(result));
    }
  });
}

test("research recovery keeps untried publication links from prior searches and excludes unavailable origins", () => {
  resetTestRoot();
  const session = createSession({ title: "Energy audit" });
  const search = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "discover", toolName: "web_search", riskLevel: "T0", arguments: {} });
  const saved = completeConversationAction({ action: search, result: { ok: true, results: [
    { title: "2025 energy audit", url: "https://blocked.example/audit" },
    { title: "2025 energy audit", url: "https://archive.example/audit" },
    { title: "Other topic", url: "https://unrelated.example/article" },
  ] } });
  const contract = { research_requirements: [{ id: "audit", scope: "energy audit", metric: "Electricity", period: "2025", required: true }] };
  assert.deepEqual(researchFallbackIndexes(contract, [saved], {}, host => host === "blocked.example"), ["https://archive.example/audit"]);
  assert.deepEqual(researchFallbackIndexes(contract, [saved], { allowed_domains: ["blocked.example"] }, host => host === "blocked.example"), []);
  const archivalLookup = researchArchiveLookup("https://archive.example/audit", [saved]);
  assert.equal(new URL(archivalLookup!).searchParams.get("url"), "https://archive.example/audit");
  assert.equal(researchArchiveLookup("https://archive.example/audit?token=private", [saved]), null);
  assert.equal(researchArchiveLookup("https://guess.example/unpublished", [saved]), null);
});

test("published document links are preferred over navigation and can upgrade to HTTPS", () => {
  const links = Array.from({ length: 25 }, (_, i) => `<a href="/index-${i}">Publication index</a>`).join("");
  const { publication_links } = extractedHtml(`<nav>${links}<a href="https://publisher.example/annual">2025 Annual Report</a>
    <a href="https://other.example/annual">2025 Annual Report</a></nav><main>Publisher directory</main>`, "http://publisher.example/");
  assert.equal(publication_links?.[0].url, "https://publisher.example/annual");
  assert.ok(publication_links?.every(link => new URL(link.url).hostname === "publisher.example"));
});

for (const data of datasets) test(`${data.name} verifies and preserves findings through DAG completion and PDF rendering`, async (t) => {
  resetTestRoot();
  const binding = testResearchBinding();
  binding.tool_policy.allowed_tools.push("web_search", "web_fetch", "pdf_create", "agent_dependency_result_read");
  const parent = createSession({ title: data.name });
  parent.metadata.autonomy_mode = "autopilot";
  saveSession(parent);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-evidence-"));
  t.after(() => fs.rmdirSync(directory));
  registerWorkspaceBinding({ workspaceId: "default", sessionId: parent.session_id, desktopInstanceId: "desktop",
    capabilityId: "research-fixture-grant", rootPath: directory, access: "sandbox-write", scope: "session" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, title: data.name, objective: data.name,
    orchestratorBinding: binding, createdBy: "test", idempotencyKey: "research-checklist" });
  const workers = data.scopes.map((scope, index) => addAgentDagTask({ dag, binding, name: scope,
    objective: `Read the publisher's original ${data.name} report for ${scope}.`, allowedTools: ["web_search", "web_fetch"],
    expectedOutput: { research_requirements: [
      { id: `item_${index}`, scope, metric: data.metric, period: "2025", required: true, unit: data.unit, basis: data.bases[index], source_label: data.metric },
      ...(index === 0 ? [
        { id: "reporting_year", scope, metric: "Reporting year", period: "2025", required: true },
        { id: "revised", scope, metric: `Revised ${data.metric.toLowerCase()}`, period: "latest", required: false },
      ] : []),
    ] }, idempotencyKey: `worker_${index}` }));
  const synthesis = addAgentDagTask({ dag, binding, name: "Synthesis", objective: "Deliver the evidence as a report.", purpose: "synthesis",
    dependsOn: workers.map(worker => worker.node.node_id), allowedTools: ["pdf_create", "agent_dependency_result_read"], idempotencyKey: "synthesis" });
  let recoveryAttempts = 0;
  let rendered = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const session = getSession(input.sessionId)!;
    const taskId = String(session.metadata.agent_task_id);
    const reply = (text: string) => ({ session, assistantMessage: createSessionMessage({ session_id: session.session_id,
      role: "orchestrator", kind: "text", content: { text } }) });
    if (taskId === synthesis.task.task_id) {
      assert.match(input.content ?? "", /Report evidence IDs/u);
      const render = (key: string, draft: string) => executeConversationTool({ session, call: { id: key, name: "pdf_create",
        arguments: { idempotency_key: key, output_name: "comparison.pdf", title: data.name, content_markdown: draft } },
        createPdfArtifact: async ({ contentMarkdown }) => { rendered = contentMarkdown; return { ok: true, output_name: "comparison.pdf" }; } });
      const literal = await render("bad-number", `${data.metric} was 12 ${data.unit}.\n\n{{research_evidence}}`);
      const asCurrent = await render("bad-period", `Currently: {{research:item_0}}.\n\n{{research_evidence}}`);
      assert.equal(literal.content.code, "research_report_invalid", JSON.stringify(literal.content));
      assert.match(String(asCurrent.content.message), /published date/u);
      assert.equal(rendered, "");
      const difference = "Difference: {{research-difference:item_0:item_1}}\n\n{{research_evidence}}";
      if (data.bases[0] !== data.bases[1]) {
        const mixed = await render("bad-basis", difference);
        assert.match(String(mixed.content.message), /same metric, date, unit and statistical basis/u);
        assert.equal(rendered, "");
      }
      const accepted = await render("accepted", data.bases[0] === data.bases[1] ? difference : "Verified observations for each test setup.\n\n{{research_evidence}}");
      assert.equal(accepted.is_error, false, JSON.stringify(accepted.content));
      assert.equal(completionContractForReply({ session, text: "Report delivered.", finishReason: "stop", continuationLimitReached: false,
        toolRoundLimitReached: false, toolResults: [literal, asCurrent, accepted] }).status, "satisfied");
      return reply("Report delivered.");
    }

    const index = workers.findIndex(worker => worker.task.task_id === taskId);
    const url = `https://publisher.example/${index}`;
    const text = `${data.scopes[index]} (${data.bases[index]}) in 2025. ${data.metric} was ${data.counts[index]} ${data.unit}.`;
    const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: `read_${index}`,
      toolName: "web_fetch", riskLevel: "T0", arguments: { url } });
    completeConversationAction({ action, result: { ok: true, url, ...extractedHtml(`<nav><a href="/reports">2026 Publications</a><a href="https://unrelated.example">Reports</a></nav><article><p>${text}</p></article>`, url) } });
    if (index === 0 && ++recoveryAttempts === 1) {
      const calls = await runConversationToolCalls({ session, calls: [{ id: "lookup", name: "web_search", arguments: { query: "updated evidence" } }],
        allowedToolNames: ["web_search", "web_fetch"], webTurnState: createConversationWebTurnState(),
        toolExecutor: async () => {
          const search = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "lookup", toolName: "web_search", riskLevel: "T0", arguments: {} });
          const content = { ok: false, code: "web_search_unavailable" };
          completeConversationAction({ action: search, result: content, errorCode: content.code });
          return { tool_call_id: "lookup", tool_name: "web_search", action_id: search.action_id, is_error: true, content };
        } });
      assert.deepEqual(calls[0].content.source_index_candidates, ["https://publisher.example/reports"]);
    } else if (index === 0) {
      assert.match(input.content ?? "", /Reuse saved verified IDs \(reporting_year\)/u);
    }
    assert.ok(getAgentTask("default", taskId)?.assigned_agent_run_id);
    return reply(JSON.stringify({ research_findings: [{ id: `item_${index}`, status: "verified", observed_at: "2025", quote: text,
      value: index === 0 && recoveryAttempts === 1 ? "12" : String(data.counts[index]), action_id: action.action_id },
    ...(index === 0 && recoveryAttempts === 1 ? [{ id: "reporting_year", status: "verified", observed_at: "2025", quote: text, value: "2025", action_id: action.action_id }] : []),
    ...(index === 0 ? [{ id: "revised", status: "source_unavailable", reason: "Publisher archive was unavailable." }] : [])] }));
  } });
  const completed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(completed.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes.map(node => [node.name, node.metadata.error_message, node.metadata.completion_contract_issues])));
  assert.equal(recoveryAttempts, 2);
  assert.deepEqual(listAgentResults(workers[0].task.task_id).map(result => result.status), ["blocked", "completed"]);
  if (data.bases[0] === data.bases[1]) assert.match(rendered, new RegExp(`${data.counts[0] - data.counts[1]} ${data.unit}`, "u"));
  for (const basis of data.bases) assert.ok(rendered.includes(basis));
  assert.match(rendered, /source unavailable/u);
  assert.match(rendered, /Reporting year \| 2025 \| 2025 \(2025\)/u);
  assert.match(rendered, /https:\/\/publisher\.example\/0/u);
  assert.doesNotMatch(rendered, /\{\{research/u);
});
