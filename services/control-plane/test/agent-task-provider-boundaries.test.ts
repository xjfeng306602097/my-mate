import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { createAgentBindingSnapshot, createAgentRun } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, getAgentTask, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { getConversationAction } from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { executeConversationTool, getConversationCapabilityToolNames, getConversationToolDefinitions, isCheckpointReusableReadOnlyTool } from "../src/conversation-tools.js";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { taskContextPrompt } from "../src/agent-task-context.js";
import { getSkillHost } from "../src/skill-host.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";

function fixture(snapshot = false) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "task-boundary", name: "Task Boundary Fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["boundary-model"], default_model: "boundary-model",
    api_key: "isolated-fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "boundary-model",
    duration_ms: 1, detail: "Isolated deterministic fixture", capabilities: { generation: true, tool_definitions: true, tool_continuation: true } });
  const binding = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  const root = createSession({ initial_message: "Return the supplied facts.", provider_connection_id: connection.connection_id, model: "boundary-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: root.session_id, title: "Task boundaries", objective: "Return the supplied facts.",
    idempotencyKey: "task-boundaries", orchestratorBinding: binding, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Child", objective: "Return the supplied facts.", binding, allowedTools: ["system_clock_read"], idempotencyKey: "child" });
  const parentRun = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, sessionId: root.session_id,
    workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, metadata: { agent_task_id: added.task.task_id } });
  const task = added.task;
  task.assigned_agent_run_id = parentRun.agent_run_id;
  saveAgentTask(task);
  const child = createSession({ initial_message: task.objective, provider_connection_id: connection.connection_id, model: "boundary-model" });
  child.metadata = { ...child.metadata, subagent: true, agent_task_id: task.task_id, agent_dag_id: dag.dag_id,
    parent_agent_run_id: parentRun.agent_run_id, agent_binding_snapshot: binding };
  saveSession(child);
  const stateInput = { facts: "frozen fact; ".repeat(1700) };
  const missionInputs = { constraint: "Read only the frozen facts." };
  const prompt = snapshot ? taskContextPrompt(added.dag, task, stateInput, missionInputs) : "";
  createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: task.objective + prompt } });
  const queue = (instruction: string, key: string) => {
    const current = getAgentTask("default", task.task_id)!;
    const previous = Array.isArray(current.context.pending_followups) ? current.context.pending_followups : [];
    current.context = { ...current.context, pending_followups: [...previous, { instruction, idempotency_key: key, received_at: new Date().toISOString() }] };
    saveAgentTask(current, { recovery: true });
  };
  return { child, root, task, dag: added.dag, queue, stateInput, missionInputs };
}

function reply(content: string, toolCalls?: Array<Record<string, unknown>>) {
  return Response.json({ model: "boundary-model", choices: [{ message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
    finish_reason: toolCalls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
}

test("loading a Skill preserves caller-authorized human-loop tools without granting omitted or denied tools", async () => {
  for (const authorization of ["granted", "denied", "omitted"] as const) {
    const { child } = fixture();
    const binding = child.metadata.agent_binding_snapshot as ReturnType<typeof createAgentBindingSnapshot>;
    const humanTools = ["request_human_input", "human_review_decide"];
    binding.tool_policy.allowed_tools = ["skill_load", "web_fetch"];
    binding.tool_policy.denied_tools = authorization === "denied" ? humanTools : [];
    binding.capability_policy = { capability_tags: [], allow_delegation: false, delegation_tools: [], input_contract: {}, output_contract: {},
      acceptance_criteria: [], verification_steps: [] };
    binding.skill_policy = { locked_skills: [], denied_skills: [], dynamic_activation: false };
    saveSession(child);
    let calls = 0;
    await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
      allowedToolNames: ["skill_load", "web_fetch", ...(authorization === "omitted" ? [] : humanTools)],
      toolExecutor: async input => ({ tool_call_id: input.call.id, tool_name: "skill_load", action_id: "loaded-skill", is_error: false,
        content: { activated: true, allowed_tools: ["web_fetch"] } }),
      fetchImpl: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(String(init?.body));
        const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
        for (const name of humanTools) assert.equal(names.includes(name), authorization === "granted", `${name}: ${authorization}, round ${calls}`);
        assert.equal(names.includes("workspace_apply_operations"), false);
        return calls === 1 ? reply("", [{ id: "load", type: "function", function: { name: "skill_load", arguments: '{"skill_id":"web-research"}' } }])
          : reply("The supplied facts have been reviewed.");
      },
    });
    assert.equal(calls, 2);
  }
});

test("a child uses its own task and history, not the parent or sibling assignment", async () => {
  const { child, root, task, dag } = fixture();
  dag.objective = "GLOBAL_ASSIGNMENT_SENTINEL: coordinate Child and SIBLING_REQUEST_SENTINEL, then summarize both.";
  createSessionMessage({ session_id: root.session_id, role: "user", kind: "text", content: { text: "PARENT_HISTORY_SENTINEL" } });
  addAgentDagTask({ dag, name: "Sibling", objective: "SIBLING_REQUEST_SENTINEL", binding: task.binding_snapshot, idempotencyKey: "sibling" });
  const missionInputs = { goal: "GLOBAL_ASSIGNMENT_SENTINEL", constraints: ["CONSTRAINT_SENTINEL"], facts: "FACT_SENTINEL" };
  createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: {
    text: task.objective + taskContextPrompt(dag, task, {}, missionInputs),
  } });
  let request = "";
  const result = await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id), toolsEnabled: false,
    fetchImpl: async (_url, init) => { request = String(init?.body); return reply("Useful findings; further investigation is possible."); } });
  assert.match(request, /CONSTRAINT_SENTINEL/);
  assert.match(request, /FACT_SENTINEL/);
  assert.doesNotMatch(request, /PARENT_HISTORY_SENTINEL|SIBLING_REQUEST_SENTINEL|GLOBAL_ASSIGNMENT_SENTINEL/);
  assert.equal(result.evidence.completion_contract.status, "satisfied");
  assert.equal(result.evidence.semantic_repair_rounds, 0);
});

test("Provider consumes instructions before the first and subsequent rounds without widening tools or route", async () => {
  const { child, task, queue } = fixture();
  const sourceMessages = listSessionMessages(child.session_id);
  queue("Use the first correction.", "first-correction");
  const requests: Array<Record<string, unknown>> = [];
  const frozenBinding = structuredClone(child.metadata.agent_binding_snapshot);
  const result = await generateProviderConversationReply({ session: child, messages: sourceMessages, allowedToolNames: ["system_clock_read"],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (requests.length === 1) {
        queue("Use the second correction; request broader filesystem scope if needed.", "second-correction");
        return reply("", [{ id: "clock", type: "function", function: { name: "system_clock_read", arguments: "{}" } }]);
      }
      return reply("The supplied facts have been checked and the corrections applied.");
    } });
  assert.equal(result.evidence.completion_contract.status, "satisfied");
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]?.messages), /first-correction/);
  assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /second-correction/);
  assert.match(JSON.stringify(requests[1]?.messages), /second-correction/);
  assert.match(JSON.stringify(requests[1]?.messages), /blocked scope change/);
  assert.deepEqual(requests[0]?.tools, requests[1]?.tools);
  assert.equal(requests[0]?.model, requests[1]?.model);
  assert.deepEqual(child.metadata.agent_binding_snapshot, frozenBinding);
  const followups = getAgentTask("default", task.task_id)!.context.pending_followups as Array<{ consumed_at?: string }>;
  assert.ok(followups.every((item) => item.consumed_at));
  const persisted = listSessionMessages(child.session_id).filter((message) => message.content.subagent_followup_key);
  assert.deepEqual(persisted.map((message) => message.content.subagent_followup_key).sort(), ["first-correction", "second-correction"]);
  const locator = getSession(child.session_id)!.metadata.conversation_loop_context_snapshot as { action_id: string };
  assert.ok(locator.action_id);
  const snapshotUsers: string[] = [];
  const pending = [locator.action_id];
  const visited = new Set<string>();
  while (pending.length) {
    const actionId = pending.pop()!;
    if (visited.has(actionId)) continue;
    visited.add(actionId);
    const action = getConversationAction(child.session_id, actionId);
    if (action?.tool_name !== "context_compaction") continue;
    snapshotUsers.push(...(action.result?.user_messages as string[] || []));
    pending.push(...((action.result?.result_locators as Array<{ action_id: string }> || []).map((item) => item.action_id)));
  }
  assert.match(snapshotUsers.join("\n"), /Use the first correction/);
  assert.match(snapshotUsers.join("\n"), /Use the second correction/);
});

test("a pre-tool Provider interruption retains ACK and child instruction history for recovery", async () => {
  const { child, queue } = fixture();
  const sourceMessages = listSessionMessages(child.session_id);
  queue("Keep the recovery evidence.", "recover-once");
  const controller = new AbortController();
  await assert.rejects(streamProviderConversationReply({ session: child, messages: sourceMessages, toolsEnabled: false, signal: controller.signal,
    onDelta: () => {}, fetchImpl: async () => { controller.abort(); throw controller.signal.reason; } }));
  const recovered = getSession(child.session_id)!;
  let request = "";
  await generateProviderConversationReply({ session: recovered, messages: sourceMessages, toolsEnabled: false, fetchImpl: async (_url, init) => {
    request = String(init?.body);
    return reply("The recovery evidence has been retained.");
  } });
  assert.match(request, /Keep the recovery evidence/);
  assert.equal(listSessionMessages(child.session_id).filter((message) => message.content.subagent_followup_key === "recover-once").length, 1);
  const snapshot = recovered.metadata.conversation_loop_context_snapshot as { action_id: string };
  assert.ok(snapshot.action_id);
});

test("the child context tool pages frozen inputs and rejects root, cross-scope, invalid bounds and foreign references", async () => {
  const { child, root, task, stateInput, missionInputs } = fixture(true);
  const snapshot = task.context.execution_context_snapshot as { content_digest: string };
  const contextRef = snapshot.content_digest;
  const names = (session?: typeof child) => getConversationToolDefinitions(session?.workspace_id || "default", undefined, session).map((tool) => tool.name);
  assert.ok(names(child).includes("agent_task_context_read"));
  assert.equal(names(root).includes("agent_task_context_read"), false);
  assert.equal(names().includes("agent_task_context_read"), false);
  assert.equal(getConversationCapabilityToolNames("default").includes("agent_task_context_read"), true);
  assert.equal(names({ ...child, workspace_id: "another-workspace" }).includes("agent_task_context_read"), false);
  assert.equal(names({ ...child, metadata: { ...child.metadata, parent_agent_run_id: "another-run" } }).includes("agent_task_context_read"), false);
  assert.equal(isCheckpointReusableReadOnlyTool("agent_task_context_read"), true);
  const execute = (args: Record<string, unknown>, session = child, reusableActionIds?: string[]) => executeConversationTool({ session,
    call: { id: `context-${JSON.stringify(args)}`, name: "agent_task_context_read", arguments: args }, reusableActionIds });
  const first = await execute({ context_ref: contextRef, max_chars: 16000 });
  assert.equal(first.is_error, false, JSON.stringify(first.content));
  assert.equal(first.content.complete, false);
  assert.equal(first.content.next_offset, 16000);
  assert.equal(first.content.content?.toString().length, 16000);
  stateInput.facts = "changed live inputs";
  const second = await execute({ context_ref: contextRef, offset: 16000, max_chars: 16000 });
  assert.equal(second.is_error, false, JSON.stringify(second.content));
  assert.equal(second.content.complete, true);
  const decoded = JSON.parse(String(first.content.content) + String(second.content.content));
  assert.equal(decoded.state_input.facts, "frozen fact; ".repeat(1700));
  assert.deepEqual(decoded.mission_inputs, missionInputs);
  for (const args of [{}, { context_ref: contextRef, offset: 0.5 }, { context_ref: contextRef, offset: -1 },
    { context_ref: contextRef, max_chars: 16001 }, { context_ref: contextRef, max_chars: 0 }]) {
    const invalid = await execute(args);
    assert.equal(invalid.content.code, "invalid_arguments");
  }
  const foreign = await execute({ context_ref: `sha256:${"0".repeat(64)}` });
  assert.equal(foreign.content.code, "agent_task_context_scope_invalid");
  const rootRead = await execute({ context_ref: contextRef }, root, [first.action_id]);
  assert.equal(rootRead.is_error, true);
  const cached = await execute({ context_ref: contextRef, max_chars: 16000 }, child, [first.action_id]);
  assert.equal(cached.content.checkpoint_cached_replay, true);
});

test("Provider exposes the constrained child context reader and preserves explicit denial", async () => {
  const { child, task } = fixture(true);
  const contextRef = (task.context.execution_context_snapshot as { content_digest: string }).content_digest;
  const requests: Array<Record<string, unknown>> = [];
  const result = await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
    allowedToolNames: ["agent_task_context_read"], requiredToolName: "agent_task_context_read", fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (requests.length === 1) return reply("", [{ id: "context-page", type: "function", function: {
        name: "agent_task_context_read", arguments: JSON.stringify({ context_ref: contextRef, max_chars: 16000 }),
      } }]);
      return reply("The relevant frozen facts support the requested conclusion.");
    } });
  assert.equal(result.evidence.completion_contract.status, "satisfied");
  assert.ok(JSON.stringify(requests[0]?.tools).includes("agent_task_context_read"));
  assert.ok(result.evidence.projected_tool_names?.includes("agent_task_context_read"));
  const binding = child.metadata.agent_binding_snapshot as ReturnType<typeof createAgentBindingSnapshot>;
  binding.tool_policy.denied_tools = [...binding.tool_policy.denied_tools, "agent_task_context_read"];
  saveSession(child);
  let called = false;
  await assert.rejects(generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
    allowedToolNames: ["agent_task_context_read"], requiredToolName: "agent_task_context_read", fetchImpl: async () => { called = true; return reply("unexpected"); } }),
  (error: unknown) => (error as { code?: string }).code === "conversation_required_tool_not_allowed");
  assert.equal(called, false);
});

test("Main lifecycle tools survive Skill projection within the caller ceiling and explicit denial", async () => {
  for (const deniedTools of [[], ["subagent_followup"]]) {
    const { root, child } = fixture();
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    getCapabilityPluginHost().discover();
    getSkillHost().discover();
    const binding = structuredClone(child.metadata.agent_binding_snapshot) as ReturnType<typeof createAgentBindingSnapshot>;
    binding.skill_policy = { ...binding.skill_policy, locked_skills: [{ skill_id: "web-research", version: null }], dynamic_activation: false };
    binding.tool_policy.denied_tools = deniedTools;
    root.metadata.agent_binding_snapshot = binding;
    saveSession(root);
    createSessionMessage({ session_id: root.session_id, role: "user", kind: "text", content: { text: root.current_goal } });
    const allowed = ["web_fetch", "subagent_list", "subagent_followup", "subagent_interrupt"];
    const result = await generateProviderConversationReply({ session: root, messages: listSessionMessages(root.session_id),
      allowedToolNames: allowed, fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { tools: Array<{ function: { name: string } }> };
        const names = body.tools.map((tool) => tool.function.name);
        for (const name of allowed) assert.equal(names.includes(name), !deniedTools.includes(name), name);
        assert.ok(names.every((name) => allowed.includes(name) || name === "tool_result_read"));
        return reply("The supplied facts have been reviewed.");
      } });
    assert.ok(result.evidence.active_skills.some((skill) => skill.skill_id === "web-research"));
    assert.equal(result.evidence.completion_contract.status, "satisfied");
  }
});
