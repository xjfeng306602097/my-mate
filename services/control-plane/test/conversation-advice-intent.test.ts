import assert from "node:assert/strict";
import test from "node:test";
import { hasAffirmativeWorkflowRequest, isAdviceOnlyRequest } from "../src/conversation-advice-intent.js";
import { detectConversationFileDeliverableIntent } from "../src/conversation-file-deliverable-intent.js";
import { evaluateOrchestrationPolicy } from "../src/orchestration-policy.js";
import type { MissionSpecContract } from "../src/types.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionDagProposals } from "../src/dag-proposal-store.js";
import { resetTestRoot } from "./helpers.js";

test("explanations and negated file creation are not execution requests", () => {
  for (const text of [
    "Explain how to add a search box to a product page. Give advice only; no files or commands.",
    "我偏好技术答复用中文，开头先说结论，再给两个操作步骤。用电梯按钮的例子解释一下幂等性。",
    "解释如何修改这个文件，只给建议，不生成文件。", "Explain how to create a workflow with approval gates.",
    "给客户的报告里，我习惯让数字带上原始出处链接，先结论后要点。请给一条简短写作建议，不要创建文件或工作流。",
  ]) {
    assert.equal(isAdviceOnlyRequest(text), true, text);
    assert.equal(detectConversationFileDeliverableIntent(text), null, text);
    const generated = { title: "Generated task", objective: "reviewer acceptance workflow", sourceBrief: text } as MissionSpecContract;
    const decision = evaluateOrchestrationPolicy({ missionSpec: generated, userText: text });
    assert.equal(decision.requires_dag, false, text);
    assert.equal(decision.approval_required, false, text);
    assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText: text }).requires_dag, false, "the first turn is classified before a mission spec exists");
  }
});

test("a model cannot create a review proposal for an explanatory request despite a stale orchestration signal", async () => {
  resetTestRoot();
  const text = "用电梯按钮的例子解释一下幂等性。";
  const session = createSession({ initial_message: text });
  session.metadata.orchestration_decision = { requires_dag: true, mode: "dynamic" };
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
  const result = await executeConversationTool({ session, call: { id: "unwanted-plan", name: "dag_propose", arguments: {
    title: "Explain idempotency", objective: text, idempotency_key: "unwanted-plan", nodes: [{ node_id: "explain", name: "Explain", kind: "agent_task", objective: text, depends_on: [] }],
  } } });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "advice_only_request");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
});

test("affirmative edits, implementation and selected Workflows retain execution capability", () => {
  for (const text of ["Explain the trade-offs, then create report.md.", "先解释方案，然后修改 app.ts。", "请创建一个工作流来解释幂等性。", "Create a workflow to explain idempotency.", "请给一条简短写作建议，然后创建 report.md。", "生成一份建议报告.pdf。"])
    assert.equal(isAdviceOnlyRequest(text), false, text);
  assert.equal(hasAffirmativeWorkflowRequest("请创建一个工作流来解释幂等性。"), true);
  assert.equal(hasAffirmativeWorkflowRequest("Explain how to create a workflow."), false);
  assert.equal(evaluateOrchestrationPolicy({ missionSpec: null,
    userText: "Research this from two independent perspectives in parallel and compare the findings." }).turn_execution_shape, "delegated");
  assert.equal(evaluateOrchestrationPolicy({ missionSpec: null, userText: "Explain idempotency.", selectedTemplateId: "user-selected" }).requires_dag, true);
});
