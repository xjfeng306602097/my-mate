import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { agentDagObservabilityProjection } from "../src/agent-dag-observability.js";
import { reconcileAgentDagUsage } from "../src/agent-dag-usage-loop.js";
import { resetAgentDagWebHostCircuitForTests, webHostScopeKeyForSession } from "../src/agent-dag-web-host-circuit.js";
import {
  addAgentDagTask,
  createAgentDag,
  getAgentDag,
  listAgentDagGates,
  resolveAgentDagGate,
  saveAgentDag,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, listWorkflowAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { ControlPlaneMetrics } from "../src/control-plane-metrics.js";
import { runDoctor } from "../src/diagnostics/doctor-service.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { renderResearchReport, type ResearchFinding } from "../src/research-findings.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { searchWeb, setWebRequestForTests } from "../src/web-capabilities.js";
import {
  getWebNetworkDiagnostics,
  resetWebNetworkDiagnosticsForTests,
  resolvePublicWebUrl,
  WebNetworkError,
} from "../src/web-network.js";
import {
  getRelayHostLimiterStats,
  isRelayWebHost,
  resetRelayHostLimiterForTests,
  setRelayHostLimiterConfigForTests,
  withRelayHostTokenBucket,
} from "../src/web-relay-limiter.js";
import { resetTestRoot } from "./helpers.js";

function withSavedSearchEnv(fn: () => Promise<void>): Promise<void> {
  const keys = ["MY_MATE_WEB_SEARCH_PROVIDER", "BRAVE_SEARCH_API_KEY", "TAVILY_API_KEY"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("DAG-scoped web_search caches identical sibling queries and backs off after repeated challenge/redirect outages with diagnostics", async () => {
  await withSavedSearchEnv(async () => {
    resetAgentDagWebHostCircuitForTests();
    resetWebNetworkDiagnosticsForTests();
    let requests = 0;
    try {
      setWebRequestForTests(async (input) => {
        requests += 1;
        const url = String(input.url);
        if (url.includes("so.com")) {
          const html = `<html><head><title>360搜索</title></head><body><li class="res-list"><h3><a href="https://tjj.beijing.gov.cn/2025" data-mdurl="https://tjj.beijing.gov.cn/2025">北京市 2025年 常住人口 统计公报</a></h3><p>常住人口 2183 万人</p></li></body></html>`;
          return { url, status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html) };
        }
        return { url, status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body></body></html>") };
      });

      const scopeKey = "default:dag-search-cache";
      const first = await searchWeb("北京 2025年 常住人口 统计公报", 5, { scopeKey });
      assert.equal(first.ok, true);
      assert.equal(requests, 1);
      const second = await searchWeb("北京  2025年  常住人口 统计公报", 5, { scopeKey });
      assert.equal(second.ok, true);
      assert.equal(second.shared_search_cache_hit, true);
      assert.equal(requests, 1, "sibling query should reuse DAG-scoped cached search receipt");

      // Now simulate keyless engines failing with web_redirect_limit / web_search_challenge.
      setWebRequestForTests(async (input) => {
        requests += 1;
        const url = String(input.url);
        if (url.includes("so.com")) throw new WebNetworkError("web_redirect_limit", "Exceeded 5 redirects.");
        if (url.includes("duckduckgo.com")) throw new WebNetworkError("web_search_challenge", "Verify you are human");
        throw new WebNetworkError("web_request_timeout", "Timed out");
      });

      const failScope = "default:dag-search-backoff";
      const fail1 = await searchWeb("广州 常住人口 公报", 5, { scopeKey: failScope });
      assert.equal(fail1.ok, false);
      assert.equal(fail1.shared_search_backoff, undefined);
      const diag1 = fail1.search_diagnostics as Record<string, unknown>;
      assert.equal(diag1.keyed_api_configured, false);
      assert.deepEqual(diag1.recommended_env_vars, ["TAVILY_API_KEY", "BRAVE_SEARCH_API_KEY"]);
      assert.ok((diag1.challenge_or_redirect_providers as string[]).includes("so360"));
      assert.match(String(diag1.remediation), /TAVILY_API_KEY/u);

      const fail2 = await searchWeb("深圳 常住人口 公报", 5, { scopeKey: failScope });
      assert.equal(fail2.ok, false);
      assert.equal(fail2.shared_search_backoff, true);

      const requestsBeforeThird = requests;
      const fail3 = await searchWeb("上海 常住人口 公报", 5, { scopeKey: failScope });
      assert.equal(fail3.ok, false);
      assert.equal(fail3.shared_search_backoff, true);
      assert.equal(requests, requestsBeforeThird, "third sibling query must short-circuit during shared DAG search backoff");
      assert.ok(Number(fail3.retry_after_ms) > 0);
    } finally {
      setWebRequestForTests(null);
      resetAgentDagWebHostCircuitForTests();
    }
  });
});

test("Fake-IP (198.18.0.0/15) detection records diagnostics, gives remediation hints, and surfaces in Doctor", async () => {
  resetTestRoot();
  resetWebNetworkDiagnosticsForTests();
  try {
    const resolved = await resolvePublicWebUrl("https://tjj.gz.gov.cn/report", {
      lookupImpl: async () => [{ address: "198.18.0.42", family: 4 }],
      dohFetchImpl: async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "120.77.10.20" }] }),
    });
    assert.equal(resolved.fakeIpDetected, true);
    assert.equal(resolved.addresses[0]!.address, "120.77.10.20");

    await assert.rejects(
      () => resolvePublicWebUrl("https://blocked.gov.cn/data", {
        lookupImpl: async () => [{ address: "198.18.0.99", family: 4 }],
        dohFetchImpl: async () => { throw new Error("DoH blocked"); },
      }),
      (error: unknown) => {
        assert.ok(error instanceof WebNetworkError);
        assert.equal(error.code, "web_fake_ip_resolution_failed");
        assert.match(error.message, /198\.18\.0\.0\/15/u);
        assert.match(error.message, /TAVILY_API_KEY/u);
        return true;
      },
    );

    const diag = getWebNetworkDiagnostics();
    assert.equal(diag.fake_ip_detections_total, 2);
    assert.equal(diag.fake_ip_doh_resolved_total, 1);
    assert.equal(diag.fake_ip_doh_failed_total, 1);
    assert.ok(diag.fake_ip_sample_hosts.includes("tjj.gz.gov.cn"));
    assert.ok(diag.fake_ip_sample_hosts.includes("blocked.gov.cn"));

    const report = await runDoctor(
      { mode: "quick", runtime: "local" },
      {
        runtimeStatus: {
          dispatcher_kind: "in-process",
          legacy_execution_adapter_bridge: false,
          node_provisioner_kind: "local",
          node_provisioner_status: "ready",
          worker_hub_kind: null,
          connected_workers: 0,
          busy_workers: 0,
          stale_workers: 0,
          worker_capacity_active: 0,
          worker_capacity_limit: 2,
          worker_queue_depth: 0,
          worker_queue_limit: 8,
          worker_queue_timeout_ms: 1000,
          worker_cleanup_pending: 0,
          worker_cleanup_failed: 0,
          worker_reconciliation_status: "healthy",
          worker_reconciliation_at: null,
          worker_reconciliation_discovered: 0,
          worker_reconciliation_orphans: 0,
          worker_reconciliation_removed: 0,
          worker_reconciliation_failures: 0,
        },
        executionAdapterKind: "local",
        env: { ...process.env, MY_MATE_WEB_SEARCH_PROVIDER: "auto", BRAVE_SEARCH_API_KEY: "", TAVILY_API_KEY: "" },
        commandRunner: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      },
    );
    const webConfigCheck = report.checks.find((check) => check.id === "web.search_configuration");
    assert.ok(webConfigCheck);
    assert.equal(webConfigCheck.status, "warn");
    assert.match(webConfigCheck.detail || "", /fake_ip_detections=2/u);
    assert.match(webConfigCheck.remediation || "", /TAVILY_API_KEY/u);
    assert.match(webConfigCheck.remediation || "", /198\.18\.0\.0\/15/u);
  } finally {
    resetWebNetworkDiagnosticsForTests();
  }
});

test("relay host token bucket serializes r.jina.ai / web.archive.org and uses 2-strike 429 circuit across DAG siblings", async () => {
  resetTestRoot();
  resetAgentDagWebHostCircuitForTests();
  resetRelayHostLimiterForTests();
  assert.equal(isRelayWebHost("r.jina.ai"), true);
  assert.equal(isRelayWebHost("web.archive.org"), true);
  assert.equal(isRelayWebHost("tjj.sh.gov.cn"), false);

  let fakeNow = 1_000_000;
  const sleeps: number[] = [];
  setRelayHostLimiterConfigForTests({
    capacity: 2,
    refillIntervalMs: 500,
    rateLimitCooldownMs: 2_000,
    nowImpl: () => fakeNow,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });

  let inFlight = 0;
  let peakInFlight = 0;
  await Promise.all([1, 2, 3].map(() => withRelayHostTokenBucket("r.jina.ai", async () => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight -= 1;
  })));
  assert.equal(peakInFlight, 1, "relay token bucket must serialize concurrent fetches to r.jina.ai");
  assert.deepEqual(sleeps, [500], "third burst call must wait one refill interval");
  assert.equal(getRelayHostLimiterStats().relay_throttled_total, 1);

  // Now verify 2-strike 429 on r.jina.ai inside executeConversationTool across DAG siblings.
  resetRelayHostLimiterForTests();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  let calls = 0;
  setWebRequestForTests(async (input) => {
    calls += 1;
    return {
      url: String(input.url),
      status: 429,
      headers: { "content-type": "text/plain", "retry-after": "5" },
      body: Buffer.from("Too Many Requests"),
    };
  });
  try {
    host.discover();
    const nodeA = createSession({ initial_message: "Node A" });
    nodeA.metadata = { ...(nodeA.metadata || {}), agent_dag_id: "dag-relay-429" };
    const nodeB = createSession({ initial_message: "Node B" });
    nodeB.metadata = { ...(nodeB.metadata || {}), agent_dag_id: "dag-relay-429" };
    const stateA = createConversationWebTurnState(10, webHostScopeKeyForSession(nodeA));
    const stateB = createConversationWebTurnState(10, webHostScopeKeyForSession(nodeB));

    const first = await executeConversationTool({
      session: nodeA,
      call: { id: "r1", name: "web_fetch", arguments: { url: "https://r.jina.ai/https://example.com/a" } },
      webTurnState: stateA,
      allowedToolNames: ["web_fetch"],
    });
    assert.equal(first.content.code, "web_fetch_rate_limited");

    // Second call from sibling node B is still allowed (2-strike threshold for shared relays).
    const second = await executeConversationTool({
      session: nodeB,
      call: { id: "r2", name: "web_fetch", arguments: { url: "https://r.jina.ai/https://example.com/b" } },
      webTurnState: stateB,
      allowedToolNames: ["web_fetch"],
    });
    assert.equal(second.content.code, "web_fetch_rate_limited");
    assert.equal(calls, 2);

    // Third call from sibling node B hits shared circuit open!
    const third = await executeConversationTool({
      session: nodeB,
      call: { id: "r3", name: "web_fetch", arguments: { url: "https://r.jina.ai/https://example.com/c" } },
      webTurnState: stateB,
      allowedToolNames: ["web_fetch"],
    });
    assert.equal(third.content.code, "web_host_circuit_open");
    assert.equal(calls, 2);
  } finally {
    setWebRequestForTests(null);
    resetRelayHostLimiterForTests();
    resetAgentDagWebHostCircuitForTests();
    host.resetForTests();
    registry.clear();
  }
});

test("renderResearchReport attributes untyped figures to the matching city scope and allows structural table/census labels", () => {
  const findings: ResearchFinding[] = [
    {
      id: "bj_pop_total", scope: "北京市", metric: "常住人口总量", period: "latest", required: true,
      status: "verified", value: "2183.2", unit: "万人", observed_at: "2024年末",
      quote: "年末全市常住人口2183.2万人", source_url: "https://tjj.beijing.gov.cn/2024", action_id: "act-bj",
    },
    {
      id: "sh_pop_total", scope: "上海市", metric: "常住人口总量", period: "latest", required: true,
      status: "verified", value: "2484", unit: "万人", observed_at: "2025年11月1日零时",
      quote: "全市常住人口为 2484 万人", source_url: "https://tjj.sh.gov.cn/2025", action_id: "act-sh",
    },
    {
      id: "gz_pop_total", scope: "广州市", metric: "常住人口总量", period: "latest", required: false,
      status: "source_unavailable", reason: "网站超时",
    },
    {
      id: "sz_pop_total", scope: "深圳市", metric: "常住人口总量", period: "latest", required: true,
      status: "verified", value: "1798.95", unit: "万人", observed_at: "2024年末",
      quote: "年末全市常住人口1798.95万人", source_url: "https://tjj.sz.gov.cn/2024", action_id: "act-sz",
    },
  ];

  const valid = [
    "## 表 1：4 座一线城市常住人口总量对比（第 7 次人口普查与最新公报）",
    "本节汇总 3/4 项已核验结果：北京 {{research:bj_pop_total}}，上海 {{research:sh_pop_total}}，深圳 {{research:sz_pop_total}}。",
    "",
    "{{research_evidence}}",
  ].join("\n");
  assert.equal(renderResearchReport(valid, findings).issue, undefined);

  // Untyped number on a Guangzhou line must cite gz_pop_total, NOT bj_pop_total!
  const gzLeak = renderResearchReport(`${valid}\n\n广州常住人口总量约 1897.80 万人。`, findings);
  assert.match(gzLeak.issue || "", /gz_pop_total/u);
  assert.doesNotMatch(gzLeak.issue || "", /bj_pop_total/u);

  // Untyped number under a Shenzhen heading without repeating the city name must cite sz_pop_total!
  const szSectionLeak = renderResearchReport(
    `${valid}\n\n### 3. 深圳市人口现状\n常住人口总量约 1799 万人。`,
    findings,
  );
  assert.match(szSectionLeak.issue || "", /sz_pop_total/u);
  assert.doesNotMatch(szSectionLeak.issue || "", /bj_pop_total/u);
});

test("Upstream Coverage Gate pauses synthesis before spending tokens on zero-coverage upstream nodes and supports retry_gaps & proceed_with_gaps", async () => {
  for (const decision of ["retry_gaps", "proceed_with_gaps"] as const) {
    const slug = decision === "retry_gaps" ? "retry" : "proceed";
    resetTestRoot();
    getCapabilityPluginHost().resetForTests();
    getCapabilityPluginHost().discover();
    const provider = upsertProviderConnection({
      connection_id: `cov-provider-${slug}`,
      name: "Coverage fixture",
      agent_runtime: "codex",
      provider: "openai",
      protocol: "openai-compatible",
      base_url: "https://fixture.invalid/v1",
      models: ["fixture"],
      default_model: "fixture",
      api_key: "fixture-key",
      credential_source: "managed",
      credential_env: "OPENAI_API_KEY",
      status: "active",
      metadata: {},
    });
    recordProviderConnectionVerification(provider.connection_id, {
      status: "verified",
      tested_at: new Date().toISOString(),
      model: "fixture",
      duration_ms: 1,
      detail: "fixture",
    });
    upsertAgentDefinition({
      agentId: `cov-worker-${slug}`,
      name: "Coverage worker",
      createdBy: "test",
      version: {
        role: "worker",
        model_policy: {
          routing_mode: "pinned",
          deployment_id: null,
          provider_connection_id: provider.connection_id,
          model: "fixture",
          allow_runtime_override: false,
        },
      },
    });
    const binding = createAgentBindingSnapshot({ agentId: `cov-worker-${slug}`, providerConnectionId: provider.connection_id });
    binding.tool_policy.allowed_tools.push("web_fetch");

    const parent = createSession({ title: `Coverage ${decision}` });
    const dag = createAgentDag({
      workspaceId: "default",
      sessionId: parent.session_id,
      title: "Two-city population",
      objective: "Collect population for Beijing and Guangzhou, mark missing metrics.",
      orchestratorBinding: binding,
      createdBy: "test",
      idempotencyKey: `cov-dag-${decision}`,
    });
    const beijing = addAgentDagTask({
      dag,
      binding,
      name: "北京人口调研",
      objective: "Read Beijing official bulletin.",
      allowedTools: ["web_fetch"],
      expectedOutput: {
        research_requirements: [
          { id: "bj_pop", scope: "北京", metric: "常住人口", period: "2025", required: false, unit: "万人" },
        ],
      },
      idempotencyKey: "bj",
    });
    beijing.node.metadata = { ...beijing.node.metadata, evidence_mode: "live_verified", research_gaps_allowed: true };

    const guangzhou = addAgentDagTask({
      dag,
      binding,
      name: "广州人口调研",
      objective: "Read Guangzhou official bulletin.",
      allowedTools: ["web_fetch"],
      expectedOutput: {
        research_requirements: [
          { id: "gz_pop", scope: "广州", metric: "常住人口", period: "2025", required: false, unit: "万人" },
          { id: "gz_sex", scope: "广州", metric: "性别构成", period: "2025", required: false, unit: "%" },
        ],
      },
      idempotencyKey: "gz",
    });
    guangzhou.node.metadata = { ...guangzhou.node.metadata, evidence_mode: "live_verified", research_gaps_allowed: true };

    const synthesis = addAgentDagTask({
      dag,
      binding,
      name: "跨城汇总报告",
      objective: "Summarize pinned city observations offline.",
      purpose: "synthesis",
      requiresUpstreamEvidence: true,
      allowedTools: [],
      dependsOn: [beijing.node.node_id, guangzhou.node.node_id],
      idempotencyKey: "synth",
    });
    saveAgentDag(dag);

    let bjCalls = 0;
    let gzCalls = 0;
    let synthCalls = 0;
    const runner = new AgentDagRunner({
      turnHandler: async (input) => {
        const session = getSession(input.sessionId)!;
        const taskId = String(session.metadata.agent_task_id);
        const reply = (body: string) => ({
          session,
          assistantMessage: createSessionMessage({
            session_id: session.session_id,
            role: "orchestrator",
            kind: "text",
            content: { text: body },
          }),
        });
        if (taskId === beijing.task.task_id) {
          bjCalls += 1;
          const action = createConversationAction({
            workspaceId: "default",
            sessionId: session.session_id,
            toolCallId: "bj_read",
            toolName: "web_fetch",
            riskLevel: "T0",
            arguments: { url: "https://tjj.beijing.gov.cn/2025" },
          });
          completeConversationAction({
            action,
            result: {
              ok: true,
              url: "https://tjj.beijing.gov.cn/2025",
              title: "2025年北京市国民经济和社会发展统计公报",
              content: "北京市统计局2025年国民经济和社会发展统计公报正式发布。根据全市人口抽样调查与部门统计核算结果，2025年末全市常住人口2183万人，全市城镇化与公共服务保障水平稳步提升，经济社会发展保持总体平稳、稳中向好态势。",
            },
          });
          return {
            ...reply(JSON.stringify({
              research_findings: [{ id: "bj_pop", status: "verified", value: "2183", observed_at: "2025年末", quote: "2025年末全市常住人口2183万人", action_id: action.action_id }],
            })),
            providerEvidence: {
              response_source: "provider", provider: "test", model: "fixture",
              usage: { input_tokens: 100, output_tokens: 50 }, finish_reason: "stop",
              completion_contract: { status: "satisfied", reason: "ok", failed_action_ids: [], successful_action_ids: [action.action_id] },
            } as never,
          };
        }
        if (taskId === guangzhou.task.task_id) {
          gzCalls += 1;
          if (gzCalls === 1) {
            const failed = createConversationAction({
              workspaceId: "default",
              sessionId: session.session_id,
              toolCallId: "gz_fail",
              toolName: "web_fetch",
              riskLevel: "T0",
              arguments: { url: "https://tjj.gz.gov.cn/2025" },
            });
            completeConversationAction({
              action: failed,
              result: { ok: false, code: "web_request_timeout", message: "Timeout" },
              errorCode: "web_request_timeout",
            });
            return {
              ...reply(JSON.stringify({
                research_findings: [
                  { id: "gz_pop", status: "source_unavailable", reason: "广州统计局超时" },
                  { id: "gz_sex", status: "source_unavailable", reason: "广州统计局超时" },
                ],
              })),
              providerEvidence: {
                response_source: "provider", provider: "test", model: "fixture",
                usage: { input_tokens: 100, output_tokens: 50 }, finish_reason: "stop",
                completion_contract: { status: "incomplete", reason: "web timeout", failed_action_ids: [failed.action_id], successful_action_ids: [] },
              } as never,
            };
          }
          // Second Guangzhou attempt after retry_gaps succeeds!
          const action = createConversationAction({
            workspaceId: "default",
            sessionId: session.session_id,
            toolCallId: "gz_ok",
            toolName: "web_fetch",
            riskLevel: "T0",
            arguments: { url: "https://tjj.gz.gov.cn/bulletin-2025" },
          });
          completeConversationAction({
            action,
            result: {
              ok: true,
              url: "https://tjj.gz.gov.cn/bulletin-2025",
              title: "2025年广州市国民经济和社会发展统计公报",
              content: "广州市统计局2025年国民经济和社会发展统计公报正式发布。根据全市常住人口抽样调查与统计核算结果，2025年末常住人口1897万人，男性占52.1%，女性占47.9%，人口结构总体保持合理区间。",
            },
          });
          return {
            ...reply(JSON.stringify({
              research_findings: [
                { id: "gz_pop", status: "verified", value: "1897", observed_at: "2025年末", quote: "2025年末常住人口1897万人", action_id: action.action_id },
                { id: "gz_sex", status: "verified", value: "52.1", observed_at: "2025年末", quote: "男性占52.1%", action_id: action.action_id },
              ],
            })),
            providerEvidence: {
              response_source: "provider", provider: "test", model: "fixture",
              usage: { input_tokens: 120, output_tokens: 60 }, finish_reason: "stop",
              completion_contract: { status: "satisfied", reason: "ok", failed_action_ids: [], successful_action_ids: [action.action_id] },
            } as never,
          };
        }
        synthCalls += 1;
        return reply("汇总报告已完成。");
      },
    });

    const paused = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(paused.status, "waiting_human");
    assert.equal(synthCalls, 0, "Coverage gate must pause BEFORE spending synthesis tokens");
    const pendingGate = listAgentDagGates("default", dag.dag_id).find((gate) => gate.status === "pending");
    assert.ok(pendingGate);
    assert.match(pendingGate.prompt, /Zero-coverage node\(s\): 广州人口调研 \(0\/2\)/u);

    resolveAgentDagGate({
      workspaceId: "default",
      gateId: pendingGate.gate_id,
      approved: true,
      response: decision === "retry_gaps" ? { decision, feedback: "Use municipal bulletin mirror" } : { decision },
      resolvedBy: "tester",
    });

    const finished = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(finished.status, "completed");
    assert.equal(bjCalls, 1, "Beijing already-verified node must never be re-run");
    assert.equal(gzCalls, decision === "retry_gaps" ? 2 : 1);
    assert.equal(synthCalls, 1);
    const updatedDag = getAgentDag("default", dag.dag_id)!;
    const synthNode = updatedDag.nodes.find((item) => item.node_id === synthesis.node.node_id)!;
    assert.ok(synthNode.metadata.upstream_research_coverage);
  }
});

test("reconcileAgentDagUsage, agentDagObservabilityProjection, and ControlPlaneMetrics expose cache hit ratio, memory watermarks, and web diagnostics", () => {
  resetTestRoot();
  resetAgentDagWebHostCircuitForTests();
  const provider = upsertProviderConnection({
    connection_id: "ds-obs",
    name: "DeepSeek Obs",
    agent_runtime: "codex",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://api.deepseek.com/v1",
    models: ["deepseek-flash"],
    default_model: "deepseek-flash",
    api_key: "fixture-secret-key",
    credential_source: "managed",
    credential_env: "OPENAI_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(provider.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    model: "deepseek-flash",
    duration_ms: 1,
    detail: "fixture",
  });
  const binding = createAgentBindingSnapshot({ providerConnectionId: provider.connection_id });
  const parent = createSession({ title: "Obs DAG" });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: parent.session_id,
    title: "Observability Check",
    objective: "Check cache hit ratio and memory watermarks.",
    orchestratorBinding: binding,
    createdBy: "test",
    idempotencyKey: "obs-dag",
  });
  const { node, task } = addAgentDagTask({
    dag,
    binding,
    name: "深圳人口调研",
    objective: "Shenzhen research",
    expectedOutput: {
      research_requirements: [
        { id: "sz_pop", scope: "深圳", metric: "常住人口", period: "2025", required: true },
      ],
    },
    idempotencyKey: "sz-obs",
  });
  node.metadata = {
    ...node.metadata,
    research_findings: [{ id: "sz_pop", scope: "深圳", metric: "常住人口", period: "2025", required: true, status: "verified" }],
  };
  saveAgentDag(dag);

  const run = createAgentRun({
    workspaceId: "default",
    kind: "workflow_node",
    bindingSnapshot: binding,
    sessionId: parent.session_id,
    workflowRunId: dag.dag_id,
    nodeRunId: node.node_id,
  });
  run.status = "completed";
  run.metadata = {
    ...run.metadata,
    usage_summary: {
      source: "provider_evidence_fallback",
      input_tokens: 588_712,
      reported_input_tokens: 588_712,
      estimated_input_tokens: 0,
      output_tokens: 18_122,
      cache_read_tokens: 486_528,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: 606_834,
      tool_rounds: 10,
      input_token_accounting: "reported",
      estimated_cost_usd: 0.02619131,
      cost_status: "complete",
    },
  };
  saveAgentRun(run);

  // Also add a newer synthetic partial_handoff control run (provider_invocation=false)
  // to verify agentDagObservabilityProjection never zeroes out real LLM usage!
  const handoffRun = createAgentRun({
    workspaceId: "default",
    kind: "workflow_node",
    bindingSnapshot: binding,
    sessionId: parent.session_id,
    workflowRunId: dag.dag_id,
    nodeRunId: node.node_id,
    attempt: 2,
    metadata: {
      provider_invocation: false,
      budgeted: false,
      partial_handoff: true,
      execution_boundary: "control-plane-in-process",
    },
  });
  handoffRun.status = "completed";
  saveAgentRun(handoffRun);

  reconcileAgentDagUsage(dag);
  assert.equal(dag.budget_usage.input_tokens, 588_712);
  assert.equal(dag.budget_usage.output_tokens, 18_122);
  assert.equal(dag.budget_usage.cache_read_tokens, 486_528);
  assert.equal(dag.budget_usage.cache_hit_ratio, 0.8264);
  assert.ok((dag.budget_usage.peak_heap_used_bytes || 0) > 0);
  assert.ok((dag.budget_usage.peak_rss_bytes || 0) > 0);

  const obs = agentDagObservabilityProjection({
    dag,
    runs: listWorkflowAgentRuns("default", dag.dag_id),
  });
  assert.equal(obs.totals.cache_hit_ratio, 0.8264);
  assert.equal(obs.totals.estimated_cost_usd, 0.02619131);
  assert.equal(obs.nodes.length, 1);
  assert.equal(obs.nodes[0]!.cache_hit_ratio, 0.8264);
  assert.deepEqual(obs.nodes[0]!.research_coverage, { verified: 1, total: 1, ratio: 1 });
  assert.ok(obs.memory.peak_heap_used_bytes >= obs.memory.current_heap_used_bytes);

  const metrics = new ControlPlaneMetrics();
  metrics.recordWebSearchOutcome("so360", "web_search_challenge");
  metrics.recordWebRelayThrottled("r.jina.ai");
  metrics.recordWebFakeIpDetection();
  metrics.recordProviderTokenUsage({ input_tokens: 588_712, output_tokens: 18_122, cache_read_tokens: 486_528 });
  const rendered = metrics.render();
  assert.match(rendered, /my_mate_web_search_outcomes_total\{provider="so360",status="web_search_challenge"\} 1/u);
  assert.match(rendered, /my_mate_web_relay_throttled_total\{host="r\.jina\.ai"\} 1/u);
  assert.match(rendered, /my_mate_web_fake_ip_detections_total 1/u);
  assert.match(rendered, /my_mate_provider_cache_read_tokens_total 486528/u);
});
