import assert from "node:assert/strict";
import test from "node:test";
import { createApp, filterActionableDagProposals } from "../src/app.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import type { DagProposalRecord } from "../src/types.js";
import { createAgentDag, getAgentDag, getAgentTask, listAgentDags, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { guardConversationOrchestrationClaims } from "../src/conversation-orchestration-claim.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { evaluateExplicitDagIntentConformance } from "../src/orchestration-protocol.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { listConversationEventPage } from "../src/conversation-event-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint, updateTaskCheckpointRouteProfile } from "../src/task-checkpoint-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { compactToolResultContent, streamProviderConversationReply } from "../src/conversation-provider.js";
import { buildConversationWorldState } from "../src/context-world-state.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { hasSuccessfulProposalValidationRetry } from "../src/conversation-proposal-recovery.js";
import type { ConversationProviderEvidence } from "../src/conversation-provider.js";
import { createDagProposal, getDagProposal, listSessionDagProposals, updateDagProposal } from "../src/dag-proposal-store.js";
import {
  recordProviderConnectionVerification,
  upsertProviderConnection,
} from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getTaskExecutionRoutePreference, setTaskExecutionRoutePreference } from "../src/task-execution-route.js";
import { buildPublishedTemplate, getJson, postJson, providerInstructionText, resetTestRoot, seedAgentProfile, seedTemplate, startTestServer } from "./helpers.js";

function configureOrchestration(provider = "glm") {
  getCapabilityPluginHost().ensureDiscovered();
  const connection = upsertProviderConnection({
    connection_id: "conversation-dag-provider",
    name: "Conversation DAG Provider",
    agent_runtime: "glm",
    provider,
    protocol: "openai-compatible",
    base_url: "https://provider.example",
    models: ["conversation-dag-model"],
    default_model: "conversation-dag-model",
    api_key: "test-secret",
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
    model: "conversation-dag-model",
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Main Agent",
    description: "Main orchestration Agent",
    provider_connection_id: connection.connection_id,
    agent_runtime: "glm",
    default_skills: [],
    allowed_tools: ["dag_status", "delegate_task", "agent_dependency_result_read", "agent_task_context_read", "text_file_create"],
    policy_tags: ["autopilot"],
    status: "active",
    metadata: {},
  });
  upsertAgentDefinition({
    agentId: "conversation-worker",
    name: "Conversation Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "conversation-dag-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 2 },
      skill_policy: {
        locked_skills: [{ skill_id: "web-research", version: null }],
        dynamic_activation: true,
        denied_skills: [],
      },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "conversation-reviewer",
    name: "Conversation Reviewer",
    createdBy: "test",
    version: {
      role: "reviewer",
      model_policy: {
        deployment_id: null,
        provider_connection_id: connection.connection_id,
        model: "conversation-dag-model",
        allow_runtime_override: false,
      },
      tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return connection;
}

test("long workspace DAG briefs retain multiple requested exports without recreating existing inputs", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const tools = ["workspace_read_text", "pdf_create", "spreadsheet_create", "document_create"];
  for (const [id, role] of [["export-main", "orchestrator"], ["export-worker", "worker"]] as const) {
    upsertAgentDefinition({ agentId: id, name: id, createdBy: "test", version: {
      role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id,
        model: "conversation-dag-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["dag_propose", ...tools], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    } });
  }
  const session = createSession({ title: "Multiple exports", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "export-main" });
  session.current_goal = "创建一个持久化 DAG。当前 Workspace 的 north.csv、DATA-README.txt 都是现有输入文件，只读原始数据。"
    + "金额全部使用整数分，保留数据来源。".repeat(150)
    + "deliver 报告 Agent 依赖 source 和 review，仅审核通过才生成 reconciliation.xlsx 与 report.pdf 两个可下载文件，不更改原 CSV。";
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "multiple-exports", name: "dag_propose", arguments: {
    title: "Multiple exports", objective: session.current_goal, idempotency_key: "multiple-exports", nodes: [
      { node_id: "source", name: "Source", kind: "agent_task", agent_id: "export-worker", role: "worker",
        objective: "Read north.csv and DATA-README.txt and return structured data.", depends_on: [], allowed_tools: ["workspace_read_text"] },
      { node_id: "deliver", name: "Delivery", kind: "agent_task", agent_id: "export-worker", role: "worker",
        objective: "Generate the requested downloadable reconciliation.xlsx and report.pdf files.", depends_on: ["source"],
        allowed_tools: ["pdf_create", "spreadsheet_create", "document_create"],
        acceptance_criteria: ["两个文件真实生成且返回可下载链接"],
        output_contract: { expected_artifacts: ["reconciliation.xlsx", "report.pdf", "unsolicited.docx"] } },
    ],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = listSessionDagProposals(session.session_id)[0]!;
  assert.deepEqual(proposal.dag_definition!.nodes[1]!.allowed_tools, ["pdf_create", "spreadsheet_create"]);
  assert.deepEqual(proposal.dag_definition!.nodes[1]!.output_contract.expected_artifacts, ["reconciliation.xlsx", "report.pdf"]);
  assert.deepEqual((proposed.content.intent_conformance as { missing_artifacts: string[] }).missing_artifacts, []);
  assert.equal(proposed.content.reviewable, true, JSON.stringify(proposed.content));
});

test("proposal confirmation freezes selected dependency inheritance and full-source delivery contracts", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({ agentId: "context-worker", name: "Context Worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id,
      model: "conversation-dag-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["agent_dependency_result_read", "agent_task_context_read", "text_file_create"], denied_tools: [], max_tool_rounds: 8 },
    skill_policy: { locked_skills: [], dynamic_activation: false, denied_skills: [] },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const session = createSession({ title: "Selected snapshot", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a simulated design DAG with serial continuation and a downloadable Markdown deliverable.";
  saveSession(session);
  const source = { node_id: "A", field: "typed_output", path: ["report"] };
  const inheritance = { mode: "selected_snapshot", sources: [source] };
  const base = { kind: "agent_task", agent_id: "context-worker", role: "worker", evidence_mode: "simulated" };
  const proposed = await executeConversationTool({ session, call: { id: "context-proposal", name: "dag_propose", arguments: {
    title: "Selected snapshot", objective: session.current_goal, idempotency_key: "context-proposal", nodes: [
      { ...base, node_id: "A", name: "Source", objective: "Return a simulated report", depends_on: [], allowed_tools: [],
        output_contract: { type: "object", properties: { report: { type: "string" } }, required: ["report"] } },
      { ...base, node_id: "B", name: "Continuation", objective: "Continue the source design and create its deliverable", depends_on: ["A"],
        context_inheritance: inheritance, allowed_tools: ["agent_dependency_result_read", "agent_task_context_read", "text_file_create"],
        final_aggregate: true, output_contract: { type: "object", properties: { conclusions: { type: "string" } }, required: ["conclusions"],
          required_download_extension: "md", required_source_inclusions: [source] } },
    ],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = listSessionDagProposals(session.session_id).at(-1)!;
  assert.deepEqual(proposal.dag_definition!.nodes[1].metadata.context_inheritance, inheritance);
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }), createdBy: "test" });
  const task = getAgentTask("default", compiled.nodes[1].task_id)!;
  assert.deepEqual(task.context.context_inheritance, inheritance);
  assert.deepEqual(task.expected_output.required_source_inclusions, [source]);
  assert.equal(task.binding_snapshot.model, "conversation-dag-model");
  assert.equal(task.budget.max_output_tokens, null);
  const invalidSession = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  invalidSession.current_goal = session.current_goal;
  saveSession(invalidSession);
  const invalid = await executeConversationTool({ session: invalidSession, call: { id: "invalid-context", name: "dag_propose", arguments: {
    title: "Invalid context", objective: session.current_goal, idempotency_key: "invalid-context", nodes: [{ ...base, node_id: "B", name: "Invalid",
      objective: "Return a simulated report", depends_on: [], allowed_tools: ["agent_dependency_result_read"], context_inheritance: inheritance }],
  } } });
  assert.equal(invalid.is_error, true);
  assert.equal(invalid.content.code, "agent_dependency_contract_invalid");
  assert.equal(listSessionDagProposals(invalidSession.session_id).length, 0);
});

test("system Human Gates reject Agent-only snapshot inheritance before review and retain tool-free state routing", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Tool-free Human Gate", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create an offline source and a system-managed Human Gate.";
  saveSession(session);
  const source = { node_id: "source", kind: "agent_task", name: "Source", agent_id: "conversation-worker", role: "worker",
    objective: "Return the supplied local assessment without browsing.", depends_on: [], allowed_tools: [], evidence_mode: "mixed" };
  const gate = { node_id: "host_check", kind: "human_gate", name: "Host check", agent_id: null, allowed_tools: [],
    objective: "Wait for the operator's independent test evidence.", depends_on: ["source"],
    condition: { path: "nodes.source.output.verdict", operator: "equals", value: "accepted" },
    human_gate: { gate_type: "input", prompt: "Independent evidence", auto_resume: true,
      input_schema: { type: "object", properties: { decision: { type: "string" } }, required: ["decision"] } } };
  const proposed = (node: object, key: string) => executeConversationTool({ session, call: { id: key, name: "dag_propose", arguments: {
    title: session.title, objective: session.current_goal, idempotency_key: key, nodes: [source, node],
  } } });
  const blocked = await proposed({ ...gate, context_inheritance: { mode: "selected_snapshot",
    sources: [{ node_id: "source", field: "typed_output" }] } }, "control-snapshot-invalid");
  assert.equal(blocked.is_error, true);
  assert.equal(blocked.content.code, "agent_dependency_contract_invalid");
  assert.match(String(blocked.content.message), /host_check.*system.*condition.*state_input/i);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
  const valid = await proposed({ ...gate, context_inheritance: { mode: "isolated" } }, "control-state-routing");
  assert.equal(valid.is_error, false, JSON.stringify(valid.content));
  const proposal = listSessionDagProposals(session.session_id).at(-1)!;
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }), createdBy: "test" });
  assert.equal(dag.nodes[1].kind, "human_gate");
  assert.equal(dag.nodes[1].condition?.path, "nodes.source.output.verdict");
  assert.deepEqual(getAgentTask("default", dag.nodes[1].task_id)!.permission_ceiling.allowed_tools, []);
});

test("dag_status reads the canonical proposal graph in its own Session without creating or starting work", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Read plan", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a reviewable durable DAG for local offline analysis; wait for client approval.";
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "read-plan-create", name: "dag_propose", arguments: {
    title: session.title, objective: session.current_goal, idempotency_key: "read-plan-create", nodes: [{
      node_id: "analysis", name: "Analysis", kind: "agent_task", agent_id: "conversation-worker", role: "worker",
      depends_on: [], allowed_tools: [], evidence_mode: "mixed", objective: "Analyze supplied local inputs without browsing.",
    }],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = listSessionDagProposals(session.session_id).at(-1)!;
  const read = (owner: typeof session, args: Record<string, unknown>, id: string) => executeConversationTool({ session: owner,
    call: { id, name: "dag_status", arguments: args } });
  const result = await read(session, { proposal_id: proposal.proposal_id }, "read-plan-current");
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  assert.deepEqual((result.content.proposal as Record<string, unknown>).dag_definition, proposal.dag_definition);
  assert.equal((result.content.proposal as Record<string, unknown>).compiled_agent_dag_id, null);
  assert.equal(getDagProposal(session.session_id, proposal.proposal_id)!.status, "review_ready");
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
  assert.match(buildConversationWorldState(session).text, /"read_tool":"dag_status","read_arguments":\{"proposal_id"/);
  assert.doesNotMatch(buildConversationWorldState(session).text, /Read the source action with tool_result_read/);
  const other = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  assert.equal((await read(other, { proposal_id: proposal.proposal_id }, "read-plan-foreign")).content.code, "dag_proposal_not_found");
  assert.equal((await read(session, { proposal_id: proposal.proposal_id, dag_id: "other" }, "read-plan-mixed")).content.code, "invalid_request");
  assert.equal((await read(session, {}, "read-plan-empty")).content.code, "invalid_request");
});

test("a completed-DAG proposal is no longer an actionable route", () => {
  const proposal = (compiled_agent_dag_id: string | null) =>
    ({ compiled_agent_dag_id } as DagProposalRecord);
  const dagStatus = (dagId: string) => {
    if (dagId === "done") return "completed";
    if (dagId === "failed") return "failed";
    if (dagId === "cancelled") return "cancelled";
    if (dagId === "running") return "running";
    return null;
  };

  const proposals = [
    proposal("done"),
    proposal("failed"),
    proposal("cancelled"),
    proposal("running"),
    proposal("missing"),
    proposal(null),
  ];

  const actionable = filterActionableDagProposals(proposals, dagStatus);
  assert.deepEqual(
    actionable.map((item) => item.compiled_agent_dag_id),
    ["running", "missing", null],
    "terminal-DAG proposals must be excluded; running/dangling/uncompiled proposals stay actionable",
  );
});

test("DAG claim verification uses session-owned durable records without requiring metadata pointers", () => {
  resetTestRoot();
  configureOrchestration();
  const session = createSession({ title: "Delegated DAG claim" });
  const other = createSession({ title: "Unrelated conversation" });
  const binding = createAgentBindingSnapshot({ agentId: "conversation-worker" });
  const makeDag = (sessionId: string, key: string) => createAgentDag({
    workspaceId: "default", sessionId, idempotencyKey: key,
    title: key, objective: "Research independently", orchestratorBinding: binding, createdBy: "test",
  });
  const dag = makeDag(session.session_id, "delegated");
  const foreignDag = makeDag(other.session_id, "foreign");
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_id, undefined);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  for (const text of [`Started Agent DAG ${dag.dag_id}.`, "已创建 Agent DAG 并开始执行。"]) {
    assert.deepEqual(guardConversationOrchestrationClaims(session.session_id, text), {
      text, rejected: false, invalidIds: [],
    });
  }
  const uniquePrefix = dag.dag_id.slice(0, -8);
  assert.equal(guardConversationOrchestrationClaims(session.session_id, `Started ${uniquePrefix}.`).rejected, false);
  for (const id of ["agent_dag_missing", foreignDag.dag_id, foreignDag.dag_id.slice(0, -8)]) {
    assert.deepEqual(guardConversationOrchestrationClaims(session.session_id, `Started Agent DAG ${id}.`).invalidIds, [id]);
  }

  // A stale or foreign pointer must not authorize another conversation's DAG.
  const empty = createSession({ title: "No DAG" });
  empty.metadata = { ...empty.metadata, latest_agent_dag_id: foreignDag.dag_id };
  saveSession(empty);
  assert.equal(guardConversationOrchestrationClaims(empty.session_id, "Started Agent DAG.").rejected, true);
  assert.equal(guardConversationOrchestrationClaims(empty.session_id, "Hello!").rejected, false);

  const sibling = makeDag(session.session_id, "second-delegation");
  const colliding = `${uniquePrefix}ffffffff`;
  sibling.dag_id = colliding === dag.dag_id ? `${uniquePrefix}eeeeeeee` : colliding;
  saveAgentDag(sibling);
  assert.equal(guardConversationOrchestrationClaims(session.session_id, `Started ${uniquePrefix}.`).rejected, true);
  assert.equal(guardConversationOrchestrationClaims(session.session_id, `Started ${dag.dag_id}.`).rejected, false);
});

test("conversation claims and status resolve a delegated DAG when the latest-DAG pointer is absent", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Delegated status", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent",
  });
  const dag = createAgentDag({
    workspaceId: "default", sessionId: session.session_id, idempotencyKey: "delegated-status",
    title: "Research", objective: "Research independently",
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "conversation-worker" }), createdBy: "test",
  });
  dag.status = "ready";
  saveAgentDag(dag);
  dag.status = "running";
  saveAgentDag(dag);
  session.current_goal = "Research independently";
  saveSession(session);
  assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_id, undefined);
  let providerTurns = 0;
  const claim = `Started Agent DAG ${dag.dag_id}.`;
  const providerFetch: typeof fetch = async () => {
    providerTurns += 1;
    return new Response(`data: ${JSON.stringify({
      model: "conversation-dag-model",
      choices: [{ delta: { content: claim }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const response = await app.locals.streamConversationTurn({
    sessionId: session.session_id, content: "Explain the approach in one sentence.",
    providerConnectionId: connection.connection_id, model: "conversation-dag-model",
    turnOwnerId: "claim-durable-owner", turnRequestId: "claim-durable-turn", onDelta: () => {},
  });
  assert.equal(response.assistantMessage.content.text, claim);
  assert.notEqual(getSession(session.session_id)?.metadata.latest_orchestrator_intent, "orchestration_claim_rejected");
  const callsBeforeStatus = providerTurns;
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id, content: "目前进度如何",
    providerConnectionId: connection.connection_id, model: "conversation-dag-model",
    turnOwnerId: "status-durable-owner", turnRequestId: "status-durable-turn", onDelta: () => {},
  });
  const text = String(result.assistantMessage.content.text);
  assert.match(text, new RegExp(dag.dag_id));
  assert.match(text, /running/);
  assert.doesNotMatch(text, /没有真实|No durable/);
  assert.equal(providerTurns, callsBeforeStatus, "status must read durable state without asking the Provider");
});

test("Conversation Agent cannot promote temporary delegation into a durable DAG", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Workflow suggestion only",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Build a medium feature through a worker Agent, test it, and report progress.";
  saveSession(session);

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "unauthorized-dag-proposal-call",
      name: "dag_propose",
      arguments: {
        title: "Unauthorized DAG",
        objective: session.current_goal,
        idempotency_key: "unauthorized-dag-proposal",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });

  assert.equal(proposed.is_error, true);
  assert.equal((proposed.content as { code?: string }).code, "durable_workflow_authorization_required");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
});

test("a Task set to Workflow may draft a Proposal without workflow keywords in its goal (docs/146 U-04)", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Workflow route",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Build a medium feature through a worker Agent, test it, and report progress.";
  setTaskExecutionRoutePreference(session, { mode: "workflow", source: "user" });
  saveSession(session);
  assert.equal(getTaskExecutionRoutePreference(session).mode, "workflow");

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "workflow-route-proposal-call",
      name: "dag_propose",
      arguments: {
        title: "Workflow route plan",
        objective: session.current_goal,
        idempotency_key: "workflow-route-proposal",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });

  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  const proposal = listSessionDagProposals(session.session_id)[0];
  const generated = proposal.dag_definition?.nodes.find((node) => node.node_id === "role_test");
  assert.ok(generated);
  assert.deepEqual(generated.metadata.capabilities, {});
  assert.notEqual(proposal.metadata.capability_plan_status, "ready");
  assert.equal((proposed.content.proposal as Record<string, unknown>).capability_gap_required, true);
  assert.match(String((proposed.content.proposal as Record<string, unknown>).next_action), /Execution is blocked/);
});

test("a persisted Workflow decision keeps dag_propose authorized after a clarification turn (docs/146 U-04)", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Clarified workflow",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  // The reply to a clarification question replaced the goal text; the turn
  // that asked for a plan persisted its orchestration decision.
  session.current_goal = "Two competitors: Alpha and Beta. Summarise pricing in a table.";
  session.metadata = { ...session.metadata, orchestration_decision: { mode: "dynamic", requires_dag: true } };
  saveSession(session);

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "persisted-decision-proposal-call",
      name: "dag_propose",
      arguments: {
        title: "Pricing research",
        objective: session.current_goal,
        idempotency_key: "persisted-decision-proposal",
        nodes: [{
          node_id: "research",
          name: "Research",
          kind: "agent_task",
          objective: "Research competitor pricing.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });

  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
});

test("explicit newer user revision replaces only an unconfirmed plan and ordinary retries converge", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Explicit plan revision", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG for research.";
  saveSession(session);
  const args = { title: "Research", objective: session.current_goal, idempotency_key: "first-plan", nodes: [{
    node_id: "research", name: "Research", kind: "agent_task", objective: "Return design evidence.",
    agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated",
  }] };
  const call = async (id: string, argumentsValue = args) => executeConversationTool({ session, call: { id, name: "dag_propose", arguments: argumentsValue } });
  const first = await call("first");
  assert.equal(first.is_error, false);
  const firstId = String((first.content.proposal as Record<string, unknown>).proposal_id);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Explain the current plan." }, created_at: new Date(Date.now() + 1000).toISOString() });
  const ordinary = await call("ordinary", { ...args, idempotency_key: "ordinary" });
  assert.equal(ordinary.content.created, false);
  assert.equal((ordinary.content.proposal as Record<string, unknown>).proposal_id, firstId);
  const revision = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "修订当前提案，仅修改任务描述，不执行。" }, created_at: new Date(Date.now() + 2000).toISOString() });
  const invalid = await call("invalid-revision", { ...args, idempotency_key: "invalid-revision", nodes: [{ ...args.nodes[0], kind: "invented" }] });
  assert.equal(invalid.is_error, true);
  assert.equal(getDagProposal(session.session_id, firstId)?.status, "review_ready");
  const changed = await call("changed", { ...args, idempotency_key: "changed", nodes: [{ ...args.nodes[0], objective: "Return revised design evidence." }] });
  assert.equal(changed.is_error, false, JSON.stringify(changed.content));
  assert.equal(changed.content.created, true);
  const changedId = String((changed.content.proposal as Record<string, unknown>).proposal_id);
  const proposal = getDagProposal(session.session_id, changedId)!;
  assert.equal(proposal.source_message_id, revision.message_id);
  assert.equal(proposal.supersedes_proposal_id, firstId);
  assert.equal(getDagProposal(session.session_id, firstId)?.superseded_by_proposal_id, changedId);
  assert.equal(getDagProposal(session.session_id, firstId)?.status, "superseded");
  assert.deepEqual(proposal.dag_definition?.nodes[0].depends_on, []);
  assert.deepEqual(proposal.dag_definition?.nodes[0].allowed_tools, []);
  const sameTurn = await call("same-turn", { ...args, idempotency_key: "same-turn" });
  assert.equal(sameTurn.content.created, false);
  assert.equal((sameTurn.content.proposal as Record<string, unknown>).proposal_id, changedId);
  updateDagProposal(session.session_id, changedId, (current) => ({ ...current, status: "confirmed" }));
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "修订当前提案。" }, created_at: new Date(Date.now() + 3000).toISOString() });
  const confirmed = await call("confirmed", { ...args, idempotency_key: "confirmed" });
  assert.equal(confirmed.content.created, false);
  assert.equal(getDagProposal(session.session_id, changedId)?.status, "confirmed");
});

test("counted parallel-Agent work rejects separate top-level delegation fallback", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Parallel research",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "\u5e76\u884c\u5f003\u4e2aagent\u540c\u65f6\u8c03\u7814\u56fd\u5185\u5916\u513f\u7ae5\u7ed8\u672capp";
  saveSession(session);

  const delegated = await executeConversationTool({
    session,
    call: {
      id: "parallel-delegate-fallback",
      name: "delegate_task",
      arguments: {
        name: "Domestic research",
        objective: "Research domestic products.",
        agent_id: "conversation-worker",
        idempotency_key: "parallel-delegate-fallback",
      },
    },
  });

  assert.equal(delegated.is_error, true);
  assert.equal((delegated.content as { code?: string }).code, "durable_dag_proposal_required");
});

for (const request of ["流程图的节点看起来不太对，正常应该是人工审核不过之后，返还给前端/后端开发来进行返工，然后再继续走review流程", "那重新生成Proposal了吗", "Change the rejection branch so development runs before review."]) {
  test(`a targeted proposal revision persists without relying on revision keywords: ${request}`, async () => {
    resetTestRoot();
    const connection = configureOrchestration();
    const session = createSession({ title: "Revision ownership", provider_connection_id: connection.connection_id,
      model: "conversation-dag-model", agent_id: "default-agent" });
    session.current_goal = "Create a DAG for research.";
    saveSession(session);
    const args = { title: "Research", objective: session.current_goal, idempotency_key: "revision-owner-first", nodes: [{
      node_id: "research", name: "Research", kind: "agent_task", objective: "Return design evidence.",
      agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated",
    }] };
    const first = await executeConversationTool({ session, call: { id: "original", name: "dag_propose", arguments: args } });
    const firstId = String((first.content.proposal as Record<string, unknown>).proposal_id);
    const unauthorized = await executeConversationTool({ session, call: { id: "same-turn-revision", name: "dag_propose",
      arguments: { ...args, idempotency_key: "same-turn-revision", supersedes_proposal_id: firstId } } });
    assert.equal(unauthorized.is_error, true);
    assert.equal(unauthorized.content.code, "dag_proposal_revision_conflict");
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: request },
      created_at: new Date(Date.now() + 1000).toISOString() });
    const revisedArgs = { ...args, idempotency_key: "revision-owner-updated", nodes: [{ ...args.nodes[0], objective: "Return revised implementation evidence." }] };
    const suppressed = await executeConversationTool({ session, call: { id: "missing-target", name: "dag_propose", arguments: revisedArgs } });
    assert.equal(suppressed.is_error, true, "A changed graph must not silently converge to the unchanged plan");
    assert.equal(suppressed.content.code, "dag_proposal_revision_required");
    assert.match(String(suppressed.content.message), new RegExp(firstId));
    const targeted = { ...revisedArgs, supersedes_proposal_id: firstId };
    const invalid = await executeConversationTool({ session, call: { id: "invalid-targeted", name: "dag_propose", arguments: {
      ...targeted, idempotency_key: "invalid-targeted", nodes: [{ ...revisedArgs.nodes[0], kind: "invented" }],
    } } });
    assert.equal(invalid.is_error, true);
    assert.equal(getDagProposal(session.session_id, firstId)?.status, "review_ready");
    const revised = await executeConversationTool({ session, call: { id: "targeted", name: "dag_propose", arguments: targeted } });
    assert.equal(revised.is_error, false, JSON.stringify(revised.content));
    assert.equal(revised.content.created, true);
    assert.equal(revised.content.revision_applied, true);
    const revisedId = String((revised.content.proposal as Record<string, unknown>).proposal_id);
    assert.notEqual(revisedId, firstId);
    assert.equal(getDagProposal(session.session_id, firstId)?.status, "superseded");
    assert.equal(getDagProposal(session.session_id, revisedId)?.supersedes_proposal_id, firstId);
    assert.equal(getDagProposal(session.session_id, revisedId)?.dag_definition?.nodes[0].objective, revisedArgs.nodes[0].objective);
    assert.match(buildConversationWorldState(session).text, new RegExp(revisedId));
    const compacted = compactToolResultContent(revised.content, "dag_propose");
    assert.equal(compacted.revision_applied, true);
    assert.equal((compacted.proposal as Record<string, unknown>).supersedes_proposal_id, firstId);
    const replay = await executeConversationTool({ session, call: { id: "targeted-replay", name: "dag_propose", arguments: targeted } });
    assert.equal(replay.is_error, false);
    assert.equal(replay.content.created, false);
    assert.equal(listSessionDagProposals(session.session_id).length, 2);
    assert.equal(listAgentDags("default", session.session_id).length, 0);
    const stale = await executeConversationTool({ session, call: { id: "stale", name: "dag_propose", arguments: { ...targeted, idempotency_key: "stale-revision" } } });
    assert.equal(stale.is_error, true);
    assert.equal(stale.content.code, "dag_proposal_revision_conflict");
    updateDagProposal(session.session_id, revisedId, current => ({ ...current, status: "confirmed" }));
    const confirmed = await executeConversationTool({ session, call: { id: "confirmed-target", name: "dag_propose",
      arguments: { ...targeted, idempotency_key: "confirmed-target", supersedes_proposal_id: revisedId } } });
    assert.equal(confirmed.is_error, true);
    assert.equal(confirmed.content.code, "dag_proposal_revision_conflict");
  });
}

test("dag_propose exposes a provider-compatible schema and enforces one execution source", async () => {
  const schema = getConversationToolDefinitions().find((tool) => tool.name === "dag_propose")?.input_schema;
  assert.ok(schema);
  assert.equal("anyOf" in schema!, false);
  const outputContract = (schema!.properties as { nodes: { items: { properties: { output_contract: { properties: { expected_artifacts: { type: string } }; additionalProperties: boolean; description: string } } } } }).nodes.items.properties.output_contract;
  assert.equal(outputContract.properties.expected_artifacts.type, "array");
  assert.equal(outputContract.additionalProperties, true);
  assert.match(outputContract.description, /real file creation/);

  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Parallel proposal",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Run 3 agents in parallel to research domestic, global, and category trends.";
  saveSession(session);
  const nodes = ["domestic", "global", "trends"].map((nodeId) => ({
    node_id: nodeId,
    name: `${nodeId} research`,
    kind: "agent_task",
    objective: `Research ${nodeId} products and return evidence.`,
    agent_id: "conversation-worker",
    role: "worker",
    depends_on: [],
    allowed_tools: [],
  }));

  const invalid = await executeConversationTool({
    session,
    call: {
      id: "parallel-proposal-invalid",
      name: "dag_propose",
      arguments: {
        title: "Invalid proposal",
        objective: session.current_goal,
        idempotency_key: "parallel-proposal-invalid",
        template_id: "some-template",
        nodes,
      },
    },
  });
  assert.equal(invalid.is_error, true);
  assert.equal((invalid.content as { code?: string }).code, "invalid_arguments");

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "parallel-proposal-valid",
      name: "dag_propose",
      arguments: {
        title: "Parallel research proposal",
        objective: session.current_goal,
        idempotency_key: "parallel-proposal-valid",
        nodes,
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = listSessionDagProposals(session.session_id)[0];
  assert.equal(proposal?.dag_definition?.nodes.length, 3);
  assert.deepEqual(proposal?.dag_definition?.nodes.map((node) => node.depends_on), [[], [], []]);
});

test("Auto keeps a structurally incomplete durable DAG Proposal out of review", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Auto durable workflow",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Run research and implementation in parallel with checkpoints, independent review, and restart recovery.";
  saveSession(session);

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "auto-durable-proposal-call",
      name: "dag_propose",
      arguments: {
        title: "Auto durable proposal",
        objective: session.current_goal,
        idempotency_key: "auto-durable-proposal",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature and return evidence for review.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });

  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]?.status, "draft");
  assert.ok((proposals[0]?.warnings.length || 0) > 0);
  assert.equal((proposed.content as { reviewable?: boolean }).reviewable, false);
  assert.match(String((proposed.content.proposal as { next_action?: string }).next_action), /draft cannot be confirmed/);
  assert.match(String((proposed.content.proposal as { next_action?: string }).next_action), /call dag_propose again/);
  assert.equal(proposals[0]?.compiled_agent_dag_id, null);
});

test("a missing artifact declaration gives actionable repair feedback and a corrected draft becomes reviewable", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({ agentId: "conversation-artifact-main", name: "Artifact Main Agent", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "conversation-dag-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["dag_propose", "dag_status", "text_file_create"], denied_tools: [], max_tool_rounds: 2 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  upsertAgentDefinition({ agentId: "conversation-writer", name: "Conversation Writer", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "conversation-dag-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["text_file_create"], denied_tools: [], max_tool_rounds: 2 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } });
  const session = createSession({ title: "Artifact declaration repair", provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "conversation-artifact-main" });
  session.current_goal = "Create a DAG and produce a downloadable city-summary-e2e.md file.";
  saveSession(session);
  const node = { node_id: "report", name: "Report", kind: "agent_task", objective: "Call text_file_create to generate city-summary-e2e.md and return download_url.", agent_id: "conversation-writer", role: "worker", depends_on: [], allowed_tools: ["text_file_create"] };
  const first = await executeConversationTool({ session, call: { id: "artifact-draft", name: "dag_propose", arguments: { title: "Artifact draft", objective: session.current_goal, idempotency_key: "artifact-draft", nodes: [{ ...node, output_contract: { output_name: "city-summary-e2e.md" } }] } } });
  assert.equal(first.is_error, false, JSON.stringify(first.content));
  assert.equal(first.content.reviewable, false);
  const conformance = first.content.intent_conformance as { gaps: string[] };
  assert.ok(conformance.gaps.some((gap) => gap.includes('output_contract.expected_artifacts: ["city-summary-e2e.md"]')));
  assert.match(String((first.content.proposal as { next_action?: string }).next_action), /draft cannot be confirmed/);
  const replay = await executeConversationTool({ session, call: { id: "artifact-draft-replay", name: "dag_propose", arguments: { title: "Artifact draft", objective: session.current_goal, idempotency_key: "artifact-draft", nodes: [{ ...node, output_contract: { output_name: "city-summary-e2e.md" } }] } } });
  assert.deepEqual((replay.content.proposal as Record<string, unknown>).intent_conformance, first.content.intent_conformance);
  assert.equal((replay.content.proposal as Record<string, unknown>).reviewable, false);
  const invalid = await executeConversationTool({ session, call: { id: "all-schema-errors", name: "dag_propose", arguments: {
    title: "Invalid", objective: session.current_goal, idempotency_key: "invalid", autonomy_mode: "autopilot", agent_version: 1,
    nodes: [{ ...node, kind: undefined }] } } });
  assert.equal(invalid.is_error, true);
  assert.match(String(invalid.content.message), /autonomy_mode/);
  assert.match(String(invalid.content.message), /agent_version/);
  assert.match(String(invalid.content.message), /kind/);
  assert.match(String(invalid.content.message), /Move autonomy_mode, acceptance_criteria and verification_steps into the applicable nodes/);
  const second = await executeConversationTool({ session, call: { id: "artifact-repaired", name: "dag_propose", arguments: { title: "Artifact repaired", objective: session.current_goal, idempotency_key: "artifact-repaired", nodes: [{ ...node, output_contract: { expected_artifacts: ["city-summary-e2e.md"] } }] } } });
  assert.equal(second.is_error, false, JSON.stringify(second.content));
  assert.equal(second.content.reviewable, true, JSON.stringify(second.content));
  const projection = second.content.proposal as { proposal_id: string; next_action: string };
  assert.match(projection.next_action, /Wait for the user to confirm/);
  assert.equal(getDagProposal(session.session_id, projection.proposal_id)?.status, "review_ready");
  const firstProjection = first.content.proposal as { proposal_id: string };
  assert.equal(getDagProposal(session.session_id, firstProjection.proposal_id)?.status, "superseded");
  const workspaceSession = createSession({ title: "Workspace artifact", provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "conversation-artifact-main" });
  workspaceSession.current_goal = "创建一个 DAG，生成 city-summary-e2e.md 并实际写入任务工作区。";
  saveSession(workspaceSession);
  const workspaceDraft = await executeConversationTool({ session: workspaceSession, call: { id: "workspace-artifact", name: "dag_propose", arguments: { title: "Workspace artifact", objective: workspaceSession.current_goal, idempotency_key: "workspace-artifact", nodes: [{ ...node, output_contract: { expected_artifacts: ["city-summary-e2e.md"] } }] } } });
  assert.equal(workspaceDraft.is_error, false, JSON.stringify(workspaceDraft.content));
  assert.equal(workspaceDraft.content.reviewable, true, JSON.stringify(workspaceDraft.content));
  const adjacent = createSession({ title: "Adjacent filename", provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "conversation-artifact-main" });
  adjacent.current_goal = "创建一个DAG，生成一个可下载文件city-summary-e2e.md，不能写工作区。";
  saveSession(adjacent);
  const adjacentResult = await executeConversationTool({ session: adjacent, call: { id: "adjacent-filename", name: "dag_propose", arguments: {
    title: "Adjacent", objective: adjacent.current_goal, idempotency_key: "adjacent", nodes: [{ ...node,
      output_contract: { required_download_extension: "md", expected_artifacts: ["city-summary-e2e.md"] } }] } } });
  assert.equal(adjacentResult.is_error, false, JSON.stringify(adjacentResult.content));
  assert.deepEqual(listSessionDagProposals(adjacent.session_id)[0]?.dag_definition?.nodes[0].output_contract.expected_artifacts, ["city-summary-e2e.md"]);
});

test("a conformance-failed draft is superseded by a corrected dag_propose instead of blocking it", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Draft redraft supersede",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Run research and implementation in parallel with checkpoints, independent review, and restart recovery.";
  saveSession(session);

  const first = await executeConversationTool({
    session,
    call: {
      id: "draft-redraft-first",
      name: "dag_propose",
      arguments: {
        title: "First (incomplete) durable proposal",
        objective: session.current_goal,
        idempotency_key: "draft-redraft-first",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature and return evidence for review.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(first.is_error, false, JSON.stringify(first.content));
  const firstId = String((first.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.equal(getDagProposal(session.session_id, firstId)?.status, "draft");

  const second = await executeConversationTool({
    session,
    call: {
      id: "draft-redraft-second",
      name: "dag_propose",
      arguments: {
        title: "Corrected durable proposal",
        objective: session.current_goal,
        idempotency_key: "draft-redraft-second",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature and return evidence for review.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(second.is_error, false, JSON.stringify(second.content));
  assert.equal((second.content as { created?: boolean }).created, true);
  assert.equal((second.content as { converged?: boolean }).converged, false);
  const secondId = String((second.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.notEqual(secondId, firstId);

  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(proposals.length, 2);
  const superseded = getDagProposal(session.session_id, firstId)!;
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.superseded_by_proposal_id, secondId);
  const replacement = getDagProposal(session.session_id, secondId)!;
  assert.equal(replacement.supersedes_proposal_id, firstId);
});

test("a conversation-only human input workflow inherits neither command tools nor file delivery", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({ agentId: "default-agent", name: "Main with command capability", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id,
      model: "conversation-dag-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["workspace_run_command", "text_file_create", "spreadsheet_create", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: true, write: true, allowed_project_ids: [] },
  } });
  const session = createSession({ title: "Conversation-only input", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "创建可审阅 DAG 提案：brief 整理公告要素，confirm_time 人工填写维护时间，final_notice 定稿。最终给出不超过120字的中文公告及3项核对清单。只在会话输出，不联网、不操作浏览器、不读写文件、不运行命令。";
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "human-input-proposal", name: "dag_propose", arguments: {
    title: session.title, objective: session.current_goal, idempotency_key: "conversation-only-human-input", nodes: [
      { node_id: "brief", name: "公告要素", kind: "agent_task", agent_id: "conversation-worker",
        objective: "整理公告要素，在会话输出。", depends_on: [], allowed_tools: [] },
      { node_id: "confirm_time", name: "人工填写维护时间", kind: "human_gate", objective: "等待用户填写时间。", depends_on: ["brief"],
        human_gate: { gate_type: "input", prompt: "填写维护时间", input_schema: { type: "object",
          properties: { maintenance_window: { type: "string", minLength: 1 } }, required: ["maintenance_window"] }, auto_resume: true } },
      { node_id: "final_notice", name: "定稿公告", kind: "agent_task", agent_id: "conversation-worker", depends_on: ["brief", "confirm_time"],
        objective: "读取人工输入，在会话输出公告及三项核对清单。禁止联网、操作浏览器、读写文件、运行命令及生成下载文件。", allowed_tools: ["agent_dependency_result_read"] },
    ],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposal = listSessionDagProposals(session.session_id)[0]!;
  assert.equal(proposal.status, "review_ready", JSON.stringify(proposed.content));
  assert.equal(proposal.metadata.capability_gap_count, 0);
  assert.deepEqual(proposal.dag_definition!.nodes[1]!.allowed_tools, []);
  assert.equal(proposal.dag_definition!.nodes[2]!.output_contract.required_download_extension, undefined);
});

test("explicit workflow review creates a dynamic Proposal when no template is published", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Dynamic workflow review",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Create a durable workflow to research, implement, test, and review a medium feature.";
  saveSession(session);

  const server = await startTestServer();
  try {
    const proposed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals`, {});
    assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
    assert.equal(proposed.body.proposal.status, "review_ready");
    assert.equal(proposed.body.proposal.orchestration_decision.mode, "dynamic");
    assert.equal(proposed.body.proposal.orchestration_decision.selected_template_id, null);
    assert.equal(proposed.body.proposal.compiled_agent_dag_id, null);
    assert.equal(
      proposed.body.proposal.warnings.some((warning: string) => warning.includes("Missing required input: goal")),
      false,
    );
    assert.equal(getAgentDag("default", proposed.body.proposal.compiled_agent_dag_id || "missing"), null);
  } finally {
    await server.close();
  }
});

test("Desktop conversational confirmation requires an explicit Proposal approval action", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Conversation DAG transition",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Create a DAG Workflow to build a medium feature through a worker Agent and report progress.";
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "conversation-dag-proposal-call",
      name: "dag_propose",
      arguments: {
        title: "Conversation DAG",
        objective: session.current_goal,
        idempotency_key: "conversation-dag-proposal",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.equal(getDagProposal(session.session_id, proposalId)?.status, "review_ready");
  const projectionServer = await startTestServer();
  try {
    const detail = await getJson(`${projectionServer.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.session.workspace_state.stage, "confirm");
    assert.equal(detail.body.session.workspace_state.needs_confirmation, true);
    assert.equal(detail.body.session.workspace_state.latest_proposal_id, proposalId);
    assert.equal(detail.body.session.workspace_state.latest_proposal_status, "review_ready");
    assert.equal(detail.body.session.workspace_state.next_recommended_action, "confirm");
  } finally {
    await projectionServer.close();
  }

  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream === true) {
      return new Response([
        'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Completed the assigned work."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      model: "conversation-dag-model",
      choices: [{ message: { role: "assistant", content: "Completed the assigned work." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "确认",
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "desktop-e2e-test",
    turnRequestId: "desktop-e2e-confirm",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  const persistedSession = getSession(session.session_id)!;
  assert.equal(persistedSession.metadata.latest_agent_dag_id, undefined);
  assert.equal(getDagProposal(session.session_id, proposalId)?.status, "review_ready");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
  assert.equal(getAgentDag("default", "missing"), null);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(result.assistantMessage.content.linked_run_id, undefined);
  assert.match(deltas.join(""), new RegExp(proposalId));
  assert.match(deltas.join(""), /explicit Proposal approval action|Proposal 审批界面/u);
  assert.doesNotMatch(deltas.join(""), /run_fictional|agent_run_fictional/);

  const statusDeltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "目前进度如何",
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "desktop-e2e-status-test",
    turnRequestId: "desktop-e2e-status",
    onDelta: (delta: string) => { statusDeltas.push(delta); },
  });
  assert.match(statusDeltas.join(""), new RegExp(proposalId));
  assert.match(statusDeltas.join(""), /review_ready|等待确认/u);
  assert.doesNotMatch(statusDeltas.join(""), /run_fictional|agent_run_fictional/);
});

test("dynamic dag_propose enriches contracts without expanding an explicit dependency topology", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Dynamic role contract proposal",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Create a release-ready workflow with architecture, frontend, core implementation, testing, documentation, and reviewer roles.";
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "dynamic-role-contract-proposal",
      name: "dag_propose",
      arguments: {
        title: "Role contract proposal",
        objective: session.current_goal,
        idempotency_key: "dynamic-role-contract-proposal",
        nodes: [
          { node_id: "frontend", name: "Frontend", kind: "agent_task", objective: session.current_goal, agent_id: "conversation-worker", role: "worker", depends_on: [], output_contract: { summary: "generic" } },
          { node_id: "review", name: "Reviewer", kind: "reviewer", objective: session.current_goal, agent_id: "conversation-reviewer", role: "reviewer", depends_on: ["frontend"], output_contract: { summary: "generic" } },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  const definition = proposal.dag_definition;
  assert.ok(definition);
  const executable = definition.nodes.filter((node) => node.kind !== "end");
  assert.deepEqual(executable.map((node) => node.metadata.planner_node_role), ["frontend", "review"]);
  assert.equal(new Set(executable.map((node) => node.objective)).size, executable.length);
  assert.equal(executable.every((node) => (node.acceptance_criteria || []).length > 0 && (node.verification_steps || []).length > 0), true);
  const byRole = new Map(executable.map((node) => [String(node.metadata.planner_node_role), node]));
  assert.deepEqual(byRole.get("frontend")?.depends_on, []);
  assert.deepEqual(byRole.get("review")?.depends_on, [byRole.get("frontend")?.node_id]);
  assert.deepEqual(definition.edges.map((edge) => [edge.from_node_id, edge.to_node_id]), [["frontend", "review"]]);
  assert.equal(proposal.status, "review_ready");
});

for (const fault of ["cycle", "dependency", "duplicate", "route", "output_schema", "initial_state", "empty", "unbound"] as const) {
test(`dag_propose rejects ${fault} before review and exposes an actionable validation code`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to transform supplied notes without browsing.";
  saveSession(session);
  const node = { node_id: "A", name: "A", kind: "agent_task", objective: "Transform supplied notes without browsing.",
    agent_id: "conversation-worker", role: "worker", depends_on: [] as string[], allowed_tools: [] };
  const nodes: Array<Record<string, unknown>> = [node, { ...node, node_id: "B", name: "B", depends_on: ["A"] }];
  const extra: Record<string, unknown> = {};
  const codes = { cycle: "dag_definition_cycle", dependency: "dag_definition_dependency_invalid",
    duplicate: "dag_definition_node_duplicate", route: "dag_definition_route_port_invalid",
    output_schema: "agent_contract_schema_invalid", initial_state: "agent_contract_validation_failed", empty: "dag_definition_empty",
    unbound: "dag_definition_agent_missing" };
  if (fault === "cycle") nodes[0].depends_on = ["B"];
  if (fault === "dependency") nodes[1].depends_on = ["missing"];
  if (fault === "duplicate") nodes[1].node_id = "A";
  if (fault === "route") extra.edges = [{ from_node_id: "A", from_port: "report", to_node_id: "B" }];
  if (fault === "output_schema") nodes[0].output_contract = { type: "invalid-schema-type" };
  if (fault === "initial_state") {
    extra.state_schema = { type: "object", properties: { count: { type: "integer" } } };
    extra.initial_state = { count: "not-an-integer" };
  }
  if (fault === "empty") nodes.splice(0, nodes.length, { ...node, kind: "end" });
  if (fault === "unbound") for (const entry of nodes) delete entry.agent_id;
  const failed = await executeConversationTool({ session, call: { id: `invalid-${fault}`, name: "dag_propose", arguments: {
    title: "Invalid proposal", objective: session.current_goal, idempotency_key: fault, nodes, ...extra,
  } } });
  assert.equal(failed.is_error, true);
  assert.equal(failed.content.code, codes[fault], JSON.stringify(failed.content));
  assert.doesNotMatch(String(failed.content.message), /could not complete safely/);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default").length, 0);
});
}

test("a corrected Provider proposal resolves topology failure without a false completion warning", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  const objective = "Create a DAG Workflow for two serial transformations of supplied notes without browsing; do not start it.";
  let rounds = 0;
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    rounds += 1;
    if (rounds === 2) assert.match(String(init?.body), /dag_definition_cycle/);
    if (rounds <= 2) {
      const base = { kind: "agent_task", objective: "Transform supplied notes without browsing.",
        agent_id: "conversation-worker", role: "worker", allowed_tools: [] };
      const args = { title: "Serial transform", objective, idempotency_key: "provider-corrected-topology", nodes: [
        { ...base, node_id: "A", name: "A", depends_on: rounds === 1 ? ["B"] : [] },
        { ...base, node_id: "B", name: "B", depends_on: ["A"] },
      ] };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0,
        id: `proposal-${rounds}`, type: "function", function: { name: "dag_propose", arguments: JSON.stringify(args) } }] },
        finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "The proposal is ready for review." },
      finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: objective,
    providerConnectionId: connection.connection_id, model: "conversation-dag-model", onDelta: () => {} });
  assert.equal(rounds, 3);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "satisfied");
  assert.deepEqual(result.assistantMessage.content.completion_contract?.failed_action_ids, []);
  assert.equal(listAgentDags("default").length, 0);
});

test("an empty final Provider reply preserves the current review-ready proposal without failing its checkpoint", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  const objective = "Create a DAG Proposal for two serial offline transformations; do not start it.";
  let rounds = 0;
  const app = createApp({ conversation: { fetchImpl: async () => {
    rounds += 1;
    const args = { title: "Saved before empty reply", objective, idempotency_key: "proposal-before-empty-reply", nodes: [
      { node_id: "first", name: "First", kind: "agent_task", objective: "Transform supplied notes without browsing.", agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: [] },
      { node_id: "second", name: "Second", kind: "agent_task", objective: "Refine the supplied transformation without browsing.", agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: ["first"] },
    ] };
    const delta = rounds === 1 ? { tool_calls: [{ index: 0, id: "saved-proposal", type: "function", function: { name: "dag_propose", arguments: JSON.stringify(args) } }] } : {};
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: rounds === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: objective,
    providerConnectionId: connection.connection_id, model: "conversation-dag-model", onDelta: () => {} });
  assert.equal(rounds, 2, "do not regenerate a plan that is already saved");
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(listSessionDagProposals(session.session_id)[0]?.status, "review_ready");
  assert.equal(listAgentDags("default").length, 0, "an empty reply must never approve or dispatch the proposal");
  const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(checkpoint.status, "waiting_human");
  assert.ok(!checkpoint.transitions.some(entry => entry.status === "failed"));
  assert.equal(getSession(session.session_id)?.status, "waiting_human");
  assert.match(result.assistantMessage.content.text, /saved.*review|review.*saved/iu);
  assert.doesNotMatch(result.assistantMessage.content.text, /No workflow was created|Invalid TaskCheckpoint transition/iu);
});

test("a fresh plan revision does not reuse an interrupted turn's confirmation route", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ initial_message: "Create a DAG Workflow to transform supplied notes without browsing.", provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  const proposal = await executeConversationTool({ session, call: { id: "pending-plan", name: "dag_propose", arguments: {
    title: "Pending plan", objective: "Transform supplied notes without browsing", idempotency_key: "pending-plan",
    nodes: [{ node_id: "transform", name: "Transform", kind: "agent_task", objective: "Transform the supplied notes", agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: [] }],
  } } });
  assert.equal(proposal.is_error, false, JSON.stringify(proposal.content));
  const requestedTools: string[][] = [];
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requestedTools.push((body.tools || []).map((tool: { function: { name: string } }) => tool.function.name));
    const message = { role: "assistant", content: "Immutable evidence records verified results." };
    return body.stream ? new Response(`data: ${JSON.stringify({ choices: [{ delta: message, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ choices: [{ message, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, content: "Explain immutable workflow evidence without running any workflow.", onDelta: () => {} });
  const completed = getLatestTaskCheckpoint(session.session_id)!;
  assert.ok(completed.route_profile);
  const persisted = getSession(session.session_id)!;
  const checkpoint = beginTaskCheckpoint({ session: persisted, sourceUserMessageId: completed.source_user_message_id });
  const routed = updateTaskCheckpointRouteProfile(checkpoint, { ...completed.route_profile!, source_user_message_id: checkpoint.source_user_message_id });
  transitionTaskCheckpoint(routed, { status: "resumable", reason: "provider_interrupted", autoResumeEligible: false });
  persisted.status = "draft";
  saveSession(persisted, { recovery: true });
  persisted.status = "waiting_human";
  persisted.metadata = { ...persisted.metadata, latest_orchestrator_intent: "ask_confirm" };
  saveSession(persisted);
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "修订待审批计划：把 reconcile、review、deliver 固定为指定模型，使用 reviewer Agent task-agent-review；保留原有节点，并重新提交完整计划。", onDelta: () => {} });
  assert.notEqual(getLatestTaskCheckpoint(session.session_id)?.source_user_message_id, completed.source_user_message_id);
  assert.doesNotMatch(String(result.assistantMessage.content.fallback_reason || ""), /requires the explicit Proposal approval action/);
  assert.doesNotMatch(String(result.assistantMessage.content.text || ""), /当前没有待确认的 DAG Proposal/);
  assert.ok(requestedTools.at(-1)?.includes("dag_propose"), "the main planner can directly revise its Proposal");
  assert.ok(!requestedTools.at(-1)?.includes("delegate_task"), "a plan edit must not create an incidental execution DAG");
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("a corrected Provider revision resolves only its rejected graph and persists a replacement", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to transform supplied notes without browsing; do not start it.";
  saveSession(session);
  const args = { title: "Notes", objective: session.current_goal, idempotency_key: "before-revision", nodes: [{
    node_id: "transform", name: "Transform", kind: "agent_task", objective: "Transform supplied notes without browsing.",
    agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: [],
  }] };
  const first = await executeConversationTool({ session, call: { id: "original", name: "dag_propose", arguments: args } });
  const firstId = String((first.content.proposal as Record<string, unknown>).proposal_id);
  await new Promise(resolve => setTimeout(resolve, 5));
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Change the task to extract dates instead." } });
  let rounds = 0;
  const result = await streamProviderConversationReply({ session, messages: listSessionMessages(session.session_id), memoryRecall: false,
    allowedToolNames: ["dag_propose"], onDelta: () => {}, fetchImpl: async (_url, init) => {
    rounds += 1;
    if (rounds === 2) {
      const messages = JSON.parse(String(init?.body)).messages;
      assert.ok(JSON.stringify(messages).includes("dag_proposal_revision_required"), JSON.stringify(messages.filter((message: { role: string }) => message.role === "tool")));
    }
    if (rounds <= 2) {
      const revised = { ...args, idempotency_key: `revision-round-${rounds}`, nodes: [{ ...args.nodes[0], objective: "Extract the dates from supplied notes without browsing." }],
        ...(rounds === 2 ? { supersedes_proposal_id: firstId } : {}) };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `revision-${rounds}`, type: "function",
        function: { name: "dag_propose", arguments: JSON.stringify(revised) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "The revised proposal is saved for your review." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } });
  assert.equal(rounds, 3);
  assert.equal(getDagProposal(session.session_id, firstId)?.status, "superseded");
  const current = listSessionDagProposals(session.session_id).find(proposal => proposal.status === "review_ready")!;
  assert.equal(current.supersedes_proposal_id, firstId);
  assert.equal(current.dag_definition?.nodes[0]?.objective, "Extract the dates from supplied notes without browsing.");
  assert.equal(result.evidence.completion_contract.status, "satisfied");
  assert.deepEqual(result.evidence.completion_contract.failed_action_ids, []);
  const actions = listConversationActions(session.session_id);
  const rejected = actions.find(action => action.error_code === "dag_proposal_revision_required")!;
  const saved = actions.find(action => action.result?.revision_applied === true)!;
  assert.equal(rejected.status, "failed");
  assert.equal(hasSuccessfulProposalValidationRetry(rejected, [saved]), true);
  assert.equal(hasSuccessfulProposalValidationRetry(rejected, [{ ...saved, result: { ...saved.result, revision_applied: false } }]), false);
  assert.equal(hasSuccessfulProposalValidationRetry(rejected, [{ ...saved, arguments: { ...saved.arguments, nodes: args.nodes } }]), false);
  assert.equal(hasSuccessfulProposalValidationRetry({ ...rejected, error_code: "tool_execution_failed" }, [saved]), false);
  assert.equal(listAgentDags("default").length, 0);
});

test("template dag_propose revalidates caller state and returns consistent reviewability on replay", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  seedTemplate(buildPublishedTemplate({ template_id: "proposal-state-template", nodes: [{
    id: "transform", name: "Transform", type: "agent_task", agent_profile: "conversation-worker", allowed_skills: [],
    config: { allowed_tools: [], objective: "Transform supplied notes without browsing.", output_contract: { deliverable_labels: ["Summary"] } },
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 900, parallelism: 1,
    approval_kind: null, human_input_schema: null,
  }], metadata: { legacy_workflow_compatibility: true,
    state_schema: { type: "object", properties: { count: { type: "integer" } } }, initial_state: { count: 0 } } }));
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to transform supplied notes without browsing.";
  saveSession(session);
  const args = { title: "Template", objective: session.current_goal, idempotency_key: "template-state",
    template_id: "proposal-state-template", initial_state: { count: "invalid" } };
  const propose = (argumentsValue: Record<string, unknown>) => executeConversationTool({ session,
    call: { id: "template-state", name: "dag_propose", arguments: argumentsValue } });
  const rejected = await propose(args);
  assert.equal(rejected.is_error, true);
  assert.equal(rejected.content.code, "agent_contract_validation_failed");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  const valid = { ...args, initial_state: { count: 7 } };
  const accepted = await propose(valid);
  assert.equal(accepted.is_error, false, JSON.stringify(accepted.content));
  assert.equal(accepted.content.reviewable, true);
  const replay = await propose(valid);
  assert.equal(replay.content.created, false);
  assert.equal(replay.content.reviewable, true);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(listAgentDags("default").length, 0);
});

test("dag_propose preserves mixed explicit edges and dependencies through confirmation", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to transform supplied notes without browsing.";
  saveSession(session);
  const node = { kind: "agent_task", objective: "Transform supplied notes without browsing.",
    agent_id: "conversation-worker", role: "worker", allowed_tools: [] };
  const result = await executeConversationTool({ session, call: { id: "partial-edges", name: "dag_propose", arguments: {
    title: "Mixed graph", objective: session.current_goal, idempotency_key: "partial-edges", nodes: [
      { ...node, node_id: "A", name: "A", depends_on: [] },
      { ...node, node_id: "B", name: "B", depends_on: [] },
      { ...node, node_id: "summary", name: "Summary", depends_on: ["A", "B"], execution_purpose: "synthesis", requires_upstream_evidence: true },
    ], edges: [{ from_node_id: "A", to_node_id: "summary" }],
  } } });
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  const proposal = listSessionDagProposals(session.session_id)[0];
  const pairs = proposal.dag_definition!.edges.map((edge) => [edge.from_node_id, edge.to_node_id]);
  assert.deepEqual(pairs, [["A", "summary"], ["B", "summary"]]);
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }), createdBy: "test" });
  const summary = compiled.nodes.find((entry) => entry.definition_node_id === "summary")!;
  assert.equal(summary.depends_on.length, 2);
  assert.equal(compiled.edges.filter((edge) => edge.to_node_id === summary.node_id).length, 2);
});

test("dag_propose accepts declared shorthand route outcomes and preserves custom edges", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to route supplied notes without browsing.";
  saveSession(session);
  const node = { kind: "agent_task", objective: "Transform supplied notes without browsing.",
    agent_id: "conversation-worker", role: "worker", allowed_tools: [] };
  const result = await executeConversationTool({ session, call: { id: "shorthand-route", name: "dag_propose", arguments: {
    title: "Custom route", objective: session.current_goal, idempotency_key: "shorthand-route", nodes: [
      { ...node, node_id: "A", name: "A", depends_on: [], output_contract: { outcome: "string" } },
      { ...node, node_id: "B", name: "B", depends_on: ["A"] },
    ], edges: [{ edge_id: "custom-route", from_node_id: "A", from_port: "report", to_node_id: "B" }],
  } } });
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  const proposal = listSessionDagProposals(session.session_id)[0];
  assert.equal(proposal.dag_definition!.edges.length, 1);
  assert.equal(proposal.dag_definition!.edges[0].from_port, "report");
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }), createdBy: "test" });
  assert.equal(compiled.edges.length, 1);
  assert.equal(compiled.edges[0].from_port, "report");
});

test("a draft-compatible file gap cannot hide another node's hard Web validation error", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to generate report.md and research current weather.";
  saveSession(session);
  const node = { kind: "agent_task", agent_id: "conversation-worker", role: "worker", allowed_tools: [] };
  const result = await executeConversationTool({ session, call: { id: "mixed-failures", name: "dag_propose", arguments: {
    title: "Mixed failures", objective: session.current_goal, idempotency_key: "mixed-failures", nodes: [
      { ...node, node_id: "report", name: "Report", depends_on: [], objective: "Create a downloadable report.md file from supplied notes.",
        output_contract: { expected_artifacts: ["report.md"] } },
      { ...node, node_id: "research", name: "Research", depends_on: ["report"], objective: "Research current weather with live web sources.", evidence_mode: "live_verified" },
    ],
  } } });
  assert.equal(result.is_error, true, JSON.stringify(result.content));
  assert.equal(result.content.code, "agent_capability_gap");
  const issues = result.content.validation_issues as Array<{ node_id: string }>;
  assert.ok(issues.some((issue) => issue.node_id === "report"));
  assert.ok(issues.some((issue) => issue.node_id === "research"));
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
});

test("dag_propose never silently replays different inputs and revisions replace the latest proposal", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ provider_connection_id: connection.connection_id, model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow to transform supplied notes without browsing.";
  saveSession(session);
  const args = { title: "Original", objective: session.current_goal, idempotency_key: "original", nodes: [
    { node_id: "A", name: "A", kind: "agent_task", objective: "Transform supplied notes without browsing.",
      agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [] },
  ] };
  const propose = (argumentsValue: Record<string, unknown>) => executeConversationTool({ session, call: { id: "revision", name: "dag_propose", arguments: argumentsValue } });
  const first = await propose(args);
  const replay = await propose(Object.fromEntries(Object.entries(args).reverse()));
  assert.equal(replay.content.created, false);
  assert.equal(replay.content.reviewable, true);
  const conflicting = await propose({ ...args, title: "Changed" });
  assert.equal(conflicting.is_error, true);
  assert.equal(conflicting.content.code, "idempotency_key_conflict");
  assert.match(String(conflicting.content.message), /new idempotency_key/);
  for (const [key, title] of [["revision-1", "Revision 1"], ["revision-2", "Revision 2"]]) {
    const current = listSessionDagProposals(session.session_id)[0];
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "修改当前提案，更新标题。" },
      created_at: new Date(Date.parse(current.created_at) + 10).toISOString() });
    const revised = await propose({ ...args, title, idempotency_key: key });
    assert.equal(revised.content.created, true, JSON.stringify(revised.content));
    assert.equal((revised.content.proposal as { title: string }).title, title);
  }
  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(proposals.filter((proposal) => proposal.status === "review_ready").length, 1);
  assert.equal(proposals[0].title, "Revision 2");
  assert.equal((first.content.proposal as { title: string }).title, "Original");
});

test("four-city proposal repairs preserve exact routes, refresh stale research gaps, and distinguish synthesis from live research", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({ agentId: "city-main", name: "City coordinator", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "conversation-dag-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["web_search", "web_fetch", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 24 },
    skill_policy: { locked_skills: [], dynamic_activation: false, denied_skills: [] },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const session = createSession({ title: "Four cities", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "city-main" });
  session.current_goal = "调研广州、深圳、北京、上海未来7天天气，并分别制定3天旅游线路汇总。";
  setTaskExecutionRoutePreference(session, { mode: "workflow", source: "user" });
  saveSession(session);
  const modelRequirement = { mode: "exact", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", fallback: "forbid" };
  const research = ["广州", "深圳", "北京", "上海"].map((city, index) => ({
    node_id: `city_${index}`, name: `${city}天气和旅游线路`, kind: "agent_task", role: "worker", agent_id: "city-main",
    model_requirement: modelRequirement, depends_on: [], objective: `从官方来源调研${city}未来7天天气，制定3天旅游线路。`,
    allowed_tools: ["web_search", "web_fetch"], evidence_mode: "live_verified", requires_live_verification: true,
    capability_tags: ["web_research"],
    output_contract: { deliverable_labels: ["7天天气", "3天旅游线路"] },
  }));
  const summary = { node_id: "summary", name: "四城汇总", kind: "agent_task", role: "supervisor", agent_id: "city-main",
    model_requirement: modelRequirement, depends_on: research.map((node) => node.node_id), join_policy: "all",
    execution_purpose: "synthesis", requires_upstream_evidence: true, final_aggregate: true,
    objective: "读取四个上游结果，汇总天气与旅游线路，不要重新联网检索，不得补造数据。",
    allowed_tools: ["agent_dependency_result_read"], evidence_mode: "live_verified",
    output_contract: { deliverable_labels: ["四城天气与旅游线路汇总"] },
  };
  const propose = (finalNode: typeof summary, extra: Record<string, unknown> = {}) => executeConversationTool({ session,
    call: { id: "four-cities", name: "dag_propose", arguments: { title: "Four cities", objective: session.current_goal,
      idempotency_key: "four-cities", nodes: [...research, finalNode], ...extra } } });
  const schemaError = await propose(summary, { autonomy_mode: "assisted", acceptance_criteria: ["四城齐全"], verification_steps: ["核对来源"] });
  assert.equal(schemaError.content.code, "invalid_arguments");
  assert.match(String(schemaError.content.message), /into the applicable nodes/);
  const roleError = await propose(summary);
  assert.equal(roleError.content.code, "proposal_agent_role_mismatch");
  assert.match(String(roleError.content.message), /execution_purpose=synthesis and use role=worker/);
  const issues = roleError.content.validation_issues as Array<{ node_id: string; code: string }>;
  assert.ok(issues.some((issue) => issue.node_id === "summary" && issue.code === "proposal_agent_role_mismatch"));
  assert.ok(issues.some((issue) => issue.node_id === "summary" && issue.code === "agent_capability_gap"));
  const webError = await propose({ ...summary, role: "worker" });
  assert.equal(webError.content.code, "agent_capability_gap");
  assert.match(String(webError.content.message), /evidence_mode=mixed and requires_live_verification=false/);
  assert.match(String(webError.content.message), /Keep live_verified on the research nodes/);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  const accepted = await propose({ ...summary, role: "worker", evidence_mode: "mixed" });
  assert.equal(accepted.is_error, false, JSON.stringify(accepted.content));
  assert.equal(accepted.content.reviewable, true);
  assert.equal((accepted.content.proposal as Record<string, unknown>).capability_gap_required, false);
  const proposal = listSessionDagProposals(session.session_id).at(-1)!;
  assert.equal(proposal.compiled_agent_dag_id, null);
  assert.equal(listAgentDags("default").length, 0, "proposal creation must never start Agents");
  assert.deepEqual(proposal.dag_definition!.nodes.slice(0, 4).map((node) => node.metadata.evidence_mode), Array(4).fill("live_verified"));
  assert.deepEqual(proposal.dag_definition!.nodes[4].depends_on, research.map((node) => node.node_id));
  assert.equal(proposal.assignments.length, 5);
  for (const assignment of proposal.assignments) {
    assert.equal(assignment.resolved_route?.model, modelRequirement.model);
    assert.equal(assignment.resolved_route?.requirement.fallback, "forbid");
  }
  const staleGaps = research.map((node) => ({ gap_id: `stale-${node.node_id}`, requirement_id: `${proposal.dag_definition!.definition_id}:${node.node_id}`,
    kind: "capability", value: "web_research", blocking: true, resolution_hint: "Bind a better matching Agent or revise the node requirement." }));
  updateDagProposal(session.session_id, proposal.proposal_id, current => ({ ...current,
    warnings: [...current.warnings, "4 Agent capability gap(s) must be resolved before execution.", "Agent capability gap: web_research Bind a better matching Agent or revise the node requirement."],
    metadata: { ...current.metadata, capability_plan_status: "partial", capability_gap_count: 4, capability_gaps: staleGaps },
  }));
  for (const idempotencyKey of ["four-cities", "four-cities-replay"]) {
    updateDagProposal(session.session_id, proposal.proposal_id, current => ({ ...current,
      metadata: { ...current.metadata, capability_plan_status: "partial", capability_gap_count: 4, capability_gaps: staleGaps },
    }));
    const replay = await propose({ ...summary, role: "worker", evidence_mode: "mixed" }, { idempotency_key: idempotencyKey });
    assert.equal(replay.is_error, false, JSON.stringify(replay.content));
    assert.equal(replay.content.created, false);
    const projected = replay.content.proposal as Record<string, unknown>;
    assert.equal(projected.proposal_id, proposal.proposal_id);
    assert.equal(projected.capability_gap_required, false);
    assert.equal(getDagProposal(session.session_id, proposal.proposal_id)!.metadata.capability_gap_count, 0);
    assert.equal(listSessionDagProposals(session.session_id).length, 1);
  }
  const server = await startTestServer();
  try {
    for (let refresh = 0; refresh < 2; refresh += 1) {
      const response = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposal.proposal_id}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.capability_plan.status, "ready");
      assert.deepEqual(response.body.capability_plan.gaps, []);
      assert.equal(response.body.proposal.metadata.capability_gap_count, 0);
      assert.equal(response.body.proposal.status, "review_ready");
      assert.equal(response.body.proposal.compiled_agent_dag_id, null);
      assert.deepEqual(response.body.proposal.dag_definition, proposal.dag_definition);
      assert.deepEqual(response.body.proposal.assignments, proposal.assignments);
      assert.ok(!response.body.proposal.warnings.some((warning: string) => /Agent capability gap/.test(warning)));
      assert.equal(getSession(session.session_id)!.confirmed_proposal_id, null);
      assert.equal(listAgentDags("default").length, 0, "refresh must not approve, compile, or start Agents");
    }
  } finally {
    await server.close();
  }
});

test("offline DAG proposals do not infer live verification from negated browsing", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Offline evidence", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "创建并执行 DAG，整理北京城市定位，不联网、不创建文件，禁止模拟执行。";
  saveSession(session);
  const nodes = [{ node_id: "profile", name: "城市定位", kind: "agent_task", objective: session.current_goal,
    agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: [] }];
  const proposed = await executeConversationTool({ session, call: { id: "offline-profile", name: "dag_propose",
    arguments: { title: "Offline profile", objective: session.current_goal, idempotency_key: "offline-profile",
      nodes: [...nodes, { ...nodes[0], node_id: "tests", depends_on: ["profile"], requires_upstream_evidence: true }] } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id: string }).proposal_id);
  assert.equal(getDagProposal(session.session_id, proposalId)!.dag_definition!.nodes[0]!.metadata.evidence_mode, "mixed");
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal: getDagProposal(session.session_id, proposalId)!,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }), createdBy: "test" });
  assert.equal(compiled.nodes[1]!.metadata.execution_purpose, "work");
  const liveSession = createSession({ title: "Live evidence", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  liveSession.current_goal = session.current_goal;
  saveSession(liveSession);
  const forced = await executeConversationTool({ session: liveSession, call: { id: "forced-live-profile", name: "dag_propose",
    arguments: { title: "Live profile", objective: session.current_goal, idempotency_key: "forced-live-profile",
      nodes: [{ ...nodes[0], objective: "整理北京城市定位，不联网。", evidence_mode: "live_verified" }] } } });
  assert.equal(forced.is_error, true);
  assert.match(JSON.stringify(forced.content), /agent_capability_gap/);
});

test("Desktop conversation keeps a capability-blocked Proposal awaiting human repair", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Conversation DAG capability gap",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Run a specialist implementation through the assigned Agent.";
  const missionTimestamp = new Date().toISOString();
  session.mission_spec_contract = {
    specId: `spec-${session.session_id}`,
    missionId: session.session_id,
    sessionId: session.session_id,
    schemaVersion: 1,
    title: session.title,
    status: "draft",
    objective: session.current_goal,
    sourceBrief: session.current_goal,
    constraints: [],
    requestedOutputs: ["A verified implementation result."],
    openQuestions: [],
    decisionFocus: null,
    route: {
      activeRevision: null,
      activeOption: null,
      latestRevision: null,
      confirmedRevision: null,
      confirmedOption: null,
      selectedTemplateId: null,
      selectedTemplateName: null,
      alternativeAvailable: false,
      stale: false,
      staleReason: null,
    },
    pipelineSummary: { total: 1, ready: 0, active: 0, blocked: 1, completed: 0, primaryAgentLabels: [] },
    checkpointSummary: { total: 0, completed: 0, active: 0, pending: 0, labels: [] },
    revisionLineage: {
      sourceRevision: null,
      sourceOption: null,
      latestRevision: null,
      confirmedRevision: null,
      confirmedOption: null,
    },
    executionContract: {
      schemaVersion: 1,
      status: "ready",
      deliverables: ["A verified implementation result."],
      acceptanceCriteria: ["The specialist result is reviewable."],
      verificationSteps: ["Review the persisted result."],
      boundaries: [],
      openQuestions: [],
      completionRule: "all_required_deliverables_and_acceptance_criteria",
    },
    activeRunId: null,
    latestMessageId: null,
    latestUserMessageId: null,
    latestPlanMessageId: null,
    createdAt: missionTimestamp,
    updatedAt: missionTimestamp,
  };
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "conversation-dag-gap-call",
      name: "dag_propose",
      arguments: {
        title: "Capability-blocked Conversation DAG",
        objective: session.current_goal,
        idempotency_key: "conversation-dag-capability-gap",
        nodes: [{
          node_id: "implementation",
          name: "Implementation",
          kind: "agent_task",
          objective: "Implement the requested feature as a specialist.",
          agent_id: "conversation-worker",
          role: "specialist",
          depends_on: [],
          allowed_tools: ["workspace_run_command"],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.equal(getDagProposal(session.session_id, proposalId)?.status, "review_ready");
  updateDagProposal(session.session_id, proposalId, (current) => ({
    ...current,
    metadata: { ...current.metadata, agent_capability_enforcement: "strict" },
  }));

  const server = await startTestServer();
  try {
    // Proposal confirmation is an explicit privileged action.  Natural-language
    // messages must not be able to bypass this boundary.
    const confirmed = await postJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`,
      { confirmed_by: "forged-client-actor", start: true },
    );
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.code, "agent_capability_gap");
    assert.match(String(confirmed.body.message || ""), /unresolved Agent capability gaps/i);
    assert.equal(confirmed.body.capability_plan?.status, "blocked");
    assert.ok((confirmed.body.capability_plan?.gaps?.length || 0) > 0);
    assert.equal(getDagProposal(session.session_id, proposalId)?.status, "review_ready");
    assert.equal(getDagProposal(session.session_id, proposalId)?.compiled_agent_dag_id, null);
  } finally {
    await server.close();
  }
});

test("Desktop recommendation acceptance creates a real DAG Proposal instead of narrating one", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Conversation DAG drafting",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Design a multi-agent DAG workflow with implementation, testing, review, and durable recovery.";
  saveSession(session);
  let providerTurns = 0;
  let firstProviderRequest: Record<string, unknown> = {};
  const providerFetch: typeof fetch = async (_url, init) => {
    providerTurns += 1;
    if (providerTurns === 1) {
      firstProviderRequest = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      const argumentsJson = JSON.stringify({
        title: "Recommended durable workflow",
        objective: session.current_goal,
        idempotency_key: "desktop-recommended-dag",
        initial_state: { goal: session.current_goal },
        nodes: [
          {
            node_id: "implementation",
            name: "Implementation",
            kind: "agent_task",
            objective: "Implement the requested work and preserve restart evidence.",
            agent_id: "conversation-worker",
            role: "worker",
            depends_on: [],
            allowed_tools: [],
          },
          {
            node_id: "testing",
            name: "Testing",
            kind: "agent_task",
            objective: "Test the implementation and report verification evidence.",
            agent_id: "conversation-worker",
            role: "worker",
            depends_on: ["implementation"],
            allowed_tools: [],
          },
          {
            node_id: "review",
            name: "Review",
            kind: "reviewer",
            objective: "Independently review the implementation and test evidence.",
            agent_id: "conversation-reviewer",
            role: "reviewer",
            depends_on: ["testing"],
            allowed_tools: [],
          },
        ],
        edges: [
          { edge_id: "implementation-testing", from_node_id: "implementation", from_port: "success", to_node_id: "testing", to_port: "input" },
          { edge_id: "testing-review", from_node_id: "testing", from_port: "success", to_node_id: "review", to_port: "input" },
        ],
      });
      return new Response([
        `data: ${JSON.stringify({ model: "conversation-dag-model", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_recommended_dag", type: "function", function: { name: "dag_propose", arguments: argumentsJson } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"The recommended DAG Proposal is ready for review."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const deltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "可以，按照这个你推荐的方式来做",
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "desktop-e2e-draft-test",
    turnRequestId: "desktop-e2e-draft",
    onDelta: (delta: string) => { deltas.push(delta); },
  });
  const proposals = listSessionDagProposals(session.session_id);
  assert.equal(providerTurns, 2);
  const firstMessages = (firstProviderRequest?.messages || firstProviderRequest?.input || []) as Array<{
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  }>;
  void firstMessages;
  const firstSystem = providerInstructionText((firstProviderRequest || {}) as Record<string, unknown>);
  const firstTools = (firstProviderRequest?.tools || []) as Array<{ name?: string; function?: { name?: string } }>;
  const firstToolNames = firstTools.map((tool) => tool.name || tool.function?.name || "");
  assert.match(firstSystem, /Preloaded durable orchestration context/);
  assert.match(firstSystem, /conversation-worker/);
  assert.ok(firstToolNames.includes("dag_propose"));
  assert.equal(firstToolNames.includes("agent_list"), false);
  assert.equal(firstToolNames.includes("agent_team_list"), false);
  assert.equal(firstToolNames.includes("workflow_recommend"), false);
  assert.equal(firstToolNames.includes("delegate_task"), false);
  assert.equal(firstToolNames.includes("delegate_batch"), false);
  assert.equal(proposals.length, 1, deltas.join(""));
  assert.equal(proposals[0]?.status, "review_ready");
  assert.equal(proposals[0]?.dag_definition?.initial_state.goal, session.current_goal);
  assert.equal(proposals[0]?.warnings.some((warning) => warning === "Missing required input: goal"), false);
  const refreshedSession = getSession(session.session_id);
  const workspaceState = refreshedSession?.metadata.workspace_state as Record<string, unknown>;
  assert.equal(refreshedSession?.status, "waiting_human");
  assert.equal(refreshedSession?.metadata.latest_proposal_id, proposals[0]?.proposal_id);
  assert.equal(refreshedSession?.metadata.latest_proposal_status, "review_ready");
  assert.equal(workspaceState.stage, "confirm");
  assert.equal(workspaceState.needs_confirmation, true);
  assert.equal(workspaceState.latest_proposal_id, proposals[0]?.proposal_id);
  assert.equal(workspaceState.latest_proposal_status, "review_ready");
  assert.equal(workspaceState.next_recommended_action, "confirm");
});

test("direct DAG regeneration persists the review boundary on the Session", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Direct DAG regeneration",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Design a durable implementation workflow.";
  saveSession(session);
  const server = await startTestServer();
  try {
    const drafted = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-draft`, {});
    assert.equal(drafted.status, 200, JSON.stringify(drafted.body));
    assert.equal(drafted.body.proposal.status, "review_ready");
    const persistedSession = getSession(session.session_id);
    assert.equal(persistedSession?.status, "waiting_human");
    assert.equal(persistedSession?.metadata.latest_orchestrator_intent, "dag_proposal_review_ready");
    assert.match(String(persistedSession?.metadata.pending_decision || ""), /approve the plan to start/);
  } finally {
    await server.close();
  }
});

test("a confirmed replacement clears older plan review attention while a newer proposal stays actionable", async () => {
  resetTestRoot();
  const session = createSession({ title: "Regenerated plan attention" });
  const proposal = (status: "review_ready" | "confirmed", createdAt: string) => createDagProposal({
    sessionId: session.session_id, missionId: session.session_id, orchestratorAgentId: null,
    sourceMessageId: null, sourceRevision: null, sourceOption: null, status,
    title: "Full-stack delivery", summary: "Review the current plan", missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: null,
      system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dagDraft: {}, routeCompare: null, createdAt,
  });
  proposal("review_ready", "2026-01-01T00:00:00.000Z");
  const confirmed = proposal("confirmed", "2026-01-01T00:01:00.000Z");
  saveSession({ ...session, status: "running", confirmed_proposal_id: confirmed.proposal_id });
  const server = await startTestServer();
  try {
    const current = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(current.body.session.workspace_state.needs_confirmation, false);
    assert.equal(current.body.session.workspace_state.stage, "execute");
    assert.equal(current.body.session.workspace_state.next_recommended_action, "monitor");
    const newer = proposal("review_ready", "2026-01-01T00:02:00.000Z");
    const revised = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(revised.body.session.workspace_state.latest_proposal_id, newer.proposal_id);
    assert.equal(revised.body.session.workspace_state.needs_confirmation, true);
    assert.equal(revised.body.session.workspace_state.next_recommended_action, "confirm");
  } finally {
    await server.close();
  }
});

for (const language of ["en", "zh"] as const) test(`an explicit DAG brief uses the Main Agent dag_propose path instead of deterministic planner compression (${language})`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = language === "zh" ? "请创建两步执行提案供我确认：第一步由 conversation-worker 执行任务，role=worker，无依赖；第二步是结束节点。只创建提案，等待审批。" : [
    "Create a DAG Proposal containing exactly 1 agent node and one explicit End node.",
    "1. Agent ID=conversation-worker, role=worker, no prior dependency.",
  ].join("\n");
  const session = createSession({
    title: "Explicit DAG Provider proposal",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session);
  let providerTurns = 0;
  const app = createApp({
    conversation: {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        assert.equal(body.stream, true);
        providerTurns += 1;
        if (providerTurns === 1) {
          const argumentsJson = JSON.stringify({
            title: "Explicit DAG Provider proposal",
            objective,
            idempotency_key: "explicit-dag-provider-proposal",
            nodes: [
              {
                node_id: "work",
                name: "Work",
                kind: "agent_task",
                objective: "Complete the bounded task.",
                agent_id: "conversation-worker",
                role: "worker",
                depends_on: [],
                allowed_tools: [],
              },
              {
                node_id: "end",
                name: "End",
                kind: "end",
                objective: "Close the selected route.",
                depends_on: ["work"],
              },
            ],
            edges: [{
              edge_id: "work-end",
              from_node_id: "work",
              from_port: "success",
              to_node_id: "end",
              to_port: "input",
            }],
          });
          return new Response([
            `data: ${JSON.stringify({ model: "conversation-dag-model", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_explicit_dag", type: "function", function: { name: "dag_propose", arguments: argumentsJson } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response([
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"执行提案已生成，等待你审批；需要我现在开始吗？"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  const deltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "explicit-dag-provider-test",
    turnRequestId: "explicit-dag-provider-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  const proposal = listSessionDagProposals(session.session_id)[0];
  assert.equal(providerTurns, 2, `${deltas.join("")} ${JSON.stringify(getLatestTaskCheckpoint(session.session_id)?.last_error_message)}`);
  assert.equal(proposal?.status, "review_ready", deltas.join(""));
  assert.doesNotMatch(deltas.join(""), /本轮保持未完成|without a server-verified artifact/u,
    "a durable proposal awaiting approval is not an unfulfilled artifact promise");
  assert.equal(proposal?.compiled_agent_dag_id, null, "a review-ready Proposal must not compile before user approval");
  assert.deepEqual(proposal?.dag_definition?.nodes.map((node) => node.node_id), ["work", "end"]);
  assert.equal(proposal?.dag_definition?.nodes[0]?.agent_selector?.agent_id, "conversation-worker");
  assert.equal(proposal?.dag_definition?.nodes[0]?.agent_selector?.role, "worker");
  assert.deepEqual(proposal?.dag_definition?.edges.map((edge) => [edge.from_node_id, edge.from_port, edge.to_node_id]), [
    ["work", "success", "end"],
  ]);
  assert.equal(evaluateExplicitDagIntentConformance({
    objective,
    definition: proposal!.dag_definition!,
  }).status, "passed");
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(checkpoint?.status, "waiting_human");
  assert.equal(checkpoint?.reason, "waiting_approval");
  assert.match(String(checkpoint?.next_action || ""), /approve the plan to start/);
  const persistedSession = getSession(session.session_id);
  assert.equal(persistedSession?.status, "waiting_human");
  assert.equal(persistedSession?.metadata.latest_orchestrator_intent, "dag_proposal_review_ready");
  assert.match(String(persistedSession?.metadata.pending_decision || ""), /approve the plan to start/);
});

test("Provider dag_propose preserves an all-join declared only with depends_on", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "MATE-UI-TOPOLOGY: Create a durable workflow that runs exactly four parallel simulated research branches, then all-joins their durable results into one comparison. Keep the UI work visible while I inspect another session.";
  const session = createSession({
    title: "Provider all-join topology",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session);
  const branchIds = ["research-alpha", "research-beta", "research-gamma", "research-delta"];
  let providerTurns = 0;
  const app = createApp({
    conversation: {
      fetchImpl: async () => {
        providerTurns += 1;
        if (providerTurns === 1) {
          const argumentsJson = JSON.stringify({
            title: "Explicit four-branch provider proposal",
            objective,
            idempotency_key: "provider-explicit-all-join",
            nodes: [
              ...branchIds.map((node_id) => ({
                node_id,
                name: node_id,
                kind: "agent_task",
                objective: `Complete ${node_id}.`,
                agent_id: "conversation-worker",
                role: "worker",
                depends_on: [],
                allowed_tools: [],
                evidence_mode: "simulated",
              })),
              {
                node_id: "all-join",
                name: "All-join",
                kind: "agent_task",
                objective: "Compare exactly the four durable dependency results.",
                agent_id: "conversation-worker",
                role: "worker",
                depends_on: branchIds,
                allowed_tools: [],
                evidence_mode: "simulated",
              },
            ],
          });
          return new Response([
            `data: ${JSON.stringify({ model: "conversation-dag-model", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_explicit_all_join", type: "function", function: { name: "dag_propose", arguments: argumentsJson } }] }, finish_reason: "tool_calls" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response([
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"The explicit all-join proposal is ready for review."},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });

  const deltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "provider-explicit-all-join-test",
    turnRequestId: "provider-explicit-all-join-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  const proposal = listSessionDagProposals(session.session_id)[0];
  assert.equal(providerTurns, 2);
  assert.equal(proposal?.status, "review_ready", deltas.join(""));
  assert.deepEqual(proposal?.dag_definition?.nodes.map((node) => node.node_id), [...branchIds, "all-join"]);
  assert.deepEqual(proposal?.dag_definition?.nodes.find((node) => node.node_id === "all-join")?.depends_on, branchIds);
  assert.deepEqual(
    proposal?.dag_definition?.edges.map((edge) => [edge.from_node_id, edge.to_node_id]),
    branchIds.map((nodeId) => [nodeId, "all-join"]),
  );
  assert.equal(proposal?.dag_definition?.nodes.some((node) => node.node_id === "role_frontend" || node.name === "Frontend"), false);
});

test("a prose-only Main Agent DAG response fails instead of creating a local fallback Proposal", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "Create a DAG Proposal with at least four nodes and do not start it.";
  const session = createSession({
    title: "DAG tool required",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session);
  const app = createApp({
    conversation: {
      fetchImpl: async () => new Response([
        'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Here is a prose-only four-step plan."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "dag-tool-required-test",
    turnRequestId: "dag-tool-required-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.match(deltas.join(""), /could not produce a reviewable workflow plan|没能生成可审阅的工作流计划/u);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");
  assert.equal(getSession(session.session_id)?.status, "waiting_human");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.auto_resume_eligible, true);
});

for (const scenario of [
  { request: "今天是几号？", profile: "clock_lookup", calls: 0 },
  { request: "今天广州天气如何", profile: "web_lookup", calls: 2 },
  { request: "为什么天空是蓝色的？", profile: "general_direct", calls: 1 },
  { request: "Write one sentence about software reliability.", profile: "general_direct", calls: 1 },
  { request: "能打开内置浏览器吗？然后帮我部署对应已经开发好的服务，我想review下效果", profile: "general_direct", calls: 2,
    goal: "开发团队任务看板系统，数据持久化到数据库。结合 DAG 流程完成开发、review 和人工审核。", previewTools: true },
]) test(`a completed DAG is historical context, not a planning obligation: ${scenario.request}`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Completed DAG follow-up", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Proposal for an offline design.";
  saveSession(session);
  const proposed = await executeConversationTool({ session, call: { id: "completed-seed", name: "dag_propose", arguments: {
    title: "Completed design", objective: "Produce an offline design", idempotency_key: "completed-seed",
    nodes: [{ node_id: "design", name: "Design", kind: "agent_task", objective: "Produce an offline design",
      agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [] }],
  } } });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id: string }).proposal_id);
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Completed design",
    objective: "Produce an offline design", orchestratorBinding: createAgentBindingSnapshot({ agentId: "conversation-worker" }),
    createdBy: "test", idempotencyKey: "completed-design" });
  dag.status = "ready";
  saveAgentDag(dag);
  dag.status = "running";
  saveAgentDag(dag);
  dag.status = "completed";
  saveAgentDag(dag);
  updateDagProposal(session.session_id, proposalId, proposal => ({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id }));
  session.current_goal = scenario.goal || "Start four parallel Agents to research city populations and synthesize their results.";
  session.metadata = { ...session.metadata, latest_agent_dag_id: dag.dag_id };
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "The population report is complete." } });
  if (scenario.profile === "web_lookup") {
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text",
      content: { text: "Guangzhou yesterday: 23 to 29 degrees, from an earlier weather lookup." } });
  }
  let calls = 0;
  const previewRequests: Array<{ names: string[]; planningRequired: boolean }> = [];
  const app = createApp({ conversation: {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls += 1;
      const names = (body.tools || []).map((tool: { function: { name: string } }) => tool.function.name);
      if (scenario.previewTools) {
        const planningRequired = /This turn requires one durable DAG Proposal|This Task requires one reviewable durable DAG/.test(String(init?.body));
        previewRequests.push({ names, planningRequired });
        if (planningRequired) return new Response('data: {"choices":[{"delta":{"content":"No deployment performed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      assert.doesNotMatch(String(init?.body), /This turn requires one durable DAG Proposal|This Task requires one reviewable durable DAG/);
      assert.equal(names.includes("dag_propose"), false);
      assert.equal(names.includes("delegate_task"), false);
      assert.equal(names.includes("delegate_batch"), false);
      assert.notEqual(body.tool_choice, "required");
      if (scenario.profile === "web_lookup" && calls === 1) {
        const system = providerInstructionText(body);
        assert.match(system, /Current-turn evidence contract: 今天广州天气如何/);
        assert.match(system, /not verified Web evidence for this turn/);
      }
      const delta = scenario.previewTools && calls === 1
        ? { tool_calls: [{ index: 0, id: "preview-tools", type: "function", function: { name: "tool_search", arguments: '{"query":"browser_snapshot workspace_start_service","limit":8}' } }] }
        : scenario.profile === "web_lookup" && calls === 1
        ? { tool_calls: [{ index: 0, id: "weather-source", type: "function", function: { name: "web_fetch", arguments: '{"url":"https://weather.example/guangzhou"}' } }] }
        : { content: scenario.profile === "web_lookup" ? "Guangzhou: 28 degrees, verified from the current weather source." : "Reliable software handles failures predictably." };
      return new Response(`data: ${JSON.stringify({ model: "conversation-dag-model", choices: [{ delta,
        finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async input => scenario.previewTools ? executeConversationTool(input) : ({ tool_call_id: input.call.id, tool_name: input.call.name, action_id: "weather-source-action",
      is_error: false, content: { ok: true, url: "https://weather.example/guangzhou", content: "Guangzhou current weather: 28 degrees." } }),
  } });
  const server = await startTestServer();
  try {
    const detail = await getJson(`${server.baseUrl}/api/sessions/${session.session_id}`);
    session.mission_spec_contract = detail.body.session.mission_spec_contract;
    assert.ok(session.mission_spec_contract?.sourceBrief?.includes(scenario.previewTools ? "持久化" : "parallel Agents"));
    saveSession(session);
    const result = await app.locals.streamConversationTurn({ sessionId: session.session_id, content: scenario.request, onDelta: () => {} });
    if (scenario.previewTools) {
      assert.equal(previewRequests[0]?.planningRequired, false, "reviewing a preview must not force a new DAG or remove execution tools");
      assert.ok(previewRequests.every(request => request.names.includes("tool_search")));
      assert.ok(previewRequests[1]?.names.includes("browser_snapshot"), "the embedded browser can be discovered for preview inspection");
      assert.ok(previewRequests[1]?.names.includes("workspace_start_service"), "service startup is available for discovery without a new DAG");
    }
    assert.equal(calls, scenario.calls);
    assert.equal(result.assistantMessage.content.capability_projection.profile, scenario.profile);
    assert.equal(result.assistantMessage.content.completion_contract.status, "satisfied");
    assert.doesNotMatch(result.assistantMessage.content.text, /Action required|dag_propose|DAG Proposal/);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.route_profile?.orchestration_decision.requires_dag, false);
    assert.equal(listSessionDagProposals(session.session_id).length, 1);
    assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
    const fresh = getSession(session.session_id)!;
    const unauthorized = await executeConversationTool({ session: fresh, call: { id: "unexpected-plan", name: "dag_propose", arguments: {
      title: "Unexpected population rerun", objective: "Repeat the old work", idempotency_key: "unexpected-plan",
      nodes: [{ node_id: "rerun", name: "Rerun", kind: "agent_task", objective: "Repeat the old work",
        agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [] }],
    } } });
    assert.equal(unauthorized.is_error, true);
    assert.equal(unauthorized.content.code, "durable_workflow_authorization_required");
    assert.equal(listSessionDagProposals(session.session_id).length, 1);
  } finally {
    await server.close();
  }
});

test("a report describing a completed review node does not insert another review gate", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Artifact follow-up", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Run a durable seven-Agent DAG with restart recovery and independent review.";
  saveSession(session);
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    assert.doesNotMatch(String(init?.body), /This turn requires one durable DAG Proposal|This Task requires one reviewable durable DAG/);
    return new Response('data: {"choices":[{"delta":{"content":"No file created in this routing fixture."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "仅使用下列已审核的 Markdown 调用 pdf_create 创建 report.pdf，不要新建或重跑工作流。\n\n复核状态：独立审查节点结论为 accepted，17 项 checks 全部通过。", onDelta: () => {} });
  const decision = getSession(session.session_id)?.metadata.orchestration_decision as { requires_dag?: boolean } | undefined;
  assert.equal(decision?.requires_dag, false);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
});

for (const request of ["Add an independent review gate before completion.", "增加一个人工审核节点，通过后再结束。"])
test(`an explicit review gate still plans a recovery workflow: ${request}`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Recovery review gate", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Deploy a long-running app with restart recovery.";
  saveSession(session);
  const projectedTools: string[][] = [];
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    projectedTools.push((body.tools || []).map((tool: { function: { name: string } }) => tool.function.name));
    return new Response('data: {"choices":[{"delta":{"content":"No deployment performed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id, content: request, onDelta: () => {} });
  assert.ok(projectedTools[0]?.includes("dag_propose"));
  const decision = getLatestTaskCheckpoint(session.session_id)?.route_profile?.orchestration_decision;
  assert.equal(decision?.requires_dag, true);
  assert.equal(decision?.reason, "A review gate was added to the existing recovery-oriented workflow.");
});

for (const objective of ["Create a new DAG Proposal with at least four nodes and do not start it.",
  "Create three parallel Agent nodes with a final synthesis node for a new research workflow.",
  "Create a new DAG Proposal for a separate offline Todo verification workflow with two serial worker Agents. Produce budget-gate-final.md with id, title, and done fields. Keep the exact selected model, do not write to the workspace, and stop at plan approval."])
test(`a completed historical proposal cannot suppress the next planning obligation: ${objective}`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Completed workflow follow-up", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Proposal for an offline design.";
  saveSession(session);
  const drafted = await executeConversationTool({ session, call: { id: "historical-proposal", name: "dag_propose", arguments: {
    title: "Historical workflow", objective: "Produce an offline design", idempotency_key: "historical-proposal",
    nodes: [{ node_id: "design", name: "Design", kind: "agent_task", objective: "Produce an offline design",
      agent_id: "conversation-worker", role: "worker", depends_on: [], allowed_tools: [] }],
  } } });
  assert.equal(drafted.is_error, false, JSON.stringify(drafted.content));
  const proposalId = String((drafted.content as { proposal?: { proposal_id?: string } }).proposal?.proposal_id);
  assert.ok(getDagProposal(session.session_id, proposalId));
  const dag = createAgentDag({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
    idempotencyKey: "historical-dag", title: "Historical workflow", objective: "Produce an offline design",
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "conversation-worker" }), createdBy: "test" });
  dag.status = "ready";
  saveAgentDag(dag);
  dag.status = "running";
  saveAgentDag(dag);
  dag.status = "completed";
  saveAgentDag(dag);
  const historicalProposal = updateDagProposal(session.session_id, proposalId, (proposal) => ({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id }));
  assert.equal(historicalProposal?.compiled_agent_dag_id, dag.dag_id);
  session.current_goal = "Create a DAG Proposal producing the previous workflow's old-report.md.";
  saveSession(session);
  const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    assert.ok(body.tools.some((tool: { function?: { name?: string } }) => tool.function?.name === "dag_propose"));
    return new Response('data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Here is a new prose-only plan."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } });
  } } });
  const result = await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id, model: "conversation-dag-model", onDelta: () => {} });
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  assert.equal(getAgentDag(session.workspace_id || "default", dag.dag_id)?.status, "completed");
  assert.equal(getSession(session.session_id)?.current_goal, objective.length > 160 ? objective : session.current_goal);
  assert.equal(getAgentDag(session.workspace_id || "default", dag.dag_id)?.objective, "Produce an offline design");
});

test("a newly invalid draft requires revision instead of automatic replay", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Invalid draft boundary", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  let calls = 0;
  const app = createApp({ conversation: { fetchImpl: async () => {
    calls += 1;
    const delta = calls === 1 ? { tool_calls: [{ index: 0, id: "invalid-draft", type: "function", function: {
      name: "dag_propose", arguments: JSON.stringify({ title: "Incomplete plan", objective: "Review four worker results", idempotency_key: "invalid-draft",
        nodes: [{ node_id: "work", name: "Work", kind: "agent_task", objective: "Return a bounded offline result", agent_id: "conversation-worker", role: "worker", allowed_tools: [], depends_on: [] }] }),
    } }] } : { content: "The draft has a missing node count. Please revise it before approval." };
    return new Response(`data: ${JSON.stringify({ model: "conversation-dag-model", choices: [{ delta, finish_reason: calls === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } });
  } } });
  await app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Create a DAG Proposal with exactly four nodes and do not start it.", onDelta: () => {} });
  const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(checkpoint.status, "resumable");
  assert.equal(checkpoint.reason, "dag_intent_conformance_failed");
  assert.equal(checkpoint.auto_resume_eligible, false);
  assert.equal(checkpoint.resume_attempts, 0);
  assert.equal(calls, 2);
});

for (const pauseCode of ["agent_dag_manual_pause", "subagent_task_paused"])
test(`explicit ${pauseCode} preserves one resumable checkpoint without automatic retries`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({ title: "Explicit DAG pause", provider_connection_id: connection.connection_id,
    model: "conversation-dag-model", agent_id: "default-agent" });
  const controller = new AbortController();
  let providerCalls = 0;
  const app = createApp({ conversation: { fetchImpl: async () => {
    providerCalls += 1;
    controller.abort(Object.assign(new Error("Paused from Studio."), { code: pauseCode }));
    throw controller.signal.reason;
  } } });
  await assert.rejects(() => app.locals.streamConversationTurn({ sessionId: session.session_id,
    content: "Write a short offline design.", signal: controller.signal, onDelta: () => {} }),
    (error: unknown) => (error as { code?: string }).code === "conversation_interrupted");
  assert.equal(providerCalls, 1);
  const checkpoint = getLatestTaskCheckpoint(session.session_id)!;
  assert.equal(checkpoint.status, "resumable");
  assert.equal(checkpoint.reason, "manual_interrupt");
  assert.equal(checkpoint.auto_resume_eligible, false);
  assert.equal(checkpoint.resume_attempts, 0);
});

test("OpenCode Go DAG planning uses a generic required choice at the app boundary", async () => {
  resetTestRoot();
  const connection = configureOrchestration("opencode-go");
  const objective = "Create a DAG Proposal with four parallel research Agents and one synthesis Agent; do not start it.";
  const session = createSession({
    title: "OpenCode Go DAG tool gate",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session);

  let requestBody: Record<string, unknown> | null = null;
  const app = createApp({
    conversation: {
      fetchImpl: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return new Response([
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"I created the DAG and it is ready to run."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "opencode-go-dag-gate-test",
    turnRequestId: "opencode-go-dag-gate-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  const observedRequestBody = requestBody as unknown as Record<string, unknown>;
  assert.equal(observedRequestBody.tool_choice, "required");
  const projectedTools = Array.isArray(observedRequestBody.tools)
    ? observedRequestBody.tools as Array<Record<string, any>>
    : [];
  assert.deepEqual(projectedTools.map((tool) => tool.function?.name), ["dag_propose"]);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.match(deltas.join(""), /could not produce a reviewable workflow plan|没能生成可审阅的工作流计划/u);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
   assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");
   assert.equal(getSession(session.session_id)?.status, "waiting_human");
});

for (const resume of [false, true]) test(`a conformance-failed draft keeps planning tools available on ${resume ? "checkpoint recovery" : "the next turn"}`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "Create a DAG Proposal with at least four nodes and do not start it.";
  const session = createSession({
    title: "Draft must not suppress redraft",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session);

  // Seed a conformance-failed draft so the Session owns an unresolved but NOT
  // review-ready Proposal. It must not silence the dag_propose requirement.
  const drafted = await executeConversationTool({
    session,
    call: {
      id: "draft-suppress-seed",
      name: "dag_propose",
      arguments: {
        title: "Incomplete durable draft",
        objective: session.current_goal,
        idempotency_key: "draft-suppress-seed",
        nodes: [{
          node_id: "work",
          name: "Work",
          kind: "agent_task",
          objective: "Do one bounded task.",
          agent_id: "conversation-worker",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(drafted.is_error, false, JSON.stringify(drafted.content));
  assert.equal((drafted.content as { proposal?: { status?: string } }).proposal?.status, "draft");

  if (resume) {
    const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: objective } });
    const contract = { status: "incomplete" as const, reason: "Interrupted while correcting the draft.", successful_action_ids: [drafted.action_id!], failed_action_ids: [] };
    transitionTaskCheckpoint(beginTaskCheckpoint({ session, sourceUserMessageId: source.message_id }), {
      status: "resumable", reason: "provider_interrupted", completionContract: contract,
      providerEvidence: { action_ids: [drafted.action_id!], completion_contract: contract } as unknown as ConversationProviderEvidence,
    });
  }

  const app = createApp({
    conversation: {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        assert.ok(body.tools.some((tool: { function?: { name?: string } }) => tool.function?.name === "dag_propose"));
        return new Response([
        'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Here is a prose-only four-step plan."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "draft-suppress-test",
    turnRequestId: "draft-suppress-turn",
    resumeLatestUser: resume,
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.match(deltas.join(""), /could not produce a reviewable workflow plan|没能生成可审阅的工作流计划/u);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
   assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "waiting_human");
   assert.equal(getSession(session.session_id)?.status, "waiting_human");
});

test("Direct route upgrades a multi-Agent request before building the DAG contract", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "Run three specialist Agents in parallel to review the release from independent perspectives.";
  const session = createSession({
    title: "Main Agent only boundary",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  setTaskExecutionRoutePreference(session, { mode: "direct", source: "user", reason: "Keep this Task in the Main Agent." });
  saveSession(session);

  let providerTurns = 0;
  const app = createApp({
    conversation: {
      fetchImpl: async () => {
        providerTurns += 1;
        return new Response([
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Reviewed it."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "single-agent-boundary-test",
    turnRequestId: "single-agent-boundary-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.equal(providerTurns, 2, "the promoted route retries one required-tool turn before blocking");
  assert.doesNotMatch(deltas.join(""), /Switch the execution strategy to Auto/i);
  assert.equal(listSessionDagProposals(session.session_id).length, 0, "no Proposal must be created");
  const refreshed = getSession(session.session_id);
  assert.equal(getTaskExecutionRoutePreference(refreshed!).mode, "auto");
  assert.equal((refreshed?.metadata.task_execution_route_auto_upgrade as { from_mode?: string }).from_mode, "direct");
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
});

test("natural-language model-qualified fan-out exposes the full Main Agent planning tool contract", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "我需要你做个调研，你安排多个deepseek flash的agent,帮我分别调研广州、深圳、上海、北京的人口年龄分布情况和男女性比例，然后统筹整个汇总情况，生成一个报告给到我";
  const session = createSession({
    title: "Natural language model fan-out",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  saveSession(session);

  let requestBody: Record<string, unknown> | null = null;
  const app = createApp({
    conversation: {
      fetchImpl: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return new Response([
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"我已识别为多 Agent 调研，但本轮不应退化为直接回答。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });

  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "natural-language-fan-out-test",
    turnRequestId: "natural-language-fan-out-turn",
    onDelta: () => {},
  });

  const observedRequestBody = requestBody as unknown as Record<string, unknown>;
  const projectedToolNames = ((observedRequestBody.tools || []) as Array<{ name?: string; function?: { name?: string } }>)
    .map((tool) => tool.name || tool.function?.name || "");
  for (const toolName of [
    "agent_list",
    "agent_team_list",
    "agent_capabilities",
    "provider_model_search",
    "agent_provision",
    "workflow_recommend",
    "dag_propose",
    "dag_status",
    "tool_result_read",
  ]) {
    assert.ok(projectedToolNames.includes(toolName), `${toolName} was not projected: ${projectedToolNames.join(", ")}`);
  }
  const orchestrationDecision = getSession(session.session_id)?.metadata.orchestration_decision as Record<string, unknown>;
  const modelInstructions = JSON.stringify(observedRequestBody.messages);
  assert.match(modelInstructions, /Put autonomy_mode, acceptance_criteria and verification_steps inside nodes/);
  assert.match(modelInstructions, /Research and synthesis normally use role=worker/);
  assert.match(modelInstructions, /evidence_mode=mixed/);
  assert.doesNotMatch(modelInstructions, /Never leave an exact-model request bound to a model-agnostic Agent/);
  assert.equal(orchestrationDecision.requires_dag, true);
  assert.equal(orchestrationDecision.turn_execution_shape, "durable_dag");
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
});

for (const scenario of [
  {
    name: "explicit multi-Agent Markdown delivery does not bypass orchestration through file generation",
    objective: "请使用主 Agent deepseek-v4-pro，实际创建并执行 3 个使用 deepseek-flash 的 Sub Agent：分别整理北京、上海、广州的代表性信息。每个 Sub Agent 返回城市定位、三个代表性地标和一句话总结即可，无需联网调查或最新统计数据。等待三个 Sub Agent 都返回真实结果后，由主 Agent 汇总成一份简短报告，并生成可下载的 Markdown 文件。必须真实派发和执行，不要只解释方案。",
    shape: "durable_dag",
    tools: ["dag_propose"],
  },
  {
    name: "a focused delegated Markdown delivery does not bypass delegation through file generation",
    objective: "请使用一个 Sub Agent 整理北京的城市定位、三个代表性地标和一句话总结，等待它返回真实结果后，由主 Agent 汇总并生成可下载的 Markdown 文件。",
    shape: "delegated",
    tools: ["delegate_task", "delegate_batch"],
  },
]) {
  test(scenario.name, async () => {
    resetTestRoot();
    const connection = configureOrchestration();
    const session = createSession({
      title: "Delegated Markdown delivery",
      provider_connection_id: connection.connection_id,
      model: "conversation-dag-model",
      agent_id: "default-agent",
    });
    const requests: Array<{ stream?: boolean; tools?: Array<{ function?: { name?: string } }> }> = [];
    const app = createApp({ conversation: { fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      requests.push(body);
      const text = "This is a prose-only report.";
      const reply = {
        model: "conversation-dag-model",
        choices: [{ [body.stream ? "delta" : "message"]: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
      return body.stream
        ? new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(reply);
    } } });
    const result = await app.locals.streamConversationTurn({
      sessionId: session.session_id,
      content: scenario.objective,
      providerConnectionId: connection.connection_id,
      model: "conversation-dag-model",
      turnOwnerId: `markdown-${scenario.shape}-owner`,
      turnRequestId: `markdown-${scenario.shape}-turn`,
      onDelta: () => {},
    });

    for (const request of requests) assert.doesNotMatch(JSON.stringify(request), /Output file name:/i);
    const streamedRequest = requests.find((request) => request.stream === true);
    assert.ok(streamedRequest, "the request must reach the Main Agent tool loop");
    const toolNames = (streamedRequest.tools || []).map((tool) => tool.function?.name);
    assert.ok(scenario.tools.some((name) => toolNames.includes(name)), `missing orchestration tools: ${toolNames.join(", ")}`);
    const refreshed = getSession(session.session_id)!;
    const decision = refreshed.metadata.orchestration_decision as { turn_execution_shape?: string };
    assert.equal(decision.turn_execution_shape, scenario.shape);
    assert.equal(listSessionDagProposals(session.session_id).length, 0);
    assert.equal(listAgentDags("default", session.session_id).length, 0);
    assert.notEqual(refreshed.status, "completed", "prose without real Sub Agent execution cannot complete the task");
    assert.notEqual(getLatestTaskCheckpoint(session.session_id)?.status, "completed");
    assert.notEqual(result.assistantMessage.content.completion_contract?.status, "satisfied");
    if (scenario.shape === "delegated") {
      assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
      assert.equal(getLatestTaskCheckpoint(session.session_id)?.auto_resume_eligible, false);
      assert.equal(requests.filter((request) => request.stream === true).length, 1);
    }
  });
}

test("delegated Agent turns bypass Main Agent DAG intent routing", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Delegated reviewer turn",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "conversation-worker",
  });
  session.current_goal = "Review upstream execution evidence and return a verdict.";
  session.metadata = {
    ...session.metadata,
    subagent: true,
    parent_session_id: "parent-session",
    agent_dag_id: "agent_dag_parent",
  };
  saveSession(session);

  let providerTurns = 0;
  let streamedRequest: Record<string, unknown> | null = null;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream === true) {
      providerTurns += 1;
      streamedRequest = body;
      return new Response([
        'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"{\\"verdict\\":\\"rejected\\",\\"criteria\\":[],\\"issues\\":[\\"Parent DAG is running; run_id is a schema field, not a claimed run.\\"],\\"required_revisions\\":[]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      model: "conversation-dag-model",
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: "Inspect the Workspace evidence for the running DAG, independently review every criterion, and return exactly one raw JSON object.",
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "delegated-agent-test",
    turnRequestId: "delegated-agent-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.equal(providerTurns, 1);
  assert.match(deltas.join(""), /"verdict":"rejected"/);
  assert.match(deltas.join(""), /run_id is a schema field/);
  assert.doesNotMatch(deltas.join(""), /Control Plane found no matching durable record|模型声称 DAG/);
  const observedRequest = streamedRequest as unknown as { tools?: unknown } | null;
  const tools = Array.isArray(observedRequest?.tools)
    ? observedRequest.tools as Array<Record<string, any>>
    : [];
  const toolNames = tools.map((tool) => String(tool.function?.name || ""));
  assert.equal(toolNames.includes("web_fetch"), true, JSON.stringify({ tools: toolNames,
    projection: getLatestTaskCheckpoint(session.session_id)?.route_profile?.capability_projection,
    bindingTools: createAgentBindingSnapshot({ agentId: "conversation-worker" }).tool_policy.allowed_tools,
  }));
  assert.equal(toolNames.includes("web_search"), true);
  assert.equal(toolNames.some((name) => name.startsWith("workspace_")), false);
  const activeSkills = result.assistantMessage.content.active_skills as Array<Record<string, unknown>>;
  assert.equal(activeSkills.length, 1);
  assert.equal(activeSkills[0]?.skill_id, "web-research");
  assert.doesNotMatch(deltas.join(""), /DAG Proposal|待确认/);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  const eventPage = listConversationEventPage({
    workspaceId: "default",
    sessionId: session.session_id,
    afterSequence: 0,
    limit: 1_000,
  });
  assert.equal(eventPage.events.some((event) => event.type === "conversation.workspace_updated"), true);
});

for (const objective of [
  "Research this from two independent perspectives in parallel and compare the findings.",
  "请直接委派一个 deepseek-flash 子 Agent 独立计算 17×19，并由主 Agent 核对其结果后回答。使用临时 subagent，不创建 DAG 或 Workflow，不联网，不创建文件。必须实际启动子 Agent，不能由主 Agent 替代。",
]) {
test(`Auto retains temporary delegation without a DAG Proposal gate: ${objective}`, async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const session = createSession({
    title: "Auto temporary delegation",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = objective;
  saveSession(session); // no explicit route preference -> defaults to auto

  let providerTurns = 0;
  let streamedRequest: Record<string, unknown> | null = null;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream === true) {
      providerTurns += 1;
      streamedRequest = body;
      return new Response([
        'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"Compared the two independent perspectives."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      model: "conversation-dag-model",
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = createApp({ conversation: { fetchImpl: providerFetch } });
  const deltas: string[] = [];
  await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: objective,
    providerConnectionId: connection.connection_id,
    model: "conversation-dag-model",
    turnOwnerId: "auto-delegated-test",
    turnRequestId: "auto-delegated-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.equal(providerTurns, 1);
  const refreshed = getSession(session.session_id);
  const decision = refreshed?.metadata.orchestration_decision as { turn_execution_shape?: string } | undefined;
  assert.equal(decision?.turn_execution_shape, "delegated");
  const observedRequest = streamedRequest as unknown as { tools?: unknown } | null;
  const tools = Array.isArray(observedRequest?.tools)
    ? observedRequest.tools as Array<Record<string, any>>
    : [];
  const toolNames = tools.map((tool) => String(tool.function?.name || ""));
  assert.equal(toolNames.includes("delegate_task") || toolNames.includes("delegate_batch"), true);
  assert.equal(toolNames.includes("dag_propose"), false);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(getTaskExecutionRoutePreference(refreshed!).mode, "auto");
});
}

test("Direct route auto-upgrades for DAG draft and confirmation through the management API", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({
    agentId: "default-agent",
    name: "Main Agent",
    createdBy: "test",
    version: {
      capability_policy: { capability_tags: [], allow_delegation: true, delegation_tools: ["web_search", "web_fetch"], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "conversation-worker",
    name: "Conversation Worker",
    createdBy: "test",
    version: {
      capability_policy: { capability_tags: ["implementation", "test"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
      skill_policy: { locked_skills: [], dynamic_activation: true, denied_skills: [] },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "conversation-reviewer",
    name: "Conversation Reviewer",
    createdBy: "test",
    version: {
      capability_policy: { capability_tags: ["review"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "conversation-tester",
    name: "Tester",
    createdBy: "test",
    version: {
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "conversation-dag-model", allow_runtime_override: false },
      capability_policy: { capability_tags: ["test"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
      tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 2 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = createSession({
    title: "Main Agent only management boundary",
    provider_connection_id: connection.connection_id,
    model: "conversation-dag-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Create a durable workflow to research, implement, test, and review a medium feature.";
  saveSession(session);

  const server = await startTestServer();
  try {
    // R4: a direct route is promoted to Auto and the requested draft proceeds.
    const direct = getSession(session.session_id)!;
    setTaskExecutionRoutePreference(direct, { mode: "direct", source: "user", reason: "Main Agent only." });
    saveSession(direct);
    const drafted = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-draft`, {});
    assert.equal(drafted.status, 200, JSON.stringify(drafted.body));
    assert.equal(getTaskExecutionRoutePreference(getSession(session.session_id)!).mode, "auto");
    const proposalId = String(drafted.body.proposal?.proposal_id || "");
    assert.ok(proposalId);
    assert.equal(getDagProposal(session.session_id, proposalId)?.status, "review_ready");

    // R5: switching back to Direct cannot strand an existing review target;
    // confirmation promotes the route again and compiles the DAG.
    const backToDirect = getSession(session.session_id)!;
    setTaskExecutionRoutePreference(backToDirect, { mode: "direct", source: "user", reason: "Main Agent only." });
    saveSession(backToDirect);
    const confirmed = await postJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`,
      { start: false },
    );
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const proposal = getDagProposal(session.session_id, proposalId)!;
    assert.equal(proposal.status, "confirmed");
    assert.ok(proposal.compiled_agent_dag_id);
    assert.equal(getAgentDag("default", proposal.compiled_agent_dag_id)?.session_id, session.session_id);
    assert.equal(getSession(session.session_id)?.confirmed_proposal_id, proposalId);
    assert.equal(getTaskExecutionRoutePreference(getSession(session.session_id)!).mode, "auto");
  } finally {
    await server.close();
  }
});
