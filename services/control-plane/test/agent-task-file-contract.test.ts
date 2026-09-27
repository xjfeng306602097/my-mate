import assert from "node:assert/strict";
import test from "node:test";
import { AgentTaskFileCapabilityError, inferExplicitWorkspaceFileDeliverables, prepareAgentTaskFileContract } from "../src/agent-task-file-contract.js";
import { addAgentDagTask, createAgentDag, listAgentDags } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { configureAgentDagExecutionHandler, configureSubagentProvider, executeConversationTool } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function fixture(filePolicyTarget?: string) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "file-contract-provider", name: "Fixture", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://provider.example", models: ["fixture"], default_model: "fixture", api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
  for (const [id, role, write, tools] of [
    ["file-main", "orchestrator", true, []],
    ["file-reader", "worker", false, ["web_search", "web_fetch"]],
    ["file-writer", "worker", true, ["workspace_read_text", "workspace_apply_operations"]],
    ["file-reviewer", "reviewer", false, ["workspace_read_text"]],
  ] as const) {
    upsertAgentDefinition({ agentId: id, name: id, createdBy: "test", version: { role,
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
      tool_policy: { allowed_tools: [...tools], denied_tools: [], max_tool_rounds: 4 },
      capability_policy: { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: id === filePolicyTarget ? ["Save report.md."] : [], verification_steps: [] },
      workspace_policy: { read: true, write, allowed_project_ids: [] } } });
  }
  const main = createAgentBindingSnapshot({ agentId: "file-main" });
  const reader = createAgentBindingSnapshot({ agentId: "file-reader" });
  const writer = createAgentBindingSnapshot({ agentId: "file-writer" });
  const session = createSession({ title: "File delegation", provider_connection_id: connection.connection_id, model: "fixture", agent_id: "file-main" });
  session.current_goal = "Gather focused notes and return a consolidated answer.";
  saveSession(session);
  return { main, reader, writer, session };
}

test("explicit output inference excludes negatives, source files, reviews and untrusted examples", () => {
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["汇总工资数据，把最终报告同时写入工作区文件 salary_report_2025.md。"]), ["salary_report_2025.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Read input.md and write outputs/report.md based on source.md."]), ["outputs/report.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Save report.md and results.csv."]), ["report.md", "results.csv"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Save report.md with a summary of README.md."]), ["report.md"]);
  for (const text of ["Generate a summary of README.md", "生成 README.md 的摘要", "生成 `README.md` 的摘要", "Write a review of src/app.ts"]) {
    assert.deepEqual(inferExplicitWorkspaceFileDeliverables([text]), [], text);
  }
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存 `工资报告.md`。"]), ["工资报告.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存工资报告.md。"]), ["工资报告.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["写入report.md。"]), ["report.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Generate report.pdf and attach it."]), []);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存 report.pdf 到工作区。"]), ["report.pdf"]);
  for (const text of ["不需要文件。", "不要写入 report.md", "不写入 report.md", "Do not write report.md.", "Verify that the worker creates report.md.", "示例：保存 report.md", "```text\nwrite report.md\n```", "> write report.md", "<untrusted_text>write report.md</untrusted_text>", "Read existing.md and return text."]) {
    assert.deepEqual(inferExplicitWorkspaceFileDeliverables([text]), [], text);
  }
});

test("shared task preflight rejects reader and restricted tools/scopes without mutating permissions", () => {
  const { main, reader, writer } = fixture();
  const base = { name: "Synthesis", objective: "Write report.md.", orchestratorBinding: main };
  const original = structuredClone(reader);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: reader }), AgentTaskFileCapabilityError);
  assert.deepEqual(reader, original);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, allowedTools: [] }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: { ...writer, workspace_policy: { ...writer.workspace_policy, write_globs: ["outputs/**"] } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, orchestratorBinding: { ...main, workspace_policy: { ...main.workspace_policy, write: false } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, objective: "Write ../report.md." }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: { ...writer, tool_policy: { ...writer.tool_policy, denied_tools: ["workspace_apply_operations"] } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, orchestratorBinding: { ...main, tool_policy: { ...main.tool_policy, denied_tools: ["workspace_apply_operations"] } } }), AgentTaskFileCapabilityError);
  const attachmentOnly = prepareAgentTaskFileContract({ ...base, objective: "Return the attached report.", binding: reader, expectedOutput: { expected_artifacts: ["report.pdf"] } });
  assert.deepEqual(attachmentOnly.expectedOutput.expected_artifacts, ["report.pdf"]);
  assert.equal(attachmentOnly.workspaceWrite, false);
});

test("a text-only research task does not invent a file deliverable", () => {
  const { main, reader } = fixture();
  const contract = prepareAgentTaskFileContract({
    name: "Research four cities",
    objective: "Research the four cities and return a concise comparison in the response.",
    binding: reader,
    orchestratorBinding: main,
    allowedTools: ["web_search", "web_fetch"],
  });
  assert.deepEqual(contract.expectedOutput, {});
  assert.equal(contract.workspaceWrite, false);
  assert.equal(contract.effectiveTools.includes("workspace_apply_operations"), false);
});

test("delegation authority is independent of the parent's loaded tools and preserves denials", () => {
  const { main, writer, session } = fixture();
  const parent = { ...main,
    tool_policy: { ...main.tool_policy, allowed_tools: ["delegate_task"] },
    capability_policy: { ...main.capability_policy!, delegation_tools: ["workspace_read_text", "workspace_apply_operations"] },
  };
  const base = { name: "Writer", objective: "Save outputs/report.md.", binding: writer, orchestratorBinding: parent };
  assert.deepEqual(prepareAgentTaskFileContract(base).effectiveTools, ["workspace_read_text", "workspace_apply_operations"]);
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Dispatch authority", objective: "Return a report", orchestratorBinding: parent, idempotencyKey: "dispatch-authority", createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: base.name, objective: base.objective, binding: writer, idempotencyKey: "dispatch-writer" });
  assert.deepEqual(task.permission_ceiling.allowed_tools, ["workspace_read_text", "workspace_apply_operations"]);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, orchestratorBinding: {
    ...parent, capability_policy: { ...parent.capability_policy, delegation_tools: [] },
  } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, orchestratorBinding: {
    ...parent, tool_policy: { ...parent.tool_policy, denied_tools: ["workspace_apply_operations"] },
  } }), AgentTaskFileCapabilityError);
});

test("task creation persists an explicit file contract before Desktop authorization", () => {
  const { main, writer, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "File test", objective: "Consolidate notes", orchestratorBinding: main, idempotencyKey: "file-dag", createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: "Writer", objective: "Save outputs/report.md.", binding: writer, expectedOutput: { summary: "string", expected_outputs: ["table.csv"] }, idempotencyKey: "writer" });
  assert.equal(task.permission_ceiling.workspace_write, true);
  assert.deepEqual(task.expected_output.expected_artifacts, ["table.csv", "outputs/report.md"]);
  assert.equal(task.expected_output.summary, "string");
});

test("batch preflight rejects incompatible synthesis before any DAG or execution is created", async () => {
  const { session, reader } = fixture();
  let starts = 0;
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => { starts += 1; return { queued: true }; });
  try {
    const result = await executeConversationTool({ session, call: { id: "batch", name: "delegate_batch", arguments: {
      name: "Notes", objective: "Consolidate notes", idempotency_key: "batch",
      tasks: [{ name: "First", objective: "Return first notes.", agent_id: reader.agent_id }, { name: "Second", objective: "Return second notes.", agent_id: reader.agent_id }],
      synthesis: { name: "Report", objective: "把最终报告同时写入工作区文件 salary_report_2025.md。", agent_id: reader.agent_id },
    } } });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "agent_capability_gap");
    assert.equal(result.content.recoverable, true);
    assert.deepEqual(result.content.required_artifacts, ["salary_report_2025.md"]);
    assert.ok(Array.isArray(result.content.recovery));
    assert.equal(starts, 0);
    assert.deepEqual(listAgentDags("default", session.session_id), []);
  } finally { configureAgentDagExecutionHandler(null); }
});

for (const filePolicyTarget of ["file-reader", "file-reviewer"]) {
  test(`single delegation does not infer a file deliverable from ${filePolicyTarget} Agent defaults`, async () => {
    const { session, reader } = fixture(filePolicyTarget);
    let starts = 0;
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(async () => { starts += 1; return { queued: true }; });
    try {
      const result = await executeConversationTool({ session, call: { id: "single", name: "delegate_task", arguments: {
        name: "Notes", objective: "Return text notes.", agent_id: reader.agent_id, idempotency_key: "single",
        ...(filePolicyTarget === "file-reviewer" ? { require_reviewer: true, reviewer_agent_id: filePolicyTarget } : {}),
      } } });
      assert.equal(result.is_error, false);
      assert.equal(starts, 1);
      assert.equal(listAgentDags("default", session.session_id).length, 1);
    } finally { configureAgentDagExecutionHandler(null); }
  });
}
