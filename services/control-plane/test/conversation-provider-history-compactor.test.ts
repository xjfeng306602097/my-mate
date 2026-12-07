import assert from "node:assert/strict";
import test from "node:test";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";
import {
  compactProviderRequestHistory,
  dehydrateSupersededToolCallArguments,
  foldStaleWebAndReadResults,
  type ProviderConversationMessage,
} from "../src/conversation-provider-history-compactor.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { loopUsage } from "../src/agent-dag-usage-loop.js";
import { estimateUsageCost } from "../src/evaluation/pricing/estimator.js";
import { loadPricingCatalog } from "../src/evaluation/pricing/catalog.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import type { AgentTaskRecord, ProviderConnectionRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function bigDraft(label: string, chars = 12_000): string {
  return `# ${label}\n\n` + "广州北京上海深圳人口结构统计公报核验数据段落。".repeat(Math.ceil(chars / 22)).slice(0, chars);
}

test("dehydrateSupersededToolCallArguments collapses superseded failed drafts while preserving latest call and metadata", () => {
  const draft1 = bigDraft("v1");
  const draft2 = bigDraft("v2");
  const draft3 = bigDraft("v3");
  const history: ProviderConversationMessage[] = [
    { role: "user", content: "生成四城人口结构对比调研报告.pdf" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "call-1",
        name: "pdf_create",
        arguments: { idempotency_key: "k1", output_name: "四城人口结构对比调研报告.pdf", title: "四城报告", content_markdown: draft1 },
      }],
    },
    {
      role: "tool_results",
      results: [{
        tool_call_id: "call-1",
        tool_name: "pdf_create",
        action_id: "act_pdf_1",
        is_error: true,
        content: { ok: false, code: "research_report_invalid", message: "Check line 1" },
      }],
    },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "call-2",
        name: "pdf_create",
        arguments: { idempotency_key: "k2", output_name: "四城人口结构对比调研报告.pdf", title: "四城报告", content_markdown: draft2 },
      }],
    },
    {
      role: "tool_results",
      results: [{
        tool_call_id: "call-2",
        tool_name: "pdf_create",
        action_id: "act_pdf_2",
        is_error: true,
        content: { ok: false, code: "research_report_invalid", message: "Check line 2" },
      }],
    },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "call-3",
        name: "pdf_create",
        arguments: { idempotency_key: "k3", output_name: "四城人口结构对比调研报告.pdf", title: "四城报告", content_markdown: draft3 },
      }],
    },
    {
      role: "tool_results",
      results: [{
        tool_call_id: "call-3",
        tool_name: "pdf_create",
        action_id: "act_pdf_3",
        is_error: false,
        content: { ok: true, output_name: "四城人口结构对比调研报告.pdf" },
      }],
    },
  ];

  const { history: compacted, dehydratedDrafts } = dehydrateSupersededToolCallArguments(history);
  assert.equal(dehydratedDrafts, 2);

  const firstCall = (compacted[1] as Extract<ProviderConversationMessage, { toolCalls: unknown }>).toolCalls[0]!;
  assert.equal(firstCall.arguments.output_name, "四城人口结构对比调研报告.pdf");
  assert.equal(firstCall.arguments.title, "四城报告");
  assert.match(String(firstCall.arguments.content_markdown), /^\[dehydrated_draft: \d+ chars, status=failed, code=research_report_invalid, action_id=act_pdf_1;/u);

  const secondCall = (compacted[3] as Extract<ProviderConversationMessage, { toolCalls: unknown }>).toolCalls[0]!;
  assert.match(String(secondCall.arguments.content_markdown), /^\[dehydrated_draft: \d+ chars, status=failed, code=research_report_invalid, action_id=act_pdf_2;/u);

  const latestCall = (compacted[5] as Extract<ProviderConversationMessage, { toolCalls: unknown }>).toolCalls[0]!;
  assert.equal(latestCall.arguments.content_markdown, draft3, "most recent succeeded draft must stay intact");
});

test("foldStaleWebAndReadResults folds tool_result_read and web_fetch older than 2 rounds while keeping recent 2 rounds verbatim", () => {
  const bigPage = "深圳市2025年国民经济和社会发展统计公报：2025年末常住人口1824.85万人。".repeat(600);
  const history: ProviderConversationMessage[] = [
    { role: "user", content: "调研深圳人口结构" },
  ];
  for (let round = 1; round <= 4; round += 1) {
    history.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: `read-${round}`, name: round === 1 ? "web_fetch" : "tool_result_read", arguments: {} }],
    });
    history.push({
      role: "tool_results",
      results: [{
        tool_call_id: `read-${round}`,
        tool_name: round === 1 ? "web_fetch" : "tool_result_read",
        action_id: `act_read_${round}`,
        is_error: false,
        content: round === 1
          ? {
              ok: true,
              url: "https://tjj.sz.gov.cn/2025.html",
              title: "深圳市2025年统计公报",
              evidence_action_id: "act_read_1",
              source_label: "S1",
              result_locator: { action_id: "act_read_1", digest: "sha256:abc", read_tool: "tool_result_read" },
              content_excerpt: bigPage.slice(0, 4_000),
            }
          : {
              ok: true,
              action_id: `act_src_${round}`,
              digest: `sha256:d${round}`,
              start: (round - 2) * 16_000,
              end: (round - 1) * 16_000,
              source_chars: 64_000,
              has_more: true,
              content: bigPage,
            },
      }],
    });
  }

  const { history: folded, foldedStaleReads } = foldStaleWebAndReadResults(history, 2);
  assert.equal(foldedStaleReads, 2, "rounds 1 and 2 are older than the 2 most recent tool rounds");

  const round1 = (folded[2] as Extract<ProviderConversationMessage, { role: "tool_results" }>).results[0]!;
  assert.equal(round1.content.folded_in_history, true);
  assert.equal(round1.content.evidence_action_id, "act_read_1");
  assert.equal(round1.content.source_label, "S1");
  assert.ok(String(round1.content.content_excerpt).length < 1_000);

  const round2 = (folded[4] as Extract<ProviderConversationMessage, { role: "tool_results" }>).results[0]!;
  assert.equal(round2.content.folded_in_history, true);
  assert.equal(round2.content.action_id, "act_src_2");
  assert.equal(round2.content.content, undefined);
  assert.ok(String(round2.content.content_excerpt).length < 1_000);

  const round3 = (folded[6] as Extract<ProviderConversationMessage, { role: "tool_results" }>).results[0]!;
  const round4 = (folded[8] as Extract<ProviderConversationMessage, { role: "tool_results" }>).results[0]!;
  assert.equal(round3.content.folded_in_history, undefined, "second-most-recent round stays verbatim");
  assert.equal(round3.content.content, bigPage);
  assert.equal(round4.content.folded_in_history, undefined, "most-recent round stays verbatim");
  assert.equal(round4.content.content, bigPage);
});

test("compactProviderRequestHistory triggers cache-amortized proactive dehydration below 80% ceiling and respects cooldown", () => {
  resetTestRoot();
  const session = createSession({ title: "Shenzhen cache-amortized compaction" });
  const connection = {
    connection_id: "ds-flash",
    context_compression_enabled: true,
    context_compression_threshold_percent: 80,
  } as ProviderConnectionRecord;
  const page = "深圳市统计局常住人口年龄性别结构统计公报全文内容。".repeat(450); // ~10,800 CJK chars ≈ 10,800 tokens each
  const history: ProviderConversationMessage[] = [
    { role: "user", content: "调研深圳人口结构" },
  ];
  for (let round = 1; round <= 4; round += 1) {
    history.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: `tr-${round}`, name: "tool_result_read", arguments: { action_id: `act_${round}` } }],
    });
    history.push({
      role: "tool_results",
      results: [{
        tool_call_id: `tr-${round}`,
        tool_name: "tool_result_read",
        action_id: `act_tr_${round}`,
        is_error: false,
        content: { ok: true, action_id: `act_${round}`, digest: "sha256:x", start: 0, end: page.length, content: page },
      }],
    });
  }

  // Cooldown active (last round was 3, current round is 4 -> delta 1 < 3): must NOT break KV cache.
  const skippedByCooldown = compactProviderRequestHistory({
    session,
    sourceMessages: [],
    history,
    system: "System prompt",
    connection,
    maxInputTokens: 128_000,
    toolsEnabled: false,
    reportedInputTokens: null,
    compactionCount: 0,
    toolRounds: 4,
    lastProactiveDehydrationRound: 3,
  });
  assert.equal(skippedByCooldown, null);

  // Cooldown satisfied (current round 4, last round -99): even though ~45K < 80% of 128K (102K),
  // stale reads save >20K tokens (>40%) so one epoch compaction fires.
  const snapshot = compactProviderRequestHistory({
    session,
    sourceMessages: [],
    history,
    system: "System prompt",
    connection,
    maxInputTokens: 128_000,
    toolsEnabled: false,
    reportedInputTokens: null,
    compactionCount: 0,
    toolRounds: 4,
    lastProactiveDehydrationRound: -99,
  });
  assert.ok(snapshot, "proactive epoch compaction must fire when dead stale bloat saves >= 6K tokens and >= 25%");
  assert.equal(snapshot.proactiveDehydration, true);
  assert.equal(snapshot.foldedStaleReads, 2);
  assert.ok(snapshot.estimatedTokensBefore - snapshot.estimatedTokensAfter >= 15_000);
});

test("DeepSeek and cloud cache_read_tokens accurately discount cost while keeping null cache_read conservative and cache_write fail-closed", () => {
  // Exact live Shenzhen run from uf38qi: 588,712 input, 486,528 cached (82.6%), 18,122 output.
  const shenzhenUsage: UsageSummary = {
    availability: "partial",
    input_tokens: 588_712,
    output_tokens: 18_122,
    cache_read_tokens: 486_528,
    cache_write_tokens: null,
    reasoning_tokens: 10_649,
    total_tokens: 606_834,
    duration_ms: null,
    turn_count: 17,
    provider_reported_cost: null,
    estimated_cost: null,
  };
  const discounted = estimateUsageCost(shenzhenUsage, "deepseek", "deepseek-flash");
  // Uncached: 102,184 * 0.14/1M = 0.01430576
  // Cached:   486,528 * 0.014/1M = 0.006811392
  // Output:    18,122 * 0.28/1M = 0.00507416
  // Total = 0.026191312 (vs overstated 0.08749384 without cache discount!)
  assert.equal(discounted?.amount_decimal, "0.026191312");

  // Null cache_read_tokens falls back conservatively to full uncached input rate (not null).
  const noCacheTelemetry = estimateUsageCost({ ...shenzhenUsage, cache_read_tokens: null }, "deepseek", "deepseek-flash");
  assert.equal(noCacheTelemetry?.amount_decimal, "0.08749384");

  // Cache-write surcharge MUST remain fail-closed when cache_write_tokens is null.
  const writeCatalog = {
    ...loadPricingCatalog(),
    entries: [{
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      currency: "USD",
      input_per_million_tokens: "3.00",
      output_per_million_tokens: "15.00",
      cache_read_per_million_tokens: "0.30",
      cache_write_per_million_tokens: "3.75",
    }],
  };
  assert.equal(estimateUsageCost(shenzhenUsage, "anthropic", "claude-sonnet-4-6", writeCatalog), null);

  // loopUsage must forward cache_read_tokens instead of hardcoding null.
  const task = {
    binding_snapshot: { provider_id: "deepseek", model: "deepseek-flash" },
  } as unknown as AgentTaskRecord;
  const computed = loopUsage(
    {
      session: {} as never,
      assistantMessage: {} as never,
      toolRoundsUsed: 1,
      providerEvidence: {
        provider: "deepseek",
        model: "deepseek-flash",
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_read_tokens: 900_000,
          cache_write_tokens: null,
          reasoning_tokens: null,
        },
      } as never,
    },
    "",
    "",
    task,
  );
  // 100k * 0.14 + 900k * 0.014 + 100k * 0.28 = 0.014 + 0.0126 + 0.028 = 0.0546
  assert.equal(computed.estimatedCostUsd, 0.0546);
});

test("mid-turn web_search outage appends a deduplicated control-plane history directive without mutating system message[0]", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "cache-stable-deepseek",
    name: "DeepSeek Cache Fixture",
    agent_runtime: "codex",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://fixture.invalid",
    models: ["deepseek-flash"],
    default_model: "deepseek-flash",
    credential_source: "managed",
    api_key: "fixture-key",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "fixture",
    duration_ms: 1,
    model: "deepseek-flash",
  });
  const session = createSession({
    title: "Stable system prefix",
    provider_connection_id: connection.connection_id,
    model: "deepseek-flash",
  });

  const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let round = 0;
  await generateProviderConversationReply({
    session,
    messages: [{
      message_id: "m1",
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: { text: "Search latest statistics" },
      linked_run_id: null,
      linked_node_run_id: null,
      created_at: new Date().toISOString(),
    }],
    allowedToolNames: ["web_search"],
    toolExecutor: async ({ call }) => ({
      tool_call_id: call.id,
      tool_name: call.name,
      action_id: `act_${call.id}`,
      is_error: true,
      content: { ok: false, code: "web_search_unavailable", message: "Search engines timed out." },
    }),
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || "{}")) as { messages: Array<{ role: string; content: string }> };
      bodies.push(parsed);
      round += 1;
      if (round <= 2) {
        return new Response(JSON.stringify({
          model: "deepseek-flash",
          choices: [{
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ id: `tc_${round}`, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: `query ${round}` }) } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 64 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Search unavailable; reporting gap." } }],
        usage: { prompt_tokens: 150, completion_tokens: 20, prompt_cache_hit_tokens: 128 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(bodies.length, 3);
  assert.equal(bodies[0]!.messages[0]!.role, "system");
  assert.equal(
    bodies[2]!.messages[0]!.content,
    bodies[0]!.messages[0]!.content,
    "system prompt message[0] must remain byte-for-byte immutable across mid-turn web_search failures",
  );
  const trailingNotice = bodies[2]!.messages.find(
    (msg) => msg.role === "user" && msg.content.includes("Web search is unavailable for this turn."),
  );
  assert.ok(trailingNotice, "web_search outage directive must travel as a trailing user history message");
});
