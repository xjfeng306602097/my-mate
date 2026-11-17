import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRun } from "../src/agent-runtime-store.js";
import { getAgentTask, pauseAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { pendingAgentTaskInstructions } from "../src/agent-task-instruction-store.js";
import { seedHumanLoopFixture } from "./human-loop-fixture.js";
import { resetTestRoot, startTestServer, postJson } from "./helpers.js";

test("child chat messages queue durable scoped instructions without starting a competing turn", async () => {
  resetTestRoot();
  const f = seedHumanLoopFixture();
  pauseAgentDag("default", f.dag.dag_id, "Hold execution while the user supplies evidence");
  const child = createSession({ title: "Active delegated conversation" });
  const run = createAgentRun({ workspaceId: "default", kind: "delegation", sessionId: child.session_id,
    bindingSnapshot: f.frontend.task.binding_snapshot, workflowRunId: f.dag.dag_id, nodeRunId: f.frontend.node.node_id });
  child.metadata = { ...child.metadata, subagent: true, agent_task_id: f.frontend.task.task_id,
    agent_dag_id: f.dag.dag_id, parent_agent_run_id: run.agent_run_id };
  saveSession(child);
  const task = getAgentTask("default", f.frontend.task.task_id)!;
  task.assigned_agent_run_id = run.agent_run_id; saveAgentTask(task);
  let modelCalls = 0;
  const server = await startTestServer({ conversation: { fetchImpl: async () => { modelCalls++; throw new Error("A user instruction must not start another model turn"); } } });
  try {
    const url = `${server.baseUrl}/api/sessions/${child.session_id}/messages`;
    const input = { content: "Recheck the source before completing; preserve valid prior evidence." };
    const first = await postJson(url, input, { "x-request-id": "human-instruction-1" });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.kind, "subagent_instruction");
    assert.equal((await postJson(url, input, { "x-request-id": "human-instruction-1" })).status, 202);
    assert.equal(pendingAgentTaskInstructions(getAgentTask("default", task.task_id)!).length, 1);
    const conflicting = await postJson(url, { content: "Different instruction" }, { "x-request-id": "human-instruction-1" });
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.body.code, "subagent_instruction_conflict");
    assert.equal(modelCalls, 0);
    const stale = createSession({ title: "Superseded child" });
    stale.metadata = child.metadata; saveSession(stale);
    const rejected = await postJson(`${server.baseUrl}/api/sessions/${stale.session_id}/messages`, input);
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "subagent_instruction_stale");
  } finally { await server.close(); }
});
