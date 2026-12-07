import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-dag-opt-"));
process.env.MY_MATE_DATA_DIR = testRoot;
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "a".repeat(64);

const { loadPricingCatalog } = await import("../src/evaluation/pricing/catalog.js");
const { estimateUsageCost } = await import("../src/evaluation/pricing/estimator.js");
const { compactStateInputMap, evaluateNodeToolLoopEfficiency, webResearchEfficiencyPrompt } = await import("../src/agent-dag-context-compactor.js");
const {
  resetAgentDagWebHostCircuitForTests,
  shareFailedWebUrl,
  sharedFailedWebUrl,
  shareWebHostChallengeUrl,
  shareBlockedWebHost,
  sharedBlockedWebHost,
} = await import("../src/agent-dag-web-host-circuit.js");
const { assessSoftCompletionHeal } = await import("../src/agent-dag-soft-heal.js");
const {
  buildQuorumCoverageSummary,
  hasStrictAllBranchesIntent,
  isQuorumAbsorbedFailure,
  quorumCoveragePrompt,
  recommendedParallelQuorum,
} = await import("../src/agent-dag-quorum-policy.js");
const { isUpstreamResultConsumer, isUpstreamSynthesis } = await import("../src/agent-task-execution-policy.js");
const {
  addAgentDagTask,
  assertAgentDagGraphAcyclic,
  createAgentDag,
  DEFAULT_AGENT_TEAM_POLICY,
  getAgentDag,
  getAgentDagRetryPlan,
} = await import("../src/agent-orchestration-store.js");
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../src/provider-connection-store.js");
const { createAgentBindingSnapshot, upsertAgentDefinition } = await import("../src/agent-runtime-store.js");
const { createSession, getSession } = await import("../src/session-store.js");
const { createSessionMessage } = await import("../src/session-message-store.js");
const { AgentDagRunner } = await import("../src/agent-dag-runner.js");
import type { AgentDagNode, AgentTaskRecord, ConversationActionRecord } from "../src/types.js";

function resetTestData(): void {
  resetAgentDagWebHostCircuitForTests();
  fs.rmSync(testRoot, { recursive: true, force: true });
  fs.mkdirSync(testRoot, { recursive: true });
}

function setupFixtureAgents() {
  const connection = upsertProviderConnection({
    connection_id: "provider_deepseek",
    name: "DeepSeek Fixture",
    agent_runtime: "glm",
    provider: "provider_deepseek",
    protocol: "openai-compatible",
    base_url: "https://api.deepseek.example/v1",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    default_model: "deepseek-flash",
    api_key: "test-key",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "ok",
    duration_ms: 1,
    model: "deepseek-flash",
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "ok",
    duration_ms: 1,
    model: "deepseek-v4-pro",
  });
  upsertAgentDefinition({
    agentId: "default-agent",
    name: "Main Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-v4-pro", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "worker-agent",
    name: "Worker Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return {
    main: createAgentBindingSnapshot({ agentId: "default-agent" }),
    worker: createAgentBindingSnapshot({ agentId: "worker-agent" }),
  };
}

test("built-in pricing resolves custom provider connections, prefixes, local zero-cost, and env overrides while failing closed on unknown models", () => {
  const usage: UsageSummary = {
    availability: "available",
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    total_tokens: 1_100_000,
    duration_ms: null,
    turn_count: 1,
    provider_reported_cost: null,
    estimated_cost: null,
  };

  assert.equal(estimateUsageCost(usage, "provider_deepseek", "deepseek-flash")?.amount_decimal, "0.168");
  assert.equal(estimateUsageCost(usage, "provider_deepseek", "deepseek-v4-pro")?.amount_decimal, "0.769");
  assert.equal(estimateUsageCost(usage, "provider_quya", "gpt-6.1-sol")?.amount_decimal, "3.5");
  assert.equal(estimateUsageCost(usage, "openai-compatible", "gpt-4o-2024-11-20")?.amount_decimal, "3.5");
  assert.equal(estimateUsageCost(usage, "ollama", "qwen2.5:14b")?.amount_decimal, "0");
  assert.equal(estimateUsageCost(usage, "custom-provider", "unknown-synthetic-model"), null);

  process.env.MY_MATE_PRICING_OVERRIDES_JSON = JSON.stringify([
    { provider: "custom-provider", model: "custom-fast", currency: "USD", input_per_million_tokens: "0.50", output_per_million_tokens: "1.00" },
  ]);
  try {
    const catalog = loadPricingCatalog();
    assert.equal(estimateUsageCost(usage, "custom-provider", "custom-fast", catalog)?.amount_decimal, "0.6");
  } finally {
    delete process.env.MY_MATE_PRICING_OVERRIDES_JSON;
  }
});

test("context compactor bounds oversized state inputs and detects unproductive web_fetch failure churn", () => {
  const huge = "x".repeat(5_000);
  const compacted = compactStateInputMap({
    keep: { id: "node-1", count: 4 },
    prose: huge,
    list: Array.from({ length: 50 }, (_, index) => index),
  });
  assert.deepEqual(compacted.keep, { id: "node-1", count: 4 });
  assert.equal(typeof compacted.prose, "string");
  assert.ok((compacted.prose as string).length < 2_600);
  assert.match(compacted.prose as string, /compacted 2600 chars/u);
  assert.equal((compacted.list as unknown[]).length, 41);

  const churn = evaluateNodeToolLoopEfficiency(
    Array.from({ length: 6 }, () => ({ tool_name: "web_fetch", status: "failed" as const })),
  );
  assert.equal(churn.early_stop_recommended, true);
  assert.equal(churn.reason, "consecutive_web_failures");
  assert.match(churn.guidance || "", /6 web_fetch calls failed/u);

  const healthy = evaluateNodeToolLoopEfficiency([
    { tool_name: "web_search", status: "succeeded" },
    { tool_name: "web_fetch", status: "failed" },
    { tool_name: "web_fetch", status: "succeeded" },
  ]);
  assert.equal(healthy.early_stop_recommended, false);
  assert.match(webResearchEfficiencyPrompt(["web_fetch"]), /Research efficiency/u);
  assert.equal(webResearchEfficiencyPrompt(["workspace_read_text"]), "");
});

test("shared DAG web circuit shares failed URLs and multi-page challenge hosts across sibling nodes", () => {
  resetAgentDagWebHostCircuitForTests();
  const scope = "default:dag_shared_circuit_1";
  shareFailedWebUrl(scope, "https://paywall.example/a", { code: "web_fetch_access_denied", http_status: 403 });
  assert.equal(sharedFailedWebUrl(scope, "https://paywall.example/a")?.code, "web_fetch_access_denied");
  assert.equal(shareWebHostChallengeUrl(scope, "paywall.example", "https://paywall.example/a"), 1);
  assert.equal(shareWebHostChallengeUrl(scope, "paywall.example", "https://paywall.example/b"), 2);
  shareBlockedWebHost(scope, "paywall.example", "two distinct pages denied");
  assert.match(sharedBlockedWebHost(scope, "paywall.example") || "", /denied/u);
});

test("soft completion auto-heal allows one targeted repair for transient read-only failures and strictly refuses boundaries/writes", () => {
  const baseNode = {
    node_id: "n1",
    kind: "agent_task",
    metadata: {},
  } as unknown as AgentDagNode;
  const baseTask = {
    objective: "Compare IT salaries across cities using public sources",
    context: {},
    budget: { max_tool_rounds: 8 },
  } as unknown as AgentTaskRecord;
  const transientActions: ConversationActionRecord[] = [
    { action_id: "a1", tool_name: "web_search", status: "succeeded", arguments: {} } as unknown as ConversationActionRecord,
    { action_id: "a2", tool_name: "web_fetch", status: "failed", error_code: "web_request_timeout", arguments: { url: "https://slow.example/report" } } as unknown as ConversationActionRecord,
  ];
  const eligible = assessSoftCompletionHeal({
    node: baseNode,
    task: baseTask,
    summary: "Collected salary ranges for Beijing and Shanghai; one source timed out.",
    artifacts: [],
    actions: transientActions,
    providerEvidence: {
      finish_reason: "stop",
      completion_contract: { status: "incomplete", reason: "1 unresolved tool failure", successful_action_ids: ["a1"], failed_action_ids: ["a2"] },
    } as never,
    assessment: {
      satisfied: false,
      blocked: false,
      failed: false,
      issues: ["1 unresolved tool action failure(s)"],
      missing_artifacts: [],
    },
    workspaceRuntimeFailure: null,
    consumedToolRounds: 2,
    remainingRuntimeSeconds: 300,
  });
  assert.equal(eligible.eligible, true);
  assert.match(eligible.directive || "", /Targeted soft-heal micro-repair \(1\/1\)/u);

  // Refuses after 1 prior soft-heal attempt.
  const exhausted = assessSoftCompletionHeal({
    node: { ...baseNode, metadata: { soft_heal_attempts: 1 } } as unknown as AgentDagNode,
    task: baseTask,
    summary: "Still incomplete",
    artifacts: [],
    actions: transientActions,
    providerEvidence: {
      finish_reason: "stop",
      completion_contract: { status: "incomplete", reason: "1 unresolved tool failure", successful_action_ids: ["a1"], failed_action_ids: ["a2"] },
    } as never,
    assessment: {
      satisfied: false,
      blocked: false,
      failed: false,
      issues: ["1 unresolved tool action failure(s)"],
      missing_artifacts: [],
    },
    workspaceRuntimeFailure: null,
    consumedToolRounds: 3,
    remainingRuntimeSeconds: 300,
  });
  assert.equal(exhausted.eligible, false);
  assert.equal(exhausted.reason, "soft_heal_budget_exhausted");

  // Never overrides explicit blocked boundaries.
  const blocked = assessSoftCompletionHeal({
    node: baseNode,
    task: baseTask,
    summary: "Blocked",
    artifacts: [],
    actions: transientActions,
    providerEvidence: {
      finish_reason: "stop",
      completion_contract: { status: "incomplete", reason: "blocked", successful_action_ids: ["a1"], failed_action_ids: ["a2"], auto_resume_eligible: false },
    } as never,
    assessment: {
      satisfied: false,
      blocked: true,
      failed: false,
      issues: ["blocked"],
      missing_artifacts: [],
    },
    workspaceRuntimeFailure: null,
    consumedToolRounds: 2,
    remainingRuntimeSeconds: 300,
  });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, "explicitly_blocked");

  // Refuses deterministic recovery boundary errors (403 / TLS / budget).
  for (const boundaryCode of ["web_fetch_access_denied", "web_tls_certificate_untrusted", "web_research_budget_reached"]) {
    const boundary = assessSoftCompletionHeal({
      node: baseNode,
      task: baseTask,
      summary: "Boundary error",
      artifacts: [],
      actions: [
        { action_id: "a1", tool_name: "web_search", status: "succeeded", arguments: {} } as unknown as ConversationActionRecord,
        { action_id: "a2", tool_name: "web_fetch", status: "failed", error_code: boundaryCode, arguments: { url: "https://blocked.example/a" } } as unknown as ConversationActionRecord,
      ],
      providerEvidence: {
        finish_reason: "stop",
        completion_contract: { status: "incomplete", reason: "boundary failure", successful_action_ids: ["a1"], failed_action_ids: ["a2"] },
      } as never,
      assessment: { satisfied: false, blocked: false, failed: false, issues: ["boundary"], missing_artifacts: [] },
      workspaceRuntimeFailure: null,
      consumedToolRounds: 2,
      remainingRuntimeSeconds: 300,
    });
    assert.equal(boundary.eligible, false, `expected ${boundaryCode} to be refused`);
    assert.equal(boundary.reason, "non_transient_tool_failure");
  }

  // Refuses unfinished provider turns (finish_reason !== "stop").
  const unfinished = assessSoftCompletionHeal({
    node: baseNode,
    task: baseTask,
    summary: "Truncated turn",
    artifacts: [],
    actions: transientActions,
    providerEvidence: {
      finish_reason: "length",
      completion_contract: { status: "incomplete", reason: "unfinished", successful_action_ids: ["a1"], failed_action_ids: ["a2"] },
    } as never,
    assessment: { satisfied: false, blocked: false, failed: false, issues: ["unfinished"], missing_artifacts: [] },
    workspaceRuntimeFailure: null,
    consumedToolRounds: 2,
    remainingRuntimeSeconds: 300,
  });
  assert.equal(unfinished.eligible, false);
  assert.equal(unfinished.reason, "provider_or_budget_limit");

  // Refuses failed write tool (non-readonly).
  const unsafeWrite = assessSoftCompletionHeal({
    node: baseNode,
    task: baseTask,
    summary: "Write failed",
    artifacts: [],
    actions: [
      { action_id: "a1", tool_name: "web_search", status: "succeeded", arguments: {} } as unknown as ConversationActionRecord,
      { action_id: "a3", tool_name: "workspace_apply_operations", status: "failed", error_code: "workspace_scope_denied", arguments: {} } as unknown as ConversationActionRecord,
    ],
    providerEvidence: {
      finish_reason: "stop",
      completion_contract: { status: "incomplete", reason: "write failed", successful_action_ids: ["a1"], failed_action_ids: ["a3"] },
    } as never,
    assessment: {
      satisfied: false,
      blocked: false,
      failed: false,
      issues: ["write failed"],
      missing_artifacts: [],
    },
    workspaceRuntimeFailure: null,
    consumedToolRounds: 2,
    remainingRuntimeSeconds: 300,
  });
  assert.equal(unsafeWrite.eligible, false);
  assert.equal(unsafeWrite.reason, "non_readonly_tool_failure");
});

test("quorum fault tolerance lets a 4-way parallel DAG complete when 3/4 branches succeed and fails when quorum is missed", async () => {
  assert.deepEqual(recommendedParallelQuorum(4), { join_policy: "quorum", join_quorum: 3 });
  assert.deepEqual(recommendedParallelQuorum(4, { strictAll: hasStrictAllBranchesIntent("请4路并行全部完成且缺一不可") }), { join_policy: "all", join_quorum: null });
  assert.equal(isUpstreamSynthesis({ kind: "agent_task", role: "worker", join_policy: "quorum", depends_on: ["a", "b", "c", "d"], metadata: { execution_purpose: "synthesis", requires_upstream_evidence: true } } as unknown as AgentDagNode), true);
  assert.equal(isUpstreamResultConsumer({ kind: "agent_task", role: "worker", join_policy: "quorum", depends_on: ["a", "b"], metadata: { requires_upstream_evidence: true } }), true);

  resetTestData();
  const { main, worker } = setupFixtureAgents();
  const session = createSession({ title: "Quorum 3 of 4", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "quorum-3-of-4",
    title: "4-city research with quorum 3",
    objective: "Research 4 cities in parallel and synthesize when at least 3 succeed",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const b1 = addAgentDagTask({ dag, name: "Beijing", objective: "Research Beijing", binding: worker, idempotencyKey: "q-b1" }).node;
  const b2 = addAgentDagTask({ dag, name: "Shanghai", objective: "Research Shanghai", binding: worker, idempotencyKey: "q-b2" }).node;
  const b3 = addAgentDagTask({ dag, name: "Shenzhen", objective: "Research Shenzhen", binding: worker, idempotencyKey: "q-b3" }).node;
  const b4 = addAgentDagTask({ dag, name: "Guangzhou", objective: "Research Guangzhou", binding: worker, idempotencyKey: "q-b4" }).node;
  const synth = addAgentDagTask({
    dag,
    name: "Synthesize",
    objective: "Synthesize completed cities",
    binding: worker,
    dependsOn: [b1.node_id, b2.node_id, b3.node_id, b4.node_id],
    joinPolicy: "quorum",
    joinQuorum: 3,
    idempotencyKey: "q-synth",
  }).node;

  let synthPrompt = "";
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const promptText = input.content || "";
      if (promptText.includes("Research Guangzhou")) {
        throw Object.assign(new Error("Simulated timeout for Guangzhou"), { code: "agent_task_timeout" });
      }
      if (promptText.includes("Synthesize completed cities")) {
        synthPrompt = promptText;
      }
      return {
        session: child,
        assistantMessage: createSessionMessage({
          session_id: child.session_id,
          role: "orchestrator",
          kind: "text",
          content: { text: `Completed: ${child.title}` },
        }),
      };
    },
  });

  const finished = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(finished.status, "completed");
  const finalDag = getAgentDag("default", dag.dag_id)!;
  assert.equal(finalDag.nodes.find((n) => n.node_id === synth.node_id)?.status, "completed");
  assert.equal(finalDag.nodes.find((n) => n.node_id === b4.node_id)?.status, "failed");
  assert.equal(isQuorumAbsorbedFailure(finalDag, finalDag.nodes.find((n) => n.node_id === b4.node_id)!), true);
  assert.match(synthPrompt, /Partial-quorum join coverage \(3\/4/u);
  assert.match(synthPrompt, /Guangzhou/u);
  assert.ok(finalDag.budget_usage.estimated_cost_usd > 0, "DeepSeek built-in pricing should compute real USD cost");
  assert.equal(finalDag.budget_usage.cost_status, "complete");
  assert.ok(buildQuorumCoverageSummary(finalDag, finalDag.nodes.find((n) => n.node_id === synth.node_id)!)?.partial_coverage);
  assert.match(quorumCoveragePrompt(finalDag, finalDag.nodes.find((n) => n.node_id === synth.node_id)!), /Guangzhou/u);

  // Verify extracted validation/retry-plan re-exports remain intact.
  assert.equal(typeof assertAgentDagGraphAcyclic, "function");
  assert.equal(typeof getAgentDagRetryPlan, "function");
  assert.equal(DEFAULT_AGENT_TEAM_POLICY.max_concurrency, 3);
});

test("quorum join still marks the DAG failed when fewer than quorum branches succeed", async () => {
  resetTestData();
  const { main, worker } = setupFixtureAgents();
  const session = createSession({ title: "Quorum miss", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "quorum-miss",
    title: "4-city research missing quorum",
    objective: "Require at least 3 of 4",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const b1 = addAgentDagTask({ dag, name: "City 1", objective: "Research City 1", binding: worker, idempotencyKey: "qm-1" }).node;
  const b2 = addAgentDagTask({ dag, name: "City 2", objective: "Research City 2", binding: worker, idempotencyKey: "qm-2" }).node;
  const b3 = addAgentDagTask({ dag, name: "City 3", objective: "Research City 3", binding: worker, idempotencyKey: "qm-3" }).node;
  const b4 = addAgentDagTask({ dag, name: "City 4", objective: "Research City 4", binding: worker, idempotencyKey: "qm-4" }).node;
  const synth = addAgentDagTask({
    dag,
    name: "Synthesize",
    objective: "Synthesize cities",
    binding: worker,
    dependsOn: [b1.node_id, b2.node_id, b3.node_id, b4.node_id],
    joinPolicy: "quorum",
    joinQuorum: 3,
    idempotencyKey: "qm-synth",
  }).node;

  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const promptText = input.content || "";
      if (promptText.includes("Research City 3") || promptText.includes("Research City 4")) {
        throw Object.assign(new Error("Simulated failure"), { code: "agent_task_timeout" });
      }
      return {
        session: child,
        assistantMessage: createSessionMessage({
          session_id: child.session_id,
          role: "orchestrator",
          kind: "text",
          content: { text: "Done" },
        }),
      };
    },
  });

  const finished = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(finished.status, "failed");
  const finalDag = getAgentDag("default", dag.dag_id)!;
  assert.equal(finalDag.nodes.find((n) => n.node_id === synth.node_id)?.status, "skipped");
});
