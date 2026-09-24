import assert from "node:assert/strict";
import test from "node:test";
import { createApp, filterActionableDagProposals } from "../src/app.js";
import type { DagProposalRecord } from "../src/types.js";
import { createAgentDag, getAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { guardConversationOrchestrationClaims } from "../src/conversation-orchestration-claim.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { evaluateExplicitDagIntentConformance } from "../src/orchestration-protocol.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { listConversationEventPage } from "../src/conversation-event-store.js";
import { getLatestTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { getDagProposal, listSessionDagProposals, updateDagProposal } from "../src/dag-proposal-store.js";
import {
  recordProviderConnectionVerification,
  upsertProviderConnection,
} from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getTaskExecutionRoutePreference, setTaskExecutionRoutePreference } from "../src/task-execution-route.js";
import { getJson, postJson, resetTestRoot, seedAgentProfile, startTestServer } from "./helpers.js";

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
    allowed_tools: ["dag_status", "delegate_task"],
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

test("dag_propose exposes a provider-compatible schema and enforces one execution source", async () => {
  const schema = getConversationToolDefinitions().find((tool) => tool.name === "dag_propose")?.input_schema;
  assert.ok(schema);
  assert.equal("anyOf" in schema!, false);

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
  assert.equal(proposals[0]?.compiled_agent_dag_id, null);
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
  const firstSystem = String(firstProviderRequest?.system || firstMessages
    .filter((message) => message.role === "system")
    .map((message) => typeof message.content === "string"
      ? message.content
      : (message.content || []).map((part) => part.text || "").join(""))
    .join("\n"));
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

test("an explicit DAG brief uses the Main Agent dag_propose path instead of deterministic planner compression", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = [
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
          'data: {"model":"conversation-dag-model","choices":[{"delta":{"content":"The explicit DAG Proposal is ready for review."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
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
  assert.equal(providerTurns, 2);
  assert.equal(proposal?.status, "review_ready", deltas.join(""));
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
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "failed");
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
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "failed");
});

test("a leftover conformance-failed draft does not suppress the dag_propose requirement on the next turn", async () => {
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
    turnOwnerId: "draft-suppress-test",
    turnRequestId: "draft-suppress-turn",
    onDelta: (delta: string) => { deltas.push(delta); },
  });

  assert.match(deltas.join(""), /could not produce a reviewable workflow plan|没能生成可审阅的工作流计划/u);
  assert.equal(result.assistantMessage.content.completion_contract?.status, "blocked");
  assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "failed");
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
  assert.equal(toolNames.includes("web_fetch"), true);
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

test("Auto reaches delegated shape for independent multi-perspective work without a DAG Proposal gate", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  const objective = "Research this from two independent perspectives in parallel and compare the findings.";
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

test("Direct route auto-upgrades for DAG draft and confirmation through the management API", async () => {
  resetTestRoot();
  const connection = configureOrchestration();
  upsertAgentDefinition({
    agentId: "conversation-worker",
    name: "Conversation Worker",
    createdBy: "test",
    version: {
      capability_policy: { capability_tags: ["implementation", "test"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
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
