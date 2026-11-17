import assert from "node:assert/strict";
import test from "node:test";
import {
  getAgentDag,
  getAgentTask,
  listAgentDags,
  listAgentMessages,
  pauseAgentDag,
  resumeAgentDag,
  cancelAgentDag,
  createAgentDagGate,
  saveAgentTask,
} from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { AgentDagSubagentProvider } from "../src/subagent-provider.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { getSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { partialResultPolicy } from "../src/agent-result-contract.js";
import { resetTestRoot } from "./helpers.js";
import { configureSubagentProvider, executeConversationTool } from "../src/conversation-tools.js";
import { createConversationAction, saveConversationAction } from "../src/conversation-action-store.js";
import { compactToolResultContent } from "../src/conversation-provider.js";

test("Main reads full public child context on demand without quality rework or hidden reasoning", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Normal collaboration", agent_id: main.agent_id });
  owner.metadata = { ...owner.metadata, agent_binding_snapshot: main };
  saveSession(owner);
  const reply = `# Analysis\n${"完整成果".repeat(6000)}\nPUBLIC_RESULT_TAIL`;
  const source = `${"真实原文".repeat(6000)}\nTOOL_RECEIPT_TAIL`;
  let workerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    workerCalls += 1;
    assert.doesNotMatch(String(input.content), /Return a JSON object matching this output schema/u);
    const child = getSession(input.sessionId)!;
    const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id,
      toolCallId: "read-source", toolName: "workspace_read_text", arguments: { path: "source.txt", api_key: "private-key" }, riskLevel: "T0" });
    saveConversationAction({ ...action, status: "succeeded", result: { ok: true, content: source, access_token: "private-token", entries: Array.from({ length: 110 }, (_, index) => index) }, completed_at: new Date().toISOString() });
    createSessionMessage({ session_id: child.session_id, role: "user", kind: "text", content: { text: "Read the supplied source." } });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: reply, reasoning_content: "PRIVATE_REASONING", evidence_status: "partial_evidence_gap" } }) };
  } });
  const provider = new AgentDagSubagentProvider(runner);
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "public-context",
    title: "Normal collaboration", objective: "Analyze the supplied material", orchestratorBinding: main,
    task: { name: "Analysis", objective: "Analyze the supplied material and state uncertainties", binding: worker }, createdBy: "test" });
  configureSubagentProvider(provider);
  try {
    assert.equal((await runner.run({ workspaceId: "default", dagId: handle.dag_id })).status, "completed");
    const execute = (session: typeof owner, args: Record<string, unknown>) => executeConversationTool({ session, call: { id: `context-${args.offset || 0}`, name: "subagent_list", arguments: { dag_id: handle.dag_id, ...args } } });
    const handles = await execute(owner, {});
    assert.equal(handles.is_error, false);
    const routedTask = (handles.content.tasks as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(routedTask.model_route, { provider_connection_id: worker.provider_connection_id, model: worker.model,
      connection_revision: worker.connection_revision, source: "frozen_binding_snapshot" });
    assert.equal(handles.content.context, undefined);
    const taskSummary = (handles.content.tasks as Array<Record<string, unknown>>)[0]!;
    assert.equal(taskSummary.final_reply, reply);
    assert.equal((taskSummary.result_ref as Record<string, unknown>).read_tool, "dag_status");
    assert.ok(taskSummary.usage);
    const projected = compactToolResultContent(handles.content, "subagent_list", { sessionId: owner.session_id, actionId: handles.action_id });
    const visibleTask = (projected.tasks as Array<Record<string, unknown>>)[0]!;
    assert.equal(visibleTask.final_reply_truncated, true);
    assert.ok(Buffer.byteLength(String(visibleTask.final_reply), "utf8") <= 50 * 1024);
    assert.equal(visibleTask.final_reply_original_bytes, Buffer.byteLength(reply, "utf8"));
    assert.equal(taskSummary.final_reply, reply);
    const items: Array<Record<string, unknown>> = [];
    let offset = 0;
    let agentRunId: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const read = await execute(owner, { task_id: handle.task_id, include_context: true, limit: 1, offset, ...(agentRunId ? { agent_run_id: agentRunId } : {}) });
      assert.equal(read.is_error, false, JSON.stringify(read.content));
      const context = read.content.context as { agent_run_id: string; items: Array<Record<string, unknown>>; next_offset: number | null; complete: boolean };
      agentRunId = context.agent_run_id;
      items.push(...context.items);
      if (context.next_offset === null) { assert.equal(context.complete, true); break; }
      assert.equal(context.complete, false);
      offset = context.next_offset;
    }
    assert.equal(items.find(item => item.kind === "message" && item.role === "orchestrator")?.text, reply);
    const tool = items.find(item => item.kind === "tool")!;
    assert.equal((tool.result as Record<string, unknown>).content, source);
    assert.equal(((tool.result as Record<string, unknown>).entries as unknown[]).length, 110);
    assert.doesNotMatch(JSON.stringify(items), /PRIVATE_REASONING|private-key|private-token/u);
    const reducer = createSession({ title: "Hidden Main reducer", agent_id: main.agent_id });
    reducer.metadata = { agent_binding_snapshot: main, parent_session_id: owner.session_id, agent_dag_id: handle.dag_id, orchestration_reduce: true };
    saveSession(reducer);
    assert.equal((await execute(reducer, { task_id: handle.task_id, include_context: true })).is_error, false);
    const nodeLookup = await execute(reducer, { task_id: handle.node_id, include_context: true });
    assert.equal(nodeLookup.is_error, false, JSON.stringify(nodeLookup.content));
    assert.equal((nodeLookup.content.context as { task_id: string }).task_id, handle.task_id);
    const manifest = await executeConversationTool({ session: reducer, call: { id: "reducer-status", name: "dag_status", arguments: { dag_id: handle.dag_id } } });
    assert.equal(manifest.is_error, false);
    assert.equal(manifest.content.dag, undefined);
    assert.equal(manifest.content.tasks, undefined);
    assert.equal(manifest.content.messages, undefined);
    assert.equal((manifest.content.nodes as unknown[]).length, 1);
    assert.ok(!JSON.stringify(manifest.content).includes("PUBLIC_RESULT_TAIL"));
    const fullResult = await executeConversationTool({ session: reducer, call: { id: "reducer-result", name: "dag_status", arguments: { dag_id: handle.dag_id, node_id: handle.node_id, result_field: "summary" } } });
    assert.equal(fullResult.is_error, false, JSON.stringify(fullResult.content));
    assert.equal(((fullResult.content.nodes as Array<{ result: { value: string } }>)[0]!).result.value, reply);
    const outsider = createSession({ title: "Other Main", agent_id: main.agent_id });
    outsider.metadata = { agent_binding_snapshot: main };
    saveSession(outsider);
    assert.equal((await execute(outsider, { task_id: handle.task_id, include_context: true })).content.code, "subagent_scope_forbidden");
    assert.equal((await execute(owner, { task_id: "foreign-task", include_context: true })).content.code, "subagent_task_not_found");
    assert.equal((await execute(owner, { task_id: handle.task_id, include_context: true, agent_run_id: "foreign-run" })).content.code, "subagent_scope_forbidden");
    assert.equal(workerCalls, 1);
    assert.equal(getAgentDag("default", handle.dag_id)?.status, "completed");
    assert.ok(getAgentDag("default", handle.dag_id)?.nodes.every(node => node.role !== "reviewer"));
    assert.equal(listAgentMessages("default", handle.dag_id).filter(message => message.message_type === "task.steer").length, 0);
  } finally {
    configureSubagentProvider(null);
  }
});

test("natural child replies do not request default JSON review or semantic rework", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Natural terminal results", agent_id: main.agent_id });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    calls += 1;
    assert.doesNotMatch(String(input.content), /Return a JSON object matching this output schema|Reviewer feedback/);
    const session = getSession(input.sessionId)!;
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
      content: { text: '{"status":"failed","findings":"Partial findings; further investigation is possible."}' } }) };
  } });
  const provider = new AgentDagSubagentProvider(runner);
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "natural-output", title: "Independent work",
    objective: "Analyze the supplied facts", orchestratorBinding: main, task: { name: "Analysis", objective: "Analyze the supplied facts", binding: worker }, createdBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: handle.dag_id })).status, "completed");
  assert.equal(calls, 1);
  assert.match((await provider.list({ workspaceId: "default", dagId: handle.dag_id }))[0]!.final_reply!, /Partial findings/);
  assert.equal(getAgentDag("default", handle.dag_id)!.nodes[0]!.metadata.completion_attempts, 1);
});

test("Main lifecycle tools enforce session, DAG, task, terminal and Human Gate boundaries", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Lifecycle owner", agent_id: main.agent_id });
  owner.metadata = { ...owner.metadata, agent_binding_snapshot: main };
  saveSession(owner);
  const { provider } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "tools-spawn", title: "Work", objective: "Collect evidence", orchestratorBinding: main, task: { name: "Work", objective: "Collect evidence", binding: worker }, createdBy: "test" });
  const interrupts: unknown[] = [];
  configureSubagentProvider({ providerId: provider.providerId, spawn: provider.spawn.bind(provider), followup: provider.followup.bind(provider), list: provider.list.bind(provider), capabilities: provider.capabilities.bind(provider), interrupt: async (input) => { interrupts.push(input); return handle; } });
  let callNumber = 0;
  const execute = (session: typeof owner, name: string, args: Record<string, unknown>) => executeConversationTool({ session, call: { id: `lifecycle-${++callNumber}`, name, arguments: args } });
  try {
    const listed = await execute(owner, "subagent_list", { dag_id: handle.dag_id });
    assert.equal(listed.is_error, false);
    assert.equal((listed.content.tasks as unknown[]).length, 1);
    const outsider = createSession({ title: "Unrelated main", agent_id: main.agent_id });
    outsider.metadata = { ...outsider.metadata, agent_binding_snapshot: main };
    saveSession(outsider);
    assert.equal((await execute(outsider, "subagent_list", { dag_id: handle.dag_id })).content.code, "subagent_scope_forbidden");
    const instruction = { dag_id: handle.dag_id, task_id: handle.task_id, instruction: "Use the supplied evidence.", idempotency_key: "tools-steer" };
    assert.equal((await execute(owner, "subagent_followup", { ...instruction, task_id: "other-task" })).content.code, "subagent_task_not_found");
    assert.equal((await execute(owner, "subagent_followup", instruction)).is_error, false);
    assert.equal((await execute(owner, "subagent_followup", instruction)).is_error, false);
    const queued = getAgentTask("default", handle.task_id)!;
    assert.equal((queued.context.pending_followups as unknown[]).length, 1);
    assert.equal((await execute(owner, "subagent_interrupt", { dag_id: handle.dag_id, task_id: handle.task_id, mode: "pause", reason: "Correct this node." })).is_error, false);
    assert.deepEqual(interrupts, [{ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_id, mode: "pause", reason: "Correct this node." }]);
    queued.status = "accepted";
    saveAgentTask(queued);
    queued.status = "running";
    saveAgentTask(queued);
    queued.status = "completed";
    saveAgentTask(queued);
    assert.equal((await execute(owner, "subagent_followup", { ...instruction, idempotency_key: "terminal" })).content.code, "subagent_task_terminal");
    queued.status = "queued";
    saveAgentTask(queued, { recovery: true });
    const dag = getAgentDag("default", handle.dag_id)!;
    createAgentDagGate({ dag, node: dag.nodes[0]!, task: queued, config: { gate_type: "approval", category: "workspace_authorization", prompt: "Authorize", input_schema: {}, auto_resume: false } });
    assert.equal((await execute(owner, "subagent_followup", { ...instruction, idempotency_key: "gated" })).content.code, "subagent_waiting_human");
    assert.equal((await execute(owner, "subagent_interrupt", { dag_id: handle.dag_id, task_id: handle.task_id, mode: "cancel", reason: "Skip approval" })).content.code, "subagent_waiting_human");
  } finally {
    configureSubagentProvider(null);
  }
});

function configureAgents() {
  const connection = upsertProviderConnection({
    connection_id: "provider",
    name: "Test Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["test-model"],
    default_model: "test-model",
    api_key: "secret-that-must-not-leak",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "test",
    duration_ms: 1,
    model: "test-model",
  });
  upsertAgentDefinition({
    agentId: "main-agent",
    name: "Main Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "worker-agent",
    name: "Worker Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "test-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
}

function makeProvider() {
  const runs: string[] = [];
  const runner = {
    run: async (input: { workspaceId: string; dagId: string }) => {
      runs.push(input.dagId);
      return { ok: true, dag_id: input.dagId };
    },
    pause: (input: { workspaceId: string; dagId: string; reason: string }) => pauseAgentDag(input.workspaceId, input.dagId, input.reason),
    resume: (input: { workspaceId: string; dagId: string; reason: string }) => resumeAgentDag(input.workspaceId, input.dagId, input.reason),
    cancel: (input: { workspaceId: string; dagId: string; reason: string }) => cancelAgentDag(input.workspaceId, input.dagId, input.reason),
  };
  return { provider: new AgentDagSubagentProvider(runner), runs };
}

test("Native Subagent Provider spawns durable DAG/task handles and lists the same facts", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();

  const handle = await provider.spawn({
    workspaceId: "default",
    sessionId: "owner-session",
    idempotencyKey: "spawn-one",
    title: "Research",
    objective: "Collect evidence",
    orchestratorBinding: main,
    task: { name: "Research", objective: "Collect evidence", binding: worker },
    createdBy: "test",
  });

  assert.equal(handle.provider_id, "native-agent-dag");
  assert.equal(handle.status, "queued");
  assert.equal(getAgentDag("default", handle.dag_id)?.nodes[0]?.task_id, handle.task_id);
  assert.equal(getAgentTask("default", handle.task_id)?.node_id, handle.node_id);
  assert.equal((await provider.list({ workspaceId: "default", dagId: handle.dag_id })).length, 1);
});

test("batch spawn creates one DAG with sibling task handles and an all-join synthesis handle", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();
  const input = {
    workspaceId: "default",
    sessionId: "owner",
    idempotencyKey: "batch-one",
    title: "Parallel research",
    objective: "Collect and synthesize independent notes.",
    orchestratorBinding: main,
    batch: {
      tasks: [
        { name: "Domestic", objective: "Research domestic products.", binding: worker },
        { name: "International", objective: "Research international products.", binding: worker },
      ],
      synthesis: { name: "Synthesis", objective: "Compare every upstream result.", binding: worker },
    },
    createdBy: "test",
  };

  const first = await provider.spawn(input);
  const repeated = await provider.spawn(input);
  const dag = getAgentDag("default", first.dag_id)!;
  const synthesis = dag.nodes.find((node) => node.task_id === first.synthesis_handle?.task_id)!;

  assert.equal(first.task_handles.length, 2);
  assert.equal(first.synthesis_handle?.dag_id, first.dag_id);
  assert.equal(first.task_id, first.synthesis_handle?.task_id);
  assert.deepEqual(repeated.task_handles.map((handle) => handle.task_id), first.task_handles.map((handle) => handle.task_id));
  assert.equal(getAgentDag("default", repeated.dag_id)?.dag_id, first.dag_id);
  assert.equal(listAgentDags("default").length, 1);
  assert.equal(dag.nodes.length, 3);
  assert.equal(dag.nodes.filter((node) => node.depends_on.length === 0).length, 2);
  assert.equal(synthesis.join_policy, "all");
  assert.equal(synthesis.metadata.execution_purpose, "synthesis");
  assert.equal(synthesis.metadata.final_aggregate, true);
  assert.equal(partialResultPolicy(synthesis), "allow");
  assert.deepEqual(new Set(synthesis.depends_on), new Set(first.task_handles.map((handle) => handle.node_id)));
  assert.deepEqual(getAgentTask("default", first.synthesis_handle!.task_id)?.context.upstream_task_ids, first.task_handles.map((handle) => handle.task_id));
  assert.equal((await provider.list({ workspaceId: "default", dagId: first.dag_id })).length, 3);
});

test("ordinary batches spawn only independent normal workers and leave final delivery to Main", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();
  const input = { workspaceId: "default", sessionId: "owner", idempotencyKey: "ordinary-batch",
    title: "Parallel analysis", objective: "Compare independent findings", orchestratorBinding: main,
    batch: { tasks: [{ name: "First", objective: "Analyze first input", binding: worker },
      { name: "Second", objective: "Analyze second input", binding: worker }] }, createdBy: "test" };
  const first = await provider.spawn(input);
  const repeated = await provider.spawn(input);
  assert.equal(first.synthesis_handle, null);
  assert.equal(first.task_handles.length, 2);
  assert.deepEqual(repeated.task_handles, first.task_handles);
  const dag = getAgentDag("default", first.dag_id)!;
  assert.equal(dag.nodes.length, 2);
  assert.equal(dag.policy.require_reviewer, false);
  for (const node of dag.nodes) {
    assert.deepEqual(node.depends_on, []);
    assert.notEqual(node.metadata.final_aggregate, true);
    assert.deepEqual(node.output_contract, {});
    assert.equal(node.binding_snapshot.model, worker.model);
  }
});

test("batch spawn rejects an unbounded task count", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();

  await assert.rejects(
    provider.spawn({
      workspaceId: "default",
      sessionId: "owner",
      idempotencyKey: "batch-invalid",
      title: "Too many",
      objective: "Invalid batch",
      orchestratorBinding: main,
      batch: {
        tasks: Array.from({ length: 6 }, (_, index) => ({ name: `Task ${index}`, objective: "Work", binding: worker })),
        synthesis: { name: "Synthesis", objective: "Combine work", binding: worker },
      },
      createdBy: "test",
    }),
    (error: unknown) => (error as { code?: string }).code === "subagent_batch_size_invalid",
  );
});

test("follow-up steers and resumes the existing DAG without creating another DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider, runs } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: "owner", idempotencyKey: "followup", title: "Work", objective: "Work", orchestratorBinding: main, task: { name: "Work", objective: "Work", binding: worker }, createdBy: "test" });
  const followed = await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_id, instruction: "Prioritize the primary source.", idempotencyKey: "followup-1" });
  const repeated = await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_id, instruction: "Prioritize the primary source.", idempotencyKey: "followup-1" });

  assert.equal(followed.dag_id, handle.dag_id);
  assert.equal(repeated.dag_id, handle.dag_id);
  assert.equal((await provider.list({ workspaceId: "default", sessionId: "owner" })).length, 1);
  assert.equal(getAgentTask("default", handle.task_id)?.context.latest_followup && typeof getAgentTask("default", handle.task_id)?.context.latest_followup === "object", true);
  assert.equal(listAgentMessages("default", handle.dag_id).some((message) => message.message_type === "task.steer"), true);
  assert.deepEqual(runs, [handle.dag_id]);
  assert.equal(listAgentMessages("default", handle.dag_id).filter((message) => message.message_type === "task.steer").length, 1);
});

test("live follow-up targets one task and preserves its sibling execution", { timeout: 30_000 }, async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Targeted steering", provider_connection_id: main.provider_connection_id, model: main.model });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const allStarted = new Promise<void>((resolve) => { started = resolve; });
  const calls: string[] = [];
  let siblingAborted = false;
  let corrected = false;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const session = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(session.metadata?.agent_task_id))!;
    calls.push(task.title);
    if (calls.length === 2) started();
    if (task.title === "Sibling") input.signal?.addEventListener("abort", () => { siblingAborted = true; }, { once: true });
    if (calls.length <= 2) await held;
    if (task.title === "Target" && input.content?.includes("Include the primary source.")) corrected = true;
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Completed ${task.title}.` } }) };
  } });
  const provider = new AgentDagSubagentProvider(runner);
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "targeted-live", title: "Targeted", objective: "Coordinate two tasks.", orchestratorBinding: main,
    batch: { tasks: [{ name: "Target", objective: "Write the first analysis.", binding: worker }, { name: "Sibling", objective: "Write the second analysis.", binding: worker }], synthesis: { name: "Final", objective: "Combine the results.", binding: worker } }, createdBy: "test" });
  const execution = runner.run({ workspaceId: "default", dagId: handle.dag_id });
  await allStarted;
  await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_handles[0]!.task_id, instruction: "Include the primary source.", idempotencyKey: "primary-source-followup" });
  assert.equal(getAgentDag("default", handle.dag_id)?.status, "running");
  release();
  assert.equal((await execution).status, "completed");
  assert.equal(siblingAborted, false);
  assert.equal(calls.filter((name) => name === "Sibling").length, 1);
  assert.equal(corrected, true);
  const acks = listAgentMessages("default", handle.dag_id).filter((message) => message.idempotency_key === "subagent.followup.ack:primary-source-followup");
  assert.equal(acks.length, 1);
  const tasks = await provider.list({ workspaceId: "default", dagId: handle.dag_id });
  const target = tasks.find((task) => task.task_id === handle.task_handles[0]!.task_id)!;
  assert.equal(listSessionMessages(target.child_session_id!).filter((message) => message.content.subagent_followup_key === "primary-source-followup").length, 1);
});

// Session 8wnm9r: Main Agent coordination steering reached a research node
// seconds before it finished with an accepted report. The unread hint forced a
// second attempt, which did worse and stopped the workflow at a human gate.
test("unread coordination steering does not re-run a task that already satisfied its contract", { timeout: 30_000 }, async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Late steering", provider_connection_id: main.provider_connection_id, model: main.model });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const allStarted = new Promise<void>((resolve) => { started = resolve; });
  const calls: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const session = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(session.metadata?.agent_task_id))!;
    calls.push(task.title);
    if (calls.length === 2) started();
    if (calls.length <= 2) await held;
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Completed ${task.title}.` } }) };
  } });
  const provider = new AgentDagSubagentProvider(runner);
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "late-steering", title: "Late steering", objective: "Coordinate two tasks.", orchestratorBinding: main,
    batch: { tasks: [{ name: "Target", objective: "Write the first analysis.", binding: worker }, { name: "Sibling", objective: "Write the second analysis.", binding: worker }], synthesis: { name: "Final", objective: "Combine the results.", binding: worker } }, createdBy: "test" });
  const execution = runner.run({ workspaceId: "default", dagId: handle.dag_id });
  await allStarted;
  const targetTaskId = handle.task_handles[0]!.task_id;
  await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: targetTaskId, instruction: "Wrap up within the remaining budget.", idempotencyKey: "steer-1", origin: "coordination" });
  release();
  assert.equal((await execution).status, "completed");
  assert.equal(calls.filter((name) => name === "Target").length, 1, "the accepted result stands without another attempt");
  const followups = getAgentTask("default", targetTaskId)!.context.pending_followups as Array<Record<string, unknown>>;
  assert.equal(followups.length, 1);
  assert.equal(followups[0]!.superseded_reason, "completion_satisfied");
  assert.equal(typeof followups[0]!.consumed_at, "string");
  const target = getAgentDag("default", handle.dag_id)!.nodes.find((node) => node.task_id === targetTaskId)!;
  assert.equal(target.metadata.coordination_steering_superseded, true);
});

test("targeted pause stops one task without aborting its sibling", { timeout: 30_000 }, async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Targeted pause", provider_connection_id: main.provider_connection_id, model: main.model });
  let started!: () => void;
  const allStarted = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  let siblingAborted = false;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const session = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(session.metadata?.agent_task_id))!;
    calls += 1;
    if (calls === 2) started();
    if (task.title === "Target") await new Promise<void>((resolve, reject) => {
      input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
      held.then(resolve);
    });
    else { input.signal?.addEventListener("abort", () => { siblingAborted = true; }, { once: true }); await held; }
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Completed ${task.title}.` } }) };
  } });
  const provider = new AgentDagSubagentProvider(runner);
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "targeted-pause", title: "Pause one", objective: "Coordinate two tasks.", orchestratorBinding: main,
    batch: { tasks: [{ name: "Target", objective: "Write the first analysis.", binding: worker }, { name: "Sibling", objective: "Write the second analysis.", binding: worker }], synthesis: { name: "Final", objective: "Combine the results.", binding: worker } }, createdBy: "test" });
  const execution = runner.run({ workspaceId: "default", dagId: handle.dag_id });
  await allStarted;
  await provider.interrupt({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_handles[0]!.task_id, mode: "pause", reason: "Wait for a revised instruction." });
  release();
  assert.equal((await execution).status, "waiting_human");
  assert.equal(siblingAborted, false);
  assert.equal(getAgentTask("default", handle.task_handles[0]!.task_id)?.status, "blocked");
  assert.equal(getAgentTask("default", handle.task_handles[1]!.task_id)?.status, "completed");
});

test("follow-up recovers failed dependency descendants while preserving completed siblings", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const owner = createSession({ title: "Targeted recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const calls: string[] = [];
  let corrected = false;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const session = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(session.metadata?.agent_task_id))!;
    calls.push(task.title);
    if (task.title === "Target" && !corrected) {
      throw Object.assign(new Error("The Provider request failed before returning a result."), { code: "conversation_provider_failed" });
    }
    return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Completed ${task.title}.` } }) };
  } });
  const executions: Array<Promise<Record<string, unknown>>> = [];
  const provider = new AgentDagSubagentProvider({ run: (input) => {
    const execution = runner.run(input);
    executions.push(execution);
    return execution;
  }, pause: (input) => runner.pause(input), resume: (input) => runner.resume(input), cancel: (input) => runner.cancel(input), resumeTask: (input) => runner.resumeTask(input) });
  const handle = await provider.spawn({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "failed-target-recovery", title: "Recover one", objective: "Coordinate two tasks.", orchestratorBinding: main,
    batch: { tasks: [{ name: "Target", objective: "Write the first analysis.", binding: worker }, { name: "Sibling", objective: "Write the second analysis.", binding: worker }], synthesis: { name: "Final", objective: "Combine the results.", binding: worker } }, createdBy: "test" });
  assert.equal((await runner.run({ workspaceId: "default", dagId: handle.dag_id })).status, "failed");
  assert.equal(getAgentTask("default", handle.synthesis_handle!.task_id)?.status, "skipped");
  corrected = true;
  await provider.followup({ workspaceId: "default", dagId: handle.dag_id, taskId: handle.task_handles[0]!.task_id, instruction: "Use the corrected input.", idempotencyKey: "corrected-input" });
  assert.equal((await executions.at(-1)!).status, "completed");
  assert.equal(calls.filter((title) => title === "Sibling").length, 1);
  assert.equal(calls.filter((title) => title === "Target").length, 2);
  assert.equal(getAgentTask("default", handle.synthesis_handle!.task_id)?.status, "completed");
});

test("pause interrupt is idempotent and capabilities expose no provider secrets", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const { provider } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: "owner", idempotencyKey: "interrupt", title: "Work", objective: "Work", orchestratorBinding: main, task: { name: "Work", objective: "Work", binding: worker }, createdBy: "test" });

  const first = await provider.interrupt({ workspaceId: "default", dagId: handle.dag_id, mode: "pause", reason: "Need input." });
  const second = await provider.interrupt({ workspaceId: "default", dagId: handle.dag_id, mode: "pause", reason: "Need input." });
  assert.equal(first.dag_id, second.dag_id);
  assert.equal(getAgentDag("default", handle.dag_id)?.status, "paused");
  const capabilities = await provider.capabilities({ workspaceId: "default", binding: main });
  const serialized = JSON.stringify(capabilities);
  assert.equal(capabilities.can_create_top_level_workflow, false);
  assert.equal(serialized.includes("secret-that-must-not-leak"), false);
  assert.equal(serialized.includes("api_key"), false);
  assert.equal(serialized.includes("base_url"), false);
});

test("Subagent capabilities use explicit DAG/session policy and enforce denied tools", async () => {
  resetTestRoot();
  configureAgents();
  getCapabilityRegistry().registerCapability({
    capability_id: "subagent-policy-allowed",
    plugin_id: "subagent-policy-test",
    kind: "tool",
    name: "Allowed tool",
    description: "Test-only capability.",
    version: "1",
    risk_level: "T1",
    permission_scopes: [],
    executor: "control-plane",
    metadata: {},
  });
  getCapabilityRegistry().registerCapability({
    capability_id: "subagent-policy-denied",
    plugin_id: "subagent-policy-test",
    kind: "tool",
    name: "Denied tool",
    description: "Test-only capability.",
    version: "1",
    risk_level: "T1",
    permission_scopes: [],
    executor: "control-plane",
    metadata: {},
  });
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const policyBinding = {
    ...main,
    tool_policy: {
      ...main.tool_policy,
      allowed_tools: ["subagent-policy-allowed", "subagent-policy-denied"],
      denied_tools: ["subagent-policy-denied"],
    },
  };
  const owner = createSession({ title: "Owner", created_by: "test" });
  const { provider } = makeProvider();
  const handle = await provider.spawn({
    workspaceId: "default",
    sessionId: owner.session_id,
    idempotencyKey: "capability-policy",
    title: "Work",
    objective: "Work",
    orchestratorBinding: main,
    task: { name: "Work", objective: "Work", binding: worker },
    createdBy: "test",
  });

  const unscoped = await provider.capabilities({ workspaceId: "default", binding: policyBinding });
  const scoped = await provider.capabilities({
    workspaceId: "default",
    binding: policyBinding,
    dagId: handle.dag_id,
    sessionId: owner.session_id,
  });
  assert.equal(unscoped.limits.max_delegation_depth, null);
  assert.equal(scoped.limits.max_delegation_depth, getAgentDag("default", handle.dag_id)?.policy.max_delegation_depth);
  assert.deepEqual(scoped.capability_ids, ["subagent-policy-allowed"]);
  const dispatchOnly = { ...policyBinding,
    tool_policy: { ...policyBinding.tool_policy, allowed_tools: ["delegate_task"] },
    capability_policy: { ...policyBinding.capability_policy!, delegation_tools: ["subagent-policy-allowed", "subagent-policy-denied"] },
  };
  assert.deepEqual((await provider.capabilities({ workspaceId: "default", binding: dispatchOnly })).capability_ids, ["subagent-policy-allowed"]);
  assert.deepEqual((await provider.capabilities({ workspaceId: "default", binding: {
    ...dispatchOnly, capability_policy: { ...dispatchOnly.capability_policy, delegation_tools: [] },
  } })).capability_ids, []);
  await assert.rejects(
    provider.capabilities({ workspaceId: "default", dagId: handle.dag_id, sessionId: "other-session" }),
    (error: unknown) => (error as { code?: string }).code === "subagent_capability_context_invalid",
  );
});

test("a child Subagent cannot create a top-level workflow", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const child = createSession({ title: "Child", created_by: "test", agent_id: "worker-agent" });
  child.metadata = { ...child.metadata, subagent: true };
  saveSession(child);
  const { provider } = makeProvider();

  await assert.rejects(
    provider.spawn({ workspaceId: "default", sessionId: child.session_id, idempotencyKey: "illegal-top-level", title: "Illegal", objective: "Illegal", orchestratorBinding: main, task: { name: "Illegal", objective: "Illegal", binding: worker }, createdBy: "test" }),
    (error: unknown) => (error as { code?: string }).code === "subagent_top_level_workflow_forbidden",
  );
});


test("native batch Reviewer stores explicit review targets for every sibling", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "main-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  upsertAgentDefinition({ agentId: "batch-reviewer", name: "Reviewer", createdBy: "test", version: { role: "reviewer",
    model_policy: { deployment_id: null, provider_connection_id: worker.provider_connection_id, model: worker.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  const { provider } = makeProvider();
  const handle = await provider.spawn({ workspaceId: "default", sessionId: "owner", idempotencyKey: "reviewer-batch", title: "Review batch", objective: "Review supplied notes", orchestratorBinding: main,
    batch: { tasks: ["a", "b"].map(name => ({ name, objective: "Return supplied notes", binding: worker })),
      synthesis: { name: "Quality review", objective: "Review the notes", binding: createAgentBindingSnapshot({ agentId: "batch-reviewer" }) } }, createdBy: "test" });
  assert.deepEqual(getAgentTask("default", handle.task_id)!.context.review_task_ids, handle.task_handles!.map(task => task.task_id));
});
