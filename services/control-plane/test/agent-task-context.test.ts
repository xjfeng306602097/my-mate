import assert from "node:assert/strict";
import test from "node:test";
import { createAgentBindingSnapshot, createAgentRun } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { nodeExecutionContractPrompt, projectMissionInputs, readAgentTaskContext, taskContextPrompt } from "../src/agent-task-context.js";
import { taskExecutionPurpose, taskOutputTokenBudget, taskToolRoundBudget } from "../src/agent-task-execution-policy.js";
import { resetTestRoot } from "./helpers.js";

test("reading dependencies does not turn a worker into a final synthesis Agent", () => {
  const worker = { kind: "agent_task" as const, role: "worker" as const, metadata: { requires_upstream_evidence: true } };
  assert.equal(taskExecutionPurpose(worker), "work");
  assert.equal(taskToolRoundBudget(worker), 8);
  assert.equal(taskExecutionPurpose({ ...worker, metadata: { ...worker.metadata, final_aggregate: true } }), "synthesis");
});

test("mission input projection keeps only declared inputs and removes state duplicates", () => {
  const missionInputs = { goal: "Investigate", constraints: ["bounded"], unrelated: "omit", evidence: "state-owned" };
  assert.deepEqual(projectMissionInputs({
    missionInputs,
    inputContract: { type: "object", properties: { goal: {}, constraints: {} } },
    stateInput: { evidence: "research.evidence" },
  }), { goal: "Investigate", constraints: ["bounded"] });
  assert.deepEqual(projectMissionInputs({
    missionInputs,
    inputContract: { properties: { mission_brief: {}, upstream_outputs: {} } },
  }), missionInputs);
  assert.deepEqual(projectMissionInputs({
    missionInputs,
    inputContract: { properties: { unrelated: {}, constraints: {} } },
    metadata: { mission_input_keys: ["constraints"] },
  }), { constraints: ["bounded"], goal: "Investigate" });
  for (const selection of [{ inputContract: { properties: { unrelated: {} } } }, { metadata: { mission_input_keys: ["unrelated"] } }]) {
    assert.deepEqual(projectMissionInputs({ missionInputs, ...selection, stateInput: { constraints: "narrower.constraints", goal: "narrower.goal" } }),
      { unrelated: "omit", goal: "Investigate", constraints: ["bounded"] });
  }
  assert.deepEqual(projectMissionInputs({ missionInputs, inputContract: {}, stateInput: {} }), missionInputs);
  assert.deepEqual(projectMissionInputs({ missionInputs, nodeObjective: "Read the clock only", metadata: { mission_input_keys: ["constraints"] } }),
    { constraints: ["bounded"], goal: "Read the clock only" });
  assert.equal(missionInputs.goal, "Investigate");
});

test("task output uses model limits unless the task explicitly configures a ceiling", () => {
  assert.equal(taskOutputTokenBudget({ kind: "reviewer", role: "reviewer", metadata: {} }), null);
  assert.equal(taskOutputTokenBudget({ kind: "agent_task", role: "worker", metadata: { final_aggregate: true } }), null);
  assert.equal(taskOutputTokenBudget({ kind: "agent_task", role: "worker", metadata: { execution_purpose: "verification" } }), null);
  assert.equal(taskOutputTokenBudget({ kind: "agent_task", role: "worker", metadata: {} }), null);
  assert.equal(taskOutputTokenBudget({ kind: "agent_task", role: "worker", metadata: { max_output_tokens: 20_000 } }), 16_384);
  assert.equal(taskToolRoundBudget({ kind: "reviewer", role: "reviewer", metadata: {} }), 3);
  assert.equal(taskToolRoundBudget({ kind: "agent_task", role: "worker", metadata: {} }), 8);
  assert.equal(taskToolRoundBudget({ kind: "agent_task", role: "worker", metadata: { final_aggregate: true } }), 8);
});

test("isolated child assignments retain the frozen shared API contract without parent history", () => {
  const sharedContract = "Shared REST contract: GET /api/tasks returns {tasks}; error shape {error:{code,message}}.";
  const dag = { objective: `${sharedContract} SIBLING_IMPLEMENTATION_SENTINEL and PARENT_SYNTHESIS_SENTINEL.` } as never;
  const task = { objective: "Write docs/api-contract.md using the shared REST contract.", context: {} } as never;
  const missionInputs = { goal: "PARENT_SYNTHESIS_SENTINEL", constraints: [sharedContract] };
  const prompt = taskContextPrompt(dag, task, {}, missionInputs);
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{")));
  assert.equal(payload.workflow_objective, undefined);
  assert.deepEqual(payload.mission_inputs, { goal: (task as { objective: string }).objective, constraints: [sharedContract] });
  assert.deepEqual(payload.state_input, {});
  assert.match(prompt, /GET \/api\/tasks returns \{tasks\}; error shape \{error:\{code,message\}\}/);
  assert.doesNotMatch(prompt, /SIBLING_IMPLEMENTATION_SENTINEL|PARENT_SYNTHESIS_SENTINEL/);
  assert.equal(missionInputs.goal, "PARENT_SYNTHESIS_SENTINEL");
  assert.equal(taskContextPrompt(dag, task, {}, {}), "");
  assert.match(prompt, /Global goal is background; constraints remain binding/);
  assert.equal(taskContextPrompt({ objective: "Same assignment" } as never, { objective: "Same assignment" } as never, {}, {}), "");
});

test("large frozen task inputs remain bounded, paginated, scoped, and integrity checked", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "context-provider", name: "Context fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["context-model"], default_model: "context-model", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "context-model", duration_ms: 1, detail: "fixture" });
  const binding = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "context-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Context", objective: "Read frozen input", idempotencyKey: "context", orchestratorBinding: binding, createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: "Read", objective: "Read frozen input", binding, idempotencyKey: "context-task" });
  const final = addAgentDagTask({ dag, name: "Final synthesis", objective: "Combine all upstream reports; do not send this objective to the reader", binding,
    dependsOn: [task.node_id], finalAggregate: true, idempotencyKey: "context-final" });
  const contract = nodeExecutionContractPrompt(dag, task);
  assert.match(contract, /authoritative assignment/);
  assert.match(contract, /Read frozen input/);
  assert.match(contract, /Final synthesis/);
  assert.doesNotMatch(contract, /Combine all upstream reports/);
  assert.match(contract, /constraints, permissions and frozen model routes/);
  assert.match(contract, /other nodes' work is outside this assignment/);
  assert.doesNotMatch(contract, /This is the final user-facing deliverable/);
  const finalContract = nodeExecutionContractPrompt(dag, final.task);
  assert.match(finalContract, /This is the final user-facing deliverable/);
  assert.match(finalContract, /JSON output contract is explicitly required/);
  assert.match(finalContract, /all business conclusions and caveats inside that result/);
  const unrelated = addAgentDagTask({ dag, name: "Unrelated frontend specialist", objective: "Independent UI work", binding,
    idempotencyKey: "unrelated-frontend" });
  assert.doesNotMatch(nodeExecutionContractPrompt(dag, task), /Unrelated frontend specialist/);
  assert.match(nodeExecutionContractPrompt(dag, unrelated.task), /Final synthesis/);
  assert.match(nodeExecutionContractPrompt(dag, task), /direct_dependencies_consumers_and_final_aggregate/);
  const run = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: binding, sessionId: session.session_id });
  task.assigned_agent_run_id = run.agent_run_id;
  saveAgentTask(task);
  session.metadata = { ...session.metadata, agent_task_id: task.task_id, agent_dag_id: dag.dag_id, parent_agent_run_id: run.agent_run_id };
  const stateInput = { report: "证据与约束😀".repeat(26_000) };
  const missionInputs = { requirement: "Keep the source intact.", goal: "PARENT_REQUEST_AND_SIBLING_SYNTHESIS", constraints: ["Read only"] };
  const prompt = taskContextPrompt(dag, task, stateInput, missionInputs);
  assert.ok(Buffer.byteLength(prompt, "utf8") < 2000);
  const snapshot = task.context.execution_context_snapshot as { content_digest: string; inline_value: unknown };
  const contextRef = snapshot.content_digest;
  let offset: number | null = 0;
  let content = "";
  while (offset !== null) {
    const page = readAgentTaskContext(session, { context_ref: contextRef, offset, max_chars: offset === 0 ? 157 : 16000 });
    content += String(page.content);
    offset = page.next_offset as number | null;
  }
  assert.deepEqual(JSON.parse(content), { mission_inputs: { ...missionInputs, goal: task.objective }, state_input: stateInput });
  assert.doesNotMatch(content, /PARENT_REQUEST_AND_SIBLING_SYNTHESIS/);
  assert.equal(missionInputs.goal, "PARENT_REQUEST_AND_SIBLING_SYNTHESIS");
  const hasCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
  assert.throws(() => readAgentTaskContext({ ...session, workspace_id: "another-workspace" }, { context_ref: contextRef }), hasCode("agent_task_context_scope_invalid"));
  assert.throws(() => readAgentTaskContext({ ...session, metadata: { ...session.metadata, parent_agent_run_id: "stale-run" } }, { context_ref: contextRef }), hasCode("agent_task_context_scope_invalid"));
  assert.throws(() => readAgentTaskContext(session, { context_ref: contextRef, offset: -1 }), hasCode("invalid_arguments"));
  assert.throws(() => readAgentTaskContext(session, { context_ref: contextRef, max_chars: 16001 }), hasCode("invalid_arguments"));
  task.context.execution_context_snapshot = { ...snapshot, capture_status: "captured", inline_value: { altered: true }, content_ref: null };
  saveAgentTask(task, { recovery: true });
  assert.throws(() => readAgentTaskContext(session, { context_ref: contextRef }), hasCode("agent_task_context_integrity_failed"));
});
