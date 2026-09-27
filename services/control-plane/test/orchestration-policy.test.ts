import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOrchestrationPolicy } from "../src/orchestration-policy.js";
import { parseParallelJoinIntent } from "../src/dag-intent-topology.js";
import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";

test("unrelated negative clauses do not suppress a requested workflow", () => {
  for (const userText of [
    "不需要脚本。请通过 dag_propose 创建可审批提案，暂不执行。",
    "不要联网，请自主创建工作流并等待审批。",
    "Do not browse the web. Create a reviewable workflow and wait for confirmation.",
    "Avoid scripts; create a DAG proposal for approval.",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.requires_dag, true, userText);
    assert.ok(!decision.evidence?.signals.includes("orchestration_declined"), userText);
  }
});

test("Orchestration Policy keeps a focused request on the direct Conversation path", () => {
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: "What is the current system date?" });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.approval_required, false);
  assert.equal(decision.policy_version, "orchestration-policy-v1");
  assert.deepEqual(decision.evidence?.signals, []);
});

test("Orchestration Policy does not treat a product's existing workflow as a request to run a DAG", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "我想做绘本+语音+伴读这个垂类，目前已经通过我的工作流实现了大部分能力，你可以看 c:/project/story。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("explicit_orchestration_request"), false);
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

test("Orchestration Policy turns independent branch synthesis into a reviewable DAG Proposal", () => {
  const userText = "Research this workspace with two independent branches and synthesize the results. Create a reviewable execution proposal and wait for my confirmation before running it.";
  const topology = parseParallelJoinIntent(userText);
  const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
  assert.deepEqual(topology, { required: true, parallel_agent_count: 2, fan_out_kind: "independent_branches" });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.equal(decision.approval_required, true);
  assert.ok(decision.evidence?.signals.includes("independent_branch_join"));
  assert.ok(decision.evidence?.signals.includes("proposal_confirmation_gate"));
  const projection = projectConversationCapabilities({
    message: userText,
    mode: decision.turn_execution_shape || "direct",
    requiresDag: decision.requires_dag,
  });
  assert.equal(projection.profile, "orchestration");
  assert.equal(projection.allowed_tool_names, null);
});

test("Orchestration Policy recognizes the Chinese independent branch and confirmation form", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请将调研拆成两个独立分支，汇总结果后生成可审阅方案，等待我确认后再执行。",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("independent_branch_join"));
  assert.ok(decision.evidence?.signals.includes("proposal_confirmation_gate"));
});

test("Orchestration Policy keeps comparison, a single branch, and discussion-only requests direct", () => {
  for (const userText of [
    "Compare two approaches and summarize the tradeoffs.",
    "Research one independent branch and synthesize its findings.",
    "Do not create or run anything; just discuss how two independent branches could be synthesized.",
    "只讨论两个独立分支如何汇总，不执行也不创建方案。",
  ]) {
    const decision = evaluateOrchestrationPolicy({ missionSpec: null, userText });
    assert.equal(decision.mode, "direct", userText);
    assert.equal(decision.requires_dag, false, userText);
  }
});

test("Orchestration Policy recognizes counted Agents assigned separately without the word parallel", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "帮我开启3个agent，分别是deepseek v4 flash、gpt、glm-5.3-flash，拉起来3个agent分别调研儿童类书本app的优劣点。",
  });
  assert.equal(decision.mode, "dynamic");
  assert.equal(decision.requires_dag, true);
  assert.ok(decision.evidence?.signals.includes("counted_agent_assignment"));
  assert.ok((decision.evidence?.scores.dynamic || 0) >= 50);
});

test("Orchestration Policy does not infer fan-out from a negated counted-Agent request", () => {
  const decision = evaluateOrchestrationPolicy({
    missionSpec: null,
    userText: "请直接回答问题，不要开启3个agent分别调研，也不要创建DAG。",
  });
  assert.equal(decision.mode, "direct");
  assert.equal(decision.requires_dag, false);
  assert.equal(decision.evidence?.signals.includes("counted_agent_assignment"), false);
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
