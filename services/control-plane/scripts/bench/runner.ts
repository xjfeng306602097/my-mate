/**
 * Benchmark core. Importers must set MY_MATE_DATA_DIR / MY_MATE_STORAGE_BACKEND
 * (or call resetTestRoot) before the first task runs so the stores are isolated.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateProviderConversationReply, streamProviderConversationReply } from "../../src/conversation-provider.js";
import { executeConversationTool } from "../../src/conversation-tools.js";
import { finalizeConversationCodingTransaction } from "../../src/conversation-coding-workspace.js";
import { applyRuntimeWorkspaceChangeSet } from "../../src/runtime/workspace-change-set.js";
import { createSessionMessage, listSessionMessages } from "../../src/session-message-store.js";
import { createSession } from "../../src/session-store.js";
import { resolveSessionAgentBinding } from "../../src/agent-runtime-store.js";
import type { AgentBindingSnapshot } from "../../src/types.js";
import { registerWorkspaceBinding } from "../../src/workspace-binding-store.js";
import { readSessionTraceAnchor, readSessionLifecycleTrace, type LifecycleSpanRecord } from "../../src/lifecycle-trace-store.js";
import { lifecycleTraceMetrics } from "../../src/lifecycle-trace-metrics.js";
import { loadPricingCatalog, type PricingCatalog } from "../../src/evaluation/pricing/catalog.js";
import { estimateUsageCost } from "../../src/evaluation/pricing/estimator.js";
import { resolveForRead } from "../../src/workspace-path-guard.js";
import { runWithSystemWorkspaceContext } from "../../src/request-security.js";
import { expandTestCommand, prepareRepo, runArgv } from "./prepare.js";
import type { BenchErrorClass, BenchTask, BenchTaskResult } from "./types.js";

export const CODING_TOOLS = [
  "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations",
  "workspace_run_command", "workspace_status", "workspace_diff", "tool_result_read",
  "workspace_repo_map", "workspace_code_intel",
  "workspace_glob", "workspace_apply_patch",
];

export interface RunContext {
  mode: "fixture" | "live";
  connectionId: string;
  model: string;
  fetchImpl?: typeof fetch;
  maxToolRounds?: number;
  agentTimeoutMs?: number;
  tempRoot?: string;
  pricingCatalog?: PricingCatalog;
  memoryRecall?: boolean;
  streamOutput?: boolean;
  /** Explicit benchmark fallback policy. Omitted keeps the selected route pinned. */
  modelRoutingPolicy?: AgentBindingSnapshot["model_routing_policy"];
}

export function buildPrompt(task: BenchTask): string {
  return [
    "You are working in a software repository that is mounted as your workspace.",
    "Resolve the issue below by editing the source with the workspace tools (read files, then workspace_apply_operations).",
    "Do not modify the existing tests unless the issue says so. Stop when the fix is complete.",
    "", "<issue>", task.problem_statement.trim(), "</issue>",
  ].join("\n");
}

export function roundTotals(evidence: unknown): { input: number; output: number; cacheRead: number } {
  const timings = ((evidence as { round_timings?: Array<Record<string, number | null>> })?.round_timings) || [];
  const sum = (key: string) => timings.reduce((total, round) => total + (Number(round[key]) || 0), 0);
  return { input: sum("input_tokens"), output: sum("output_tokens"), cacheRead: sum("cache_read_tokens") };
}

function runTests(task: BenchTask, root: string, ids: string[], timeoutMs: number) {
  if (!ids.length) return { ok: true, timedOut: false, output: "" };
  const outcome = runArgv(expandTestCommand(task.test_command, ids), root, timeoutMs);
  const marker = task.verification_success_marker;
  return { ok: outcome.exit_code === 0 && (!marker || outcome.output.split(/\r?\n/u).includes(marker)), timedOut: outcome.timed_out, output: outcome.output };
}

export async function runTask(task: BenchTask, ctx: RunContext): Promise<BenchTaskResult> {
  const started = Date.now();
  const catalog = structuredClone(ctx.pricingCatalog ?? loadPricingCatalog());
  const cost: NonNullable<BenchTaskResult["cost"]> = { source: "estimated", status: "unavailable", catalog, rounds: [] };
  let unmeteredAttempts = false;
  const result: BenchTaskResult = {
    instance_id: task.instance_id, resolved: false, fail_to_pass_passed: false, pass_to_pass_passed: false,
    execution_completed: false, completion_status: null, delivery_succeeded: false,
    tool_rounds: 0, tool_calls_by_name: {}, input_tokens: null, output_tokens: null, cache_read_tokens: null,
    usage_status: "unavailable", usage_rounds: 0, trace_id: null, session_id: null,
    cost,
    wall_time_ms: 0, agent_time_ms: 0, changed_files: [], error_class: "none", error_message: null,
    provider_connection_id: ctx.connectionId, model: ctx.model, mode: ctx.mode, started_at: new Date(started).toISOString(),
  };
  const timeoutMs = (task.timeout_seconds ?? 600) * 1000;
  const fail = (cls: BenchErrorClass, error: unknown) => {
    if (result.error_class === "none") { result.error_class = cls; result.error_message = error instanceof Error ? error.message : String(error); }
  };
  let prepared: ReturnType<typeof prepareRepo> | null = null;
  try {
    try { prepared = prepareRepo(task, ctx.tempRoot); } catch (error) { fail("prepare_failed", error); return result; }
    const root = prepared.root;
    if (task.setup_command) {
      const setup = runArgv(task.setup_command, root, timeoutMs);
      if (setup.exit_code !== 0) { fail("setup_failed", setup.output.slice(-500)); return result; }
    }
    const session = createSession({ initial_message: buildPrompt(task), created_by: "bench", title: `bench ${task.instance_id}`,
      provider_connection_id: ctx.connectionId, model: ctx.model });
    if (ctx.memoryRecall !== undefined) {
      createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: task.problem_statement } });
    }
    if (ctx.modelRoutingPolicy) {
      const binding = resolveSessionAgentBinding(session);
      session.metadata.agent_binding_snapshot = { ...binding, model_routing_policy: structuredClone(ctx.modelRoutingPolicy) };
    }
    result.session_id = session.session_id;
    registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
      desktopInstanceId: "bench-desktop", capabilityId: `bench-${task.instance_id}-${randomUUID()}`, rootPath: root, access: "sandbox-write", scope: "session" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("bench_agent_timeout")), timeoutMs);
    const agentStarted = Date.now();
    let unknownUsageRound = false;
    let unknownCacheRound = false;
    const toolsSeen = new Map<string, string>();
    let duplicateToolCallsAfterRouteSwitch = 0;
    let executionRoute = ctx.connectionId;
    try {
      const turnInput: Parameters<typeof streamProviderConversationReply>[0] = {
        session, messages: listSessionMessages(session.session_id),
        allowedToolNames: ctx.memoryRecall === undefined ? CODING_TOOLS : CODING_TOOLS.filter(name => name !== "workspace_run_command"),
        fetchImpl: ctx.fetchImpl, signal: controller.signal, maxToolRounds: ctx.maxToolRounds, memoryRecall: ctx.memoryRecall,
        onDelta: delta => { if (delta.trim()) result.first_visible_output_ms ??= Date.now() - agentStarted; },
        onProviderRound: (round, route) => {
          executionRoute = route.connectionId;
          // Anthropic reports uncached input separately; other protocols include cache input in the total.
          const inputTokens = route.protocol === "anthropic-messages"
            ? round.inputTokens !== null && typeof round.cacheReadTokens === "number" && typeof round.cacheWriteTokens === "number"
              ? round.inputTokens + round.cacheReadTokens + round.cacheWriteTokens : null
            : round.inputTokens;
          result.usage_rounds += 1;
          unknownUsageRound ||= inputTokens === null || round.outputTokens === null;
          unknownCacheRound ||= round.cacheReadTokens === null || round.cacheReadTokens === undefined;
          if (round.toolCalls.length) result.tool_rounds += 1;
          const add = (previous: number | null, next: number | null | undefined) => typeof next === "number" ? (previous ?? 0) + next : previous;
          result.input_tokens = add(result.input_tokens, inputTokens);
          result.output_tokens = add(result.output_tokens, round.outputTokens);
          result.cache_read_tokens = add(result.cache_read_tokens, round.cacheReadTokens);
          cost.rounds.push({ provider: route.provider, connection_id: route.connectionId, model: route.model,
            estimated_cost: estimateUsageCost({ availability: "available", input_tokens: inputTokens, output_tokens: round.outputTokens,
              cache_read_tokens: round.cacheReadTokens ?? null, cache_write_tokens: round.cacheWriteTokens ?? null,
              reasoning_tokens: null, total_tokens: null, duration_ms: null, turn_count: 1, provider_reported_cost: null, estimated_cost: null,
            }, route.provider, route.model, catalog) });
        },
        toolExecutor: (toolInput) => {
          const name = toolInput.call.name;
          result.tool_calls_by_name[name] = (result.tool_calls_by_name[name] || 0) + 1;
          const signature = JSON.stringify([name, toolInput.call.arguments], (_key, value) =>
            value && typeof value === "object" && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
          const previousRoute = toolsSeen.get(signature);
          if (previousRoute && previousRoute !== executionRoute) duplicateToolCallsAfterRouteSwitch += 1;
          toolsSeen.set(signature, executionRoute);
          return executeConversationTool(toolInput);
        },
      };
      const turn = () => ctx.streamOutput || ctx.memoryRecall !== undefined
        ? streamProviderConversationReply(turnInput)
        : generateProviderConversationReply(turnInput);
      const reply = await (ctx.memoryRecall === undefined ? turn() : runWithSystemWorkspaceContext(session.workspace_id || "default", turn));
      result.memory_recall_status = reply.evidence.memory_recall?.status;
      result.tool_rounds = reply.evidence.tool_rounds;
      result.execution_completed = true;
      result.completion_status = reply.evidence.completion_contract.status;
      if (reply.evidence.fallback?.attempted_routes.some(attempt => attempt.outcome === "failed")) {
        result.recovery_duplicate_tool_calls = duplicateToolCallsAfterRouteSwitch;
      }
      unmeteredAttempts ||= Boolean(reply.evidence.provider_compatibility_retries ||
        reply.evidence.fallback?.attempted_routes.some(attempt => attempt.outcome === "failed"));
      if (result.completion_status !== "satisfied") fail("completion_incomplete", result.completion_status);
      result.usage_status = !unknownUsageRound && result.input_tokens !== null && result.output_tokens !== null ? "reported" : result.usage_rounds ? "partial" : "unavailable";
    } catch (error) {
      result.usage_status = result.input_tokens !== null || result.output_tokens !== null ? "partial" : "unavailable";
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      fail(controller.signal.aborted ? "agent_timeout" : code === "conversation_workspace_interrupted" ? "workspace_interrupted" : "provider_error", error);
    } finally {
      clearTimeout(timer);
      result.agent_time_ms = Date.now() - agentStarted;
      if (unknownCacheRound) result.cache_read_tokens = null;
      result.trace_id = readSessionTraceAnchor(session.workspace_id || "default", session.session_id)?.traceparent.split("-")[1] || null;
    }
    // Apply whatever the sandbox holds, even after an interrupted turn.
    try {
      const changeSet = finalizeConversationCodingTransaction(session);
      if (changeSet) {
        const applied = applyRuntimeWorkspaceChangeSet({ changeSetId: changeSet.change_set_id, actor: "bench" });
        result.changed_files = applied.changes.map(change => change.relative_path);
        if (applied.status !== "applied") fail("apply_failed", `change set status ${applied.status}: ${applied.blocked_reason || ""}`);
      } else fail("no_change", "agent produced no workspace changes");
    } catch (error) { fail("apply_failed", error); }
    if (task.fixture_files) {
      // The agent sees the repository, but delivery is graded by the original fixture tests.
      for (const testPath of [...task.fail_to_pass, ...task.pass_to_pass]) {
        const expected = task.fixture_files[testPath];
        if (expected === undefined) continue;
        try {
          if (fs.readFileSync(resolveForRead(root, testPath), "utf8") === expected) continue;
        } catch { /* A missing or replaced verification file fails the benchmark. */ }
        fail("test_failed", `Benchmark verification file was changed: ${testPath}`);
        return result;
      }
    }
    const f2p = runTests(task, root, task.fail_to_pass, timeoutMs);
    const p2p = runTests(task, root, task.pass_to_pass, timeoutMs);
    result.fail_to_pass_passed = f2p.ok;
    result.pass_to_pass_passed = p2p.ok;
    result.verification_completed = true;
    result.resolved = f2p.ok && p2p.ok;
    if (f2p.timedOut || p2p.timedOut) fail("test_timeout", "test command timed out");
    else if (!result.resolved) fail("test_failed", (f2p.ok ? p2p.output : f2p.output).slice(-500));
    result.delivery_succeeded = result.resolved && result.execution_completed && result.error_class === "none";
  } catch (error) {
    fail("internal_error", error);
  } finally {
    prepared?.cleanup();
    if (result.session_id) {
      const spans: LifecycleSpanRecord[] = [];
      let after: string | undefined;
      do {
        const page = readSessionLifecycleTrace("default", result.session_id, { limit: 500, after });
        spans.push(...page.items);
        after = page.has_more ? page.next_after || undefined : undefined;
      } while (after);
      result.lifecycle_timing = spans.length ? lifecycleTraceMetrics(spans) : null;
      unmeteredAttempts ||= spans.some(span => span.attributes["gen_ai.operation.name"] === "chat" &&
        (span.status === "error" || span.finished_at === null)) || (result.lifecycle_timing?.provider_calls ?? 0) > result.usage_rounds;
    }
    const priced = cost.rounds.filter(round => round.estimated_cost !== null).length;
    cost.status = priced && priced === result.usage_rounds && result.usage_status === "reported" && !unmeteredAttempts
      ? "complete" : priced ? "partial" : "unavailable";
    result.wall_time_ms = Date.now() - started;
  }
  return result;
}
