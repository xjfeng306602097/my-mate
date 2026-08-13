import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOrchestrationPolicy } from "../src/orchestration-policy.js";

test("Orchestration Policy keeps a focused request on the direct Conversation path", () => {
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: "What is the current system date?" });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.approval_required, false);
  assert.equal(decision.policy_version, "orchestration-policy-v1");
  assert.deepEqual(decision.evidence?.signals, []);
});

test("Orchestration Policy records deterministic evidence for a dynamic multi-Agent DAG", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create a multi-agent DAG: run two research workers in parallel, then have an independent reviewer verify the report.",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.approval_required, true);
  assert.ok(decision.evidence?.signals.includes("explicit_orchestration_request"));
  assert.ok(decision.evidence?.signals.includes("parallel_or_multi_role"));
  assert.ok(decision.evidence?.signals.includes("review_or_human_gate"));
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 40);
});

test("Orchestration Policy selects a durable DAG from complexity signals in Auto mode", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run research, implementation, and tests in parallel with checkpoints and independent review.",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 40);
  assert.equal(decision.approval_required, true);
});

test("Orchestration Policy keeps temporary multi-Agent delegation on the non-durable path", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run multiple agents in parallel to research and test the change.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
  assert.ok(decision.evidence?.signals.includes("parallel_or_multi_role"));
});

test("Orchestration Policy requires one durable DAG for a counted parallel-Agent request", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "\u5e2e\u6211\u505a\u4e2a\u5e02\u573a\u8c03\u7814\uff0c\u5e76\u884c\u5f003\u4e2aagent\u540c\u65f6\u8c03\u7814\u56fd\u5185\u5916\u4e0d\u540c\u7684\u513f\u7ae5\u7ed8\u672capp",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("explicit_parallel_agent_count"));
});

test("Orchestration Policy records a parallel join contract for counted Agents followed by synthesis", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run 3 agents in parallel, wait for all results, then synthesize a comparison report.",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("explicit_parallel_agent_count"));
  assert.ok(decision.evidence?.signals.includes("parallel_join_or_synthesis"));
});

test("Orchestration Policy keeps an explicitly declined complex workflow on the direct path", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Run research, implementation, and tests in parallel, but do not create a DAG or workflow.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.ok(decision.evidence?.signals.includes("orchestration_declined"));
});

test("Orchestration Policy ignores a negated DAG mention in a simple task", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "Create a small note, but do not create a DAG or delegate to agents.",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
});

test("Orchestration Policy ignores a Chinese negated DAG mention", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "在当前仓库创建一个文本文件，不要创建 DAG，也不要委派子 Agent。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
});

test("Orchestration Policy gives explicit template and manual choices precedence", () => {
  const template = evaluateOrchestrationPolicy({ missionSpec: null, userText: "Prepare a report", selectedTemplateId: "research-report" });
  assert.equal(template.mode, "template");
  assert.equal(template.evidence?.matched_template_id, "research-report");
  const manual = evaluateOrchestrationPolicy({ missionSpec: null, userText: "Prepare a report", forcedMode: "manual" });
  assert.equal(manual.mode, "manual");
  assert.ok(manual.evidence?.signals.includes("manual_graph_submitted"));
});
