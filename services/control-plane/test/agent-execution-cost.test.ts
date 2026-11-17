import assert from "node:assert/strict";
import test from "node:test";
import type { AgentBindingSnapshot, AgentDagNode, AgentRunRecord } from "../src/types.js";
import { approximateTokenCount, compareExecutionCosts, estimateDagCost, executionCostCalibrationProfile, historicalExecutionUsageSamples } from "../src/agent-execution-cost.js";

const binding = {
  schema_version: 2,
  binding_id: "binding:test",
  binding_mode: "pinned",
  agent_id: "worker",
  agent_version: 1,
  agent_name: "Worker",
  agent_role: "worker",
  provider_id: "provider",
  provider_connection_id: "connection",
  connection_revision: "revision-1",
  model_deployment_id: "deployment",
  model: "model",
  system_prompt: "",
  tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 },
  skill_policy: { allowed_skills: [], locked_skills: [] },
  memory_policy: {},
  context_policy: {},
  runtime_policy: {},
  workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  autonomy_ceiling: "assisted",
  artifact_policy: {},
  delivery_policy: {},
  snapshot_digest: "digest",
  created_at: new Date(0).toISOString(),
} as unknown as AgentBindingSnapshot;

function node(id: string, dependsOn: string[] = [], finalAggregate = false): AgentDagNode {
  return {
    node_id: id,
    name: id,
    task_id: `task:${id}`,
    binding_snapshot: binding,
    role: finalAggregate ? "orchestrator" : "worker",
    kind: "agent_task",
    depends_on: dependsOn,
    join_policy: "all",
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    loop: null,
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    status: "queued",
    reviewer_node_id: null,
    metadata: {
      execution_purpose: finalAggregate ? "synthesis" : "work",
      final_aggregate: finalAggregate,
    },
    objective: `Complete ${id}.`,
  };
}

test("checkpoint calibration includes retries once and labels the range as heuristic", () => {
  const worker = node("worker");
  worker.retry_policy.max_attempts = 3;
  const dag = { objective: "Research.", nodes: [worker, node("final", ["worker"], true)], orchestrator_binding: binding };
  const samples = [{ provider_connection_id: binding.provider_connection_id, model: binding.model,
    phase: "work" as const, task_type: "work", task_input_tokens: 128, input_tokens: 3000, output_tokens: 500, includes_retries: true }];
  const calibrated = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(calibrated.breakdown.retry.total_tokens, 0);
  assert.equal(calibrated.breakdown.node_execution.total_tokens, 3500);
  assert.equal(calibrated.calibration?.sample_count, 1);
  assert.equal(calibrated.calibration?.method, "route_phase_median");
  assert.equal(calibrated.confidence_interval.method, "heuristic_scenario_range");
  assert.equal(calibrated.confidence, "low");
  assert.equal(calibrated.estimated_cost_usd, null);
  const invalid = estimateDagCost(dag, undefined, { historical_usage_samples: [{ ...samples[0]!, input_tokens: NaN }] });
  assert.equal(invalid.calibration?.sample_count, 0);
});

test("cost estimates retain token visibility when pricing is unavailable", () => {
  const estimate = estimateDagCost({
    objective: "Research and summarize the topic.",
    nodes: [node("worker")],
    orchestrator_binding: binding,
  });

  assert.equal(estimate.cost_status, "partial");
  assert.equal(estimate.estimated_cost_usd, null);
  assert.ok(estimate.total_tokens > 0);
  assert.equal(estimate.parallelism_benefit_score, 0);
  assert.match(estimate.rationale[0] || "", /direct execution/i);
});

test("single-line work recommends direct execution", () => {
  const comparison = compareExecutionCosts({
    objective: "Implement a focused change.",
    binding,
    dag: {
      objective: "Implement a focused change.",
      nodes: [node("worker")],
      orchestrator_binding: binding,
    },
  });

  assert.equal(comparison.recommended_shape, "direct");
  assert.ok(comparison.downgrade_reason);
  assert.ok(comparison.durable_dag.total_tokens > comparison.direct.total_tokens);
});

test("independent branches preserve durable DAG recommendation", () => {
  const comparison = compareExecutionCosts({
    objective: "Compare independent research streams.",
    binding,
    dag: {
      objective: "Compare independent research streams.",
      nodes: [node("research-a"), node("research-b"), node("synthesis", ["research-a", "research-b"], true)],
      orchestrator_binding: binding,
    },
  });

  assert.equal(comparison.durable_dag.parallelism_benefit_score, 50);
  assert.equal(comparison.recommended_shape, "durable_dag");
});

test("cost comparison keeps the recommendation and all execution shapes auditable", () => {
  const comparison = compareExecutionCosts({
    objective: "Split independent research and synthesize one report.",
    binding,
    dag: {
      objective: "Split independent research and synthesize one report.",
      nodes: [node("research-a"), node("research-b"), node("synthesis", ["research-a", "research-b"], true)],
      orchestrator_binding: binding,
    },
  });

  assert.deepEqual(Object.keys(comparison).sort(), ["delegated", "direct", "downgrade_reason", "durable_dag", "recommended_shape"]);
  assert.equal(comparison.direct.shape, "direct");
  assert.equal(comparison.delegated.shape, "delegated");
  assert.equal(comparison.durable_dag.shape, "durable_dag");
  assert.ok(comparison.durable_dag.total_tokens >= comparison.direct.total_tokens);
});

test("cost history uses reported receipts from the same frozen route only", () => {
  const dag = { objective: "Research and synthesize.", nodes: [node("worker"), node("synthesis", ["worker"], true)], orchestrator_binding: binding };
  const receipt = (model: string, inputTokens: number, phase?: string, accounting = "reported") => ({
    status: "completed", finished_at: new Date().toISOString(),
    binding_snapshot: { ...binding, model },
    metadata: { orchestration_phase: phase, cost_calibration: { task_type: phase === "reduce" ? "synthesis" : "work", input_tokens: 128 }, usage_summary: {
      input_tokens: inputTokens, output_tokens: 100, total_tokens: inputTokens + 100,
      input_token_accounting: accounting, output_token_accounting: "reported",
    } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([
    receipt("model", 1_000), receipt("model", 400, "reduce"),
    receipt("other-model", 90_000), receipt("model", 80_000, undefined, "estimated"),
  ], dag);
  assert.equal(samples.length, 2);
  assert.deepEqual(samples.map((sample) => sample.input_tokens).sort((left, right) => left! - right!), [400, 1_000]);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.confidence, "low", "two receipts do not justify medium confidence");
  assert.ok(estimate.estimation_sources.includes("historical usage samples"));
  assert.ok(estimate.breakdown.node_execution.input_tokens >= 1_000);
  assert.ok(estimate.breakdown.aggregation.input_tokens < 2_000, "one reducer receipt must not be multiplied by node count");
  assert.equal(estimate.breakdown.context_handoff.total_tokens, 0, "reported node input already includes dependency context");
  assert.equal(estimate.breakdown.tool_calls.total_tokens, 0, "reported node input already includes tool protocol");
  assert.equal(estimate.total_tokens, Object.values(estimate.breakdown).filter((value) => typeof value === "object").reduce((sum, value) => sum + value.total_tokens, 0));
});

test("direct estimates use direct receipts and include tool cost only without receipts", () => {
  const dag = { objective: "Implement a focused change.", nodes: [node("worker")], orchestrator_binding: binding };
  const run = (kind: AgentRunRecord["kind"], inputTokens: number) => ({
    kind, status: "completed", finished_at: new Date().toISOString(), binding_snapshot: binding,
    metadata: { cost_calibration: { task_type: kind === "conversation" ? "direct" : "work", input_tokens: 128 },
      usage_summary: { input_tokens: inputTokens, output_tokens: 200, total_tokens: inputTokens + 200, input_token_accounting: "reported", output_token_accounting: "reported" } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([run("conversation", 2_000), run("delegation", 9_000)], dag);
  assert.deepEqual(samples.map((sample) => sample.phase).sort(), ["direct", "work"]);
  const comparison = compareExecutionCosts({ objective: dag.objective, binding, dag, historical_usage_samples: samples });
  assert.equal(comparison.direct.total_tokens, 2_200);
  assert.equal(comparison.direct.breakdown.tool_calls.total_tokens, 0);
  assert.equal(comparison.durable_dag.breakdown.node_execution.total_tokens, 9_200);
  const noHistory = compareExecutionCosts({ objective: dag.objective, binding, dag });
  assert.equal(noHistory.direct.total_tokens, noHistory.direct.breakdown.node_execution.total_tokens + noHistory.direct.breakdown.tool_calls.total_tokens);
});

test("recovered checkpoint receipts contribute one latest sample rather than false confidence", () => {
  const dag = { objective: "Research.", nodes: [node("worker")], orchestrator_binding: binding };
  const runs = [1, 2, 3].map((attempt) => ({
    workspace_id: "workspace", session_id: "recovered-session", kind: "delegation",
    status: "completed", finished_at: `2026-10-04T00:00:0${attempt}.000Z`, binding_snapshot: binding,
    metadata: { cost_calibration: { task_type: "work", input_tokens: 128 }, usage_summary: { source: "session_checkpoint_aggregate", input_tokens: attempt * 1_000,
      output_tokens: 100, total_tokens: attempt * 1_000 + 100, input_token_accounting: "reported", output_token_accounting: "reported" } },
  })) as unknown as AgentRunRecord[];
  const samples = historicalExecutionUsageSamples(runs, dag);
  assert.equal(samples.length, 1);
  assert.equal(samples[0]?.input_tokens, 3_000);
  assert.equal(estimateDagCost(dag, undefined, { historical_usage_samples: samples }).confidence, "low");
  assert.equal(runs[0]?.finished_at, "2026-10-04T00:00:01.000Z");
});

test("DAGs without a final node estimate one Main delivery turn using its real receipts", () => {
  const dag = { objective: "Compare findings.", nodes: [node("first"), node("second")], orchestrator_binding: binding };
  const samples = [{ provider_connection_id: binding.provider_connection_id, model: binding.model,
    phase: "reduce" as const, task_type: "synthesis", task_input_tokens: 128, input_tokens: 3_000, output_tokens: 400 }];
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.agent_runs, 3);
  assert.equal(estimate.breakdown.aggregation.total_tokens, 3_400);
  assert.ok(estimate.estimation_sources.includes("historical usage samples"));
  assert.equal(estimate.confidence, "low");
  const explicit = estimateDagCost({ ...dag, nodes: [...dag.nodes, node("final", ["first", "second"], true)] },
    undefined, { historical_usage_samples: samples });
  assert.equal(explicit.agent_runs, 3);
  assert.equal(explicit.breakdown.aggregation.total_tokens, 3_400);
});

test("frozen route calibration rejects changed revisions and deployments", () => {
  const dag = { objective: "Research.", nodes: [node("worker")], orchestrator_binding: binding };
  const receipt = (route: AgentBindingSnapshot) => ({
    status: "completed", finished_at: "2026-10-04T00:00:00.000Z", binding_snapshot: route,
    metadata: { cost_calibration: { task_type: "work", input_tokens: 128 },
      usage_summary: { input_tokens: 1_000, output_tokens: 100, input_token_accounting: "reported", output_token_accounting: "reported" } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([
    receipt(binding),
    receipt({ ...binding, connection_revision: "old-revision" }),
    receipt({ ...binding, model_deployment_id: "other-deployment" }),
  ], dag);
  assert.equal(samples.length, 1);
  const changed = estimateDagCost({ ...dag, nodes: [{ ...node("worker"), binding_snapshot: { ...binding, connection_revision: "new-revision" } }] },
    undefined, { historical_usage_samples: samples });
  assert.equal(changed.calibration?.sample_count, 0);
  assert.equal(changed.calibration?.method, "contract_heuristic");
});

test("Main delivery does not borrow outputs from an unmatched route", () => {
  const dag = { objective: "Research.", nodes: [node("worker")], orchestrator_binding: binding };
  const baseline = estimateDagCost(dag);
  const polluted = estimateDagCost(dag, undefined, { historical_usage_samples: [
    { provider_connection_id: "other-route", model: "other-model", phase: "work", task_type: "work", task_input_tokens: 128, input_tokens: 90_000, output_tokens: 777_777 },
    { provider_connection_id: "other-route", model: "other-model", phase: "reduce", task_type: "synthesis", task_input_tokens: 128, input_tokens: 80_000, output_tokens: 666_666 },
  ] });
  assert.deepEqual(polluted, baseline);
});

test("synthesis contracts use reducer receipts without assuming that Main delivery can be removed", () => {
  const synthesis = node("synthesis", ["worker"]);
  synthesis.metadata = { execution_purpose: "synthesis" };
  const estimate = estimateDagCost({ objective: "Research.", nodes: [node("worker"), synthesis], orchestrator_binding: binding },
    undefined, { historical_usage_samples: [
      { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "work", task_type: "work", task_input_tokens: 128, input_tokens: 1_000, output_tokens: 100 },
      { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "reduce", task_type: "synthesis", task_input_tokens: 128, input_tokens: 3_000, output_tokens: 400 },
    ] });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 1_100);
  assert.equal(estimate.breakdown.aggregation.total_tokens, 6_800);
  assert.equal(estimate.agent_runs, 3);
  assert.equal(estimate.total_tokens, 7_900);
});

test("cumulative retry receipts are not mixed with single-attempt receipts or multiplied again", () => {
  const worker = node("worker");
  worker.retry_policy.max_attempts = 3;
  const estimate = estimateDagCost({ objective: "Research.", nodes: [worker, node("final", ["worker"], true)], orchestrator_binding: binding },
    undefined, { historical_usage_samples: [
      { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "work", task_type: "work", task_input_tokens: 128, input_tokens: 3_000, output_tokens: 300, includes_retries: true },
      { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "work", task_type: "work", task_input_tokens: 128, input_tokens: 1_000, output_tokens: 100 },
    ] });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 3_300);
  assert.equal(estimate.breakdown.retry.total_tokens, 0);
  assert.equal(estimate.breakdown.node_execution.total_tokens + estimate.breakdown.retry.total_tokens, 3_300);
  assert.equal(estimate.calibration?.sample_count, 1);
  assert.equal(estimate.confidence, "low");
});

test("single-attempt receipts still reserve the configured retry budget", () => {
  const worker = node("worker");
  worker.retry_policy.max_attempts = 3;
  const estimate = estimateDagCost({ objective: "Research.", nodes: [worker, node("final", ["worker"], true)], orchestrator_binding: binding },
    undefined, { historical_usage_samples: [
      { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "work", task_type: "work", task_input_tokens: 128, input_tokens: 1_000, output_tokens: 100 },
    ] });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 1_100);
  assert.equal(estimate.breakdown.retry.total_tokens, 2_200);
});

test("an unpriced frozen route keeps the complete estimate unknown, not free", () => {
  const estimate = estimateDagCost({ objective: "Research.", nodes: [node("priced"),
    { ...node("unpriced"), binding_snapshot: { ...binding, model: "unpriced" } }, node("final", ["priced", "unpriced"], true)], orchestrator_binding: binding },
    { catalog_id: "fixture", catalog_version: "1", entries: [{ provider: binding.provider_id, model: binding.model,
      currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2" }] });
  assert.equal(estimate.estimated_cost_usd, null);
  assert.equal(estimate.cost_status, "partial");
  assert.equal(estimate.confidence_interval.lower_cost_usd, null);
  assert.equal(estimate.confidence_interval.upper_cost_usd, null);
});

test("reported receipts calibrate only the same task type and original task-input size", () => {
  const research = node("research");
  research.metadata.task_type = "research";
  const coding = node("coding");
  coding.metadata.task_type = "coding";
  const largeResearch = { ...research, state_input: { source: "large input".repeat(10_000) } };
  const final = node("final", [research.node_id], true);
  const dag = { objective: "Research.", nodes: [research, final], orchestrator_binding: binding };
  const receipt = (task: AgentDagNode, inputTokens: number, outputTokens: number) => ({
    kind: "delegation", status: "completed", finished_at: "2026-10-04T00:00:00.000Z", binding_snapshot: binding,
    metadata: { execution_purpose: task.metadata.execution_purpose,
      cost_calibration: executionCostCalibrationProfile({ node: task }),
      usage_summary: { input_tokens: inputTokens, output_tokens: outputTokens, input_token_accounting: "reported", output_token_accounting: "reported" } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([1, 2, 3].flatMap(() => [
    receipt(research, 1_000, 100), receipt(coding, 90_000, 9_000), receipt(largeResearch, 100_000, 10_000), receipt(final, 3_000, 400),
  ]), dag);
  assert.equal(samples.length, 12);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 1_100);
  assert.equal(estimate.breakdown.aggregation.total_tokens, 3_400);
  assert.equal(estimate.calibration?.sample_count, 6);
  assert.equal(estimate.calibration?.stratification, "task_type_input_size");
  assert.equal(estimate.calibration?.fallback_reason, null);
  assert.equal(estimate.confidence, "medium");
});

test("missing task-profile evidence falls back rather than treating cumulative input as task size", () => {
  const dag = { objective: "Research.", nodes: [node("worker"), node("final", ["worker"], true)], orchestrator_binding: binding };
  const sample = { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "work" as const,
    input_tokens: 1_000, output_tokens: 100, includes_retries: true };
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: [
    sample, { ...sample, task_type: "work" }, { ...sample, task_input_tokens: 128 },
    { ...sample, task_type: "work", task_input_tokens: NaN }, { ...sample, task_type: "work", task_input_tokens: -1 },
  ] });
  assert.deepEqual(estimate, estimateDagCost(dag));
  assert.equal(estimate.calibration?.method, "contract_heuristic");
  assert.equal(estimate.calibration?.sample_count, 0);
  assert.match(estimate.calibration?.fallback_reason || "", /task type and task-input size bucket/);
  assert.ok(estimate.estimation_sources.includes(estimate.calibration!.fallback_reason!));
});

test("direct execution uses the same task-type and input-size strata", () => {
  const sample = { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "direct" as const,
    task_type: "research", task_input_tokens: 128, input_tokens: 1_000, output_tokens: 100 };
  const comparison = compareExecutionCosts({ objective: "Research.", binding, task_type: "research", historical_usage_samples: [
    sample, { ...sample, task_type: "coding", input_tokens: 90_000 }, { ...sample, task_input_tokens: 20_000, input_tokens: 100_000 },
  ] });
  assert.equal(comparison.direct.total_tokens, 1_100);
  assert.equal(comparison.direct.calibration?.sample_count, 1);
  assert.equal(comparison.direct.calibration?.fallback_reason, null);
});

test("input-size bucket boundaries do not mix adjacent strata", () => {
  for (const inputTokens of [4_096, 16_384]) {
    const sample = { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "direct" as const,
      task_type: "direct", task_input_tokens: inputTokens, input_tokens: 1_000, output_tokens: 100 };
    const comparison = compareExecutionCosts({ objective: "x".repeat(inputTokens * 4), binding, historical_usage_samples: [
      sample, { ...sample, task_input_tokens: inputTokens + 1, input_tokens: 90_000 },
    ] });
    assert.equal(comparison.direct.total_tokens, 1_100);
    assert.equal(comparison.direct.calibration?.sample_count, 1);
  }
});

test("exported profiles share the node, direct, coordination and Main delivery estimation basis", () => {
  const worker = node("worker");
  worker.metadata.task_type = " research ";
  const dag = { objective: "Research.", nodes: [worker], orchestrator_binding: binding };
  const nodeProfile = executionCostCalibrationProfile({ node: worker });
  assert.deepEqual(nodeProfile, { task_type: "research", input_tokens: approximateTokenCount({
    objective: worker.objective, state_input: worker.state_input, context: worker.metadata,
  }) });
  const estimate = estimateDagCost(dag);
  assert.equal(estimate.breakdown.node_execution.input_tokens, nodeProfile.input_tokens);
  assert.deepEqual(executionCostCalibrationProfile({ phase: "coordinate" }), { task_type: "coordinate", input_tokens: 512 });
  const reduceProfile = executionCostCalibrationProfile({ phase: "reduce", dag });
  assert.deepEqual(reduceProfile, { task_type: "synthesis", input_tokens: approximateTokenCount(dag.objective) + 256 });
  assert.equal(estimate.breakdown.aggregation.input_tokens, reduceProfile.input_tokens);
  assert.deepEqual(executionCostCalibrationProfile({ phase: "direct", objective: "12345", task_type: " coding " }),
    { task_type: "coding", input_tokens: 2 });
  assert.deepEqual(executionCostCalibrationProfile({ phase: "direct", objective: "12345" }), { task_type: "direct", input_tokens: 2 });
});

test("persisted Main profiles feed coordinate, reduce and direct reported receipts back into calibration", () => {
  const worker = node("worker");
  worker.metadata.coordination_required = true;
  const dag = { objective: "Research.", nodes: [worker], orchestrator_binding: binding };
  const receipt = (phase: "coordinate" | "reduce" | "direct", inputTokens: number) => ({
    kind: phase === "direct" ? "conversation" : "delegation", status: "completed", finished_at: "2026-10-04T00:00:00.000Z",
    binding_snapshot: binding, metadata: {
      ...(phase === "direct" ? {} : { orchestration_phase: phase }),
      cost_calibration: phase === "reduce" ? executionCostCalibrationProfile({ phase, dag })
        : phase === "direct" ? executionCostCalibrationProfile({ phase, objective: dag.objective }) : executionCostCalibrationProfile({ phase }),
      usage_summary: { input_tokens: inputTokens, output_tokens: 100, input_token_accounting: "reported", output_token_accounting: "reported" },
    },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([receipt("coordinate", 700), receipt("reduce", 3_000), receipt("direct", 1_000)], dag);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.breakdown.coordination.total_tokens, 800);
  assert.equal(estimate.breakdown.aggregation.total_tokens, 3_100);
  assert.equal(estimate.calibration?.sample_count, 2);
  assert.equal(compareExecutionCosts({ objective: dag.objective, binding, historical_usage_samples: samples }).direct.total_tokens, 1_100);
});

test("reported input with estimated, mixed or unavailable output cannot calibrate historical costs", () => {
  const worker = node("worker");
  const dag = { objective: "Research.", nodes: [worker, node("final", ["worker"], true)], orchestrator_binding: binding };
  const receipt = (inputTokens: number, outputTokens: number, accounting?: string) => ({
    kind: "delegation", status: "completed", finished_at: "2026-10-04T00:00:00.000Z", binding_snapshot: binding,
    metadata: { cost_calibration: executionCostCalibrationProfile({ node: worker }), usage_summary: {
      input_tokens: inputTokens, output_tokens: outputTokens, input_token_accounting: "reported", output_token_accounting: accounting,
    } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([
    receipt(800, 80, "reported"),
    ...["estimated", "mixed", "unavailable"].map((accounting) => receipt(90_000, 9_000, accounting)),
  ], dag);
  assert.equal(samples.length, 1);
  assert.deepEqual(samples.map((sample) => sample.input_tokens), [800]);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 880);
  assert.equal(estimate.calibration?.sample_count, 1);
  assert.equal(estimate.confidence, "low");
});

test("legacy output provenance is retained in original usage but never trusted for calibration", () => {
  const worker = node("worker");
  const usage = { input_tokens: 12_000, output_tokens: 3_000, input_token_accounting: "reported" };
  const run = { status: "completed", finished_at: "2026-10-19T00:00:00.000Z", binding_snapshot: binding,
    metadata: { cost_calibration: executionCostCalibrationProfile({ node: worker }), usage_summary: usage } } as unknown as AgentRunRecord;
  assert.deepEqual(historicalExecutionUsageSamples([run], { nodes: [worker], orchestrator_binding: binding }), []);
  assert.deepEqual(run.metadata.usage_summary, usage);
});

test("failed and cancelled receipts remain visible without lowering successful task estimates", () => {
  const worker = node("worker");
  const dag = { objective: "Research.", nodes: [worker, node("final", ["worker"], true)], orchestrator_binding: binding };
  const receipt = (status: string, inputTokens: number, outputTokens: number) => ({
    kind: "delegation", status, finished_at: "2026-10-19T00:00:00.000Z", binding_snapshot: binding,
    metadata: { cost_calibration: executionCostCalibrationProfile({ node: worker }), usage_summary: {
      input_tokens: inputTokens, output_tokens: outputTokens, input_token_accounting: "reported", output_token_accounting: "reported",
    } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([
    receipt("completed", 1_000, 100), receipt("failed", 20, 2), receipt("cancelled", 30, 3), receipt("running", 100, 10),
  ], dag);
  assert.equal(samples.length, 3);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 1_100);
  assert.equal(estimate.calibration?.sample_count, 1);
  assert.deepEqual(estimate.calibration?.unsuccessful_samples, { failed: 1, cancelled: 1, input_tokens: 50, output_tokens: 5 });
  const failureOnly = estimateDagCost(dag, undefined, { historical_usage_samples: samples.filter(sample => sample.outcome !== "completed") });
  assert.equal(failureOnly.calibration?.method, "contract_heuristic");
  assert.equal(failureOnly.confidence, "low");
  assert.ok(failureOnly.total_tokens > 55);
});

test("direct failure costs are disclosed only for the matching route and task profile", () => {
  const sample = { provider_connection_id: binding.provider_connection_id, model: binding.model, phase: "direct" as const,
    task_type: "direct", task_input_tokens: 128, input_tokens: 1_000, output_tokens: 100, outcome: "completed" as const };
  const failed = { ...sample, outcome: "failed" as const, input_tokens: 20, output_tokens: 2 };
  const cancelled = { ...failed, outcome: "cancelled" as const, input_tokens: 30, output_tokens: 3 };
  const samples = [sample, failed, cancelled,
    { ...failed, model: "other-model" }, { ...failed, provider_connection_id: "other-connection" },
    { ...failed, task_type: "coding" }, { ...failed, task_input_tokens: 20_000 },
  ];
  const comparison = compareExecutionCosts({ objective: "Research.", binding, historical_usage_samples: samples });
  assert.equal(comparison.direct.total_tokens, 1_100);
  assert.equal(comparison.direct.calibration?.sample_count, 1);
  assert.deepEqual(comparison.direct.calibration?.unsuccessful_samples, { failed: 1, cancelled: 1, input_tokens: 50, output_tokens: 5 });
  const failureOnly = compareExecutionCosts({ objective: "Research.", binding, historical_usage_samples: [failed, cancelled] });
  assert.equal(failureOnly.direct.calibration?.method, "contract_heuristic");
  assert.equal(failureOnly.direct.confidence, "low");
  assert.ok(failureOnly.direct.total_tokens > 55);
});

test("a recovered session contributes its latest cumulative receipt without counting the failed checkpoint twice", () => {
  const worker = node("worker");
  const dag = { objective: "Research.", nodes: [worker], orchestrator_binding: binding };
  const receipt = (status: string, finished: string, inputTokens: number) => ({
    kind: "delegation", workspace_id: "workspace", session_id: "recovered-session", status, finished_at: finished, binding_snapshot: binding,
    metadata: { cost_calibration: executionCostCalibrationProfile({ node: worker }), usage_summary: {
      source: "session_checkpoint_aggregate", input_tokens: inputTokens, output_tokens: 100,
      input_token_accounting: "reported", output_token_accounting: "reported",
    } },
  }) as unknown as AgentRunRecord;
  const samples = historicalExecutionUsageSamples([
    receipt("failed", "2026-10-19T00:00:00.000Z", 500), receipt("completed", "2026-10-19T00:01:00.000Z", 1_500),
  ], dag);
  assert.equal(samples.length, 1);
  assert.equal(samples[0]!.outcome, "completed");
  assert.equal(samples[0]!.input_tokens, 1_500);
  const estimate = estimateDagCost(dag, undefined, { historical_usage_samples: samples });
  assert.equal(estimate.breakdown.node_execution.total_tokens, 1_600);
  assert.equal(estimate.calibration?.unsuccessful_samples, undefined);
});
