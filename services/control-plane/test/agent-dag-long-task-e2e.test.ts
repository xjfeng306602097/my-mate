import assert from "node:assert/strict";
import test from "node:test";
import { getAgentDag } from "../src/agent-orchestration-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import {
  recordProviderConnectionVerification,
  upsertProviderConnection,
} from "../src/provider-connection-store.js";
import { getSession } from "../src/session-store.js";
import {
  getJson,
  postJson,
  resetTestRoot,
  seedAgentProfile,
  startTestServer,
} from "./helpers.js";

const LONG_TASK_TIMEOUT_MS = 30_000;

type ProviderHarness = {
  fetchImpl: typeof fetch;
  callsByPhase: Map<string, number>;
};

function configureLongTaskAgents() {
  getCapabilityPluginHost().ensureDiscovered();
  const connection = upsertProviderConnection({
    connection_id: "long-task-e2e-provider",
    name: "Long task E2E Provider",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "openai-compatible",
    base_url: "https://long-task-e2e.example",
    models: ["long-task-e2e-model"],
    default_model: "long-task-e2e-model",
    api_key: "test-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "verified by the isolated E2E harness",
    duration_ms: 1,
    model: "long-task-e2e-model",
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Long Task Orchestrator",
    description: "Owns the confirmed DAG until it reaches a terminal state.",
    provider_connection_id: connection.connection_id,
    agent_runtime: "glm",
    default_skills: [],
    allowed_tools: ["dag_status", "delegate_task"],
    policy_tags: ["autopilot"],
    status: "active",
    metadata: {},
  });
  for (const definition of [
    { agentId: "long-task-worker", name: "Long Task Worker", role: "worker" as const },
    { agentId: "long-task-reviewer", name: "Long Task Reviewer", role: "reviewer" as const },
  ]) {
    upsertAgentDefinition({
      agentId: definition.agentId,
      name: definition.name,
      createdBy: "long-task-e2e",
      version: {
        role: definition.role,
        model_policy: {
          deployment_id: null,
          provider_connection_id: connection.connection_id,
          model: "long-task-e2e-model",
          allow_runtime_override: false,
        },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 },
        skill_policy: { locked_skills: [], dynamic_activation: false, denied_skills: [] },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  return connection;
}

function providerPhase(body: Record<string, unknown>): string {
  const prompt = JSON.stringify(body.messages || []);
  if (prompt.includes("Act as the Main Agent completing a multi-Agent task")) return "synthesis";
  if (prompt.includes("Return exactly one raw JSON object") || prompt.includes("independently review every criterion")) return "review";
  if (prompt.includes("Map the existing modules and constraints")) return "discovery";
  if (prompt.includes("Design the implementation approach")) return "design";
  if (prompt.includes("Implement the feature using both upstream results")) return "implementation";
  if (prompt.includes("Run the full verification plan")) return "verification";
  return "unknown";
}

function phaseResponse(phase: string, call: number): string {
  if (phase === "discovery" && call === 1) {
    return "I will continue to analyze the remaining modules and constraints before delivering the result.";
  }
  if (phase === "review") {
    return JSON.stringify({
      verdict: "accepted",
      criteria: [{ name: "all work complete", passed: true, detail: "All dependency evidence and verification results are present." }],
      issues: [],
      required_revisions: [],
    });
  }
  if (phase === "synthesis") {
    return "The long task completed autonomously. Discovery, design, implementation, verification, and independent review all finished, and the reviewer accepted the result.";
  }
  return `${phase} delivered a complete result with durable evidence.`;
}

function delayedSse(text: string): Response {
  const encoder = new TextEncoder();
  const pieces = text.match(/.{1,48}/gu) || [text];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const enqueue = (payload: string) => {
        if (closed) return;
        controller.enqueue(encoder.encode(payload));
      };
      pieces.forEach((piece, index) => {
        timers.push(setTimeout(() => {
          enqueue(`data: ${JSON.stringify({
            model: "long-task-e2e-model",
            choices: [{ delta: { content: piece }, finish_reason: null }],
          })}\n\n`);
        }, 25 * (index + 1)));
      });
      timers.push(setTimeout(() => {
        if (closed) return;
        enqueue(`data: ${JSON.stringify({
          model: "long-task-e2e-model",
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: Math.max(1, pieces.length * 8) },
        })}\n\n`);
        enqueue("data: [DONE]\n\n");
        closed = true;
        controller.close();
      }, 25 * (pieces.length + 1)));
      // A client may abort after the durable turn completes. Do not enqueue
      // into the already-closed Web Stream in that case.
      return () => {
        closed = true;
        timers.forEach((timer) => clearTimeout(timer));
      };
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function createProviderHarness(): ProviderHarness {
  const callsByPhase = new Map<string, number>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const phase = providerPhase(body);
    const streaming = body.stream === true;
    const call = streaming ? (callsByPhase.get(phase) || 0) + 1 : 0;
    if (streaming) callsByPhase.set(phase, call);
    const content = phaseResponse(phase, call);
    if (streaming) return delayedSse(content);
    return new Response(JSON.stringify({
      model: "long-task-e2e-model",
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 40, completion_tokens: 12 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, callsByPhase };
}

async function createLongTaskProposal(baseUrl: string) {
  const created = await postJson(`${baseUrl}/api/sessions`, {
    title: "Autonomous long task E2E",
    initial_message: "Build and independently verify a medium-sized feature through a durable multi-Agent DAG.",
    provider_connection_id: "long-task-e2e-provider",
    model: "long-task-e2e-model",
    agent_id: "default-agent",
    defer_conversation_reply: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = String(created.body.session?.session_id || "");
  assert.ok(sessionId);
  const session = getSession(sessionId)!;
  const proposed = await executeConversationTool({
    session,
    call: {
      id: `long-task-proposal-${sessionId}`,
      name: "dag_propose",
      arguments: {
        title: "Autonomous five-stage delivery",
        objective: session.current_goal,
        idempotency_key: `long-task-proposal-${sessionId}`,
        nodes: [
          {
            node_id: "discovery",
            name: "Discovery",
            kind: "agent_task",
            objective: "Map the existing modules and constraints, then deliver a complete evidence summary.",
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: [],
            allowed_tools: [],
          },
          {
            node_id: "design",
            name: "Design",
            kind: "agent_task",
            objective: "Design the implementation approach and deliver the final technical plan.",
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: [],
            allowed_tools: [],
          },
          {
            node_id: "implementation",
            name: "Implementation",
            kind: "agent_task",
            objective: "Implement the feature using both upstream results and deliver the completed implementation summary.",
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: ["discovery", "design"],
            allowed_tools: [],
          },
          {
            node_id: "verification",
            name: "Verification",
            kind: "agent_task",
            objective: "Run the full verification plan and deliver terminal test evidence.",
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: ["implementation"],
            allowed_tools: [],
          },
          {
            node_id: "review",
            name: "Independent review",
            kind: "reviewer",
            objective: "Independently review every criterion and return a strict verdict.",
            agent_id: "long-task-reviewer",
            role: "reviewer",
            depends_on: ["verification"],
            allowed_tools: [],
          },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.ok(proposalId);
  return { sessionId, proposalId };
}

async function waitForLongTask(baseUrl: string, sessionId: string, dagId: string) {
  const deadline = Date.now() + LONG_TASK_TIMEOUT_MS;
  let lastDagBody: any = null;
  while (Date.now() < deadline) {
    const [dagResponse, messagesResponse] = await Promise.all([
      getJson(`${baseUrl}/api/agent-dags/${encodeURIComponent(dagId)}`),
      getJson(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=500`),
    ]);
    assert.equal(dagResponse.status, 200, JSON.stringify(dagResponse.body));
    assert.equal(messagesResponse.status, 200, JSON.stringify(messagesResponse.body));
    lastDagBody = dagResponse.body;
    const summary = messagesResponse.body.items.find((message: any) => message.content?.orchestration_summary === true);
    if (dagResponse.body.dag?.status === "completed" && summary) {
      return { dagBody: dagResponse.body, messages: messagesResponse.body.items };
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Long task did not complete within ${LONG_TASK_TIMEOUT_MS}ms: ${JSON.stringify(lastDagBody?.dag || null)}`);
}

function assertLongTaskEvidence(input: {
  dagId: string;
  dagBody: any;
  events: any[];
  messages: any[];
  callsByPhase: Map<string, number>;
  userMessagesBeforeConfirmation: number;
}) {
  assert.equal(input.dagBody.dag.status, "completed");
  assert.equal(input.dagBody.dag.nodes.length, 5);
  assert.equal(input.dagBody.dag.nodes.every((node: any) => node.status === "completed"), true);
  const executableNodes = input.dagBody.dag.nodes.filter((node: any) => node.kind !== "end");
  assert.equal(new Set(executableNodes.map((node: any) => node.objective)).size, executableNodes.length);
  assert.equal(executableNodes.every((node: any) => node.acceptance_criteria?.length > 0 && node.verification_steps?.length > 0), true);
  assert.equal(executableNodes.every((node: any) => Object.keys(node.output_contract || {}).length > 0), true);

  const nodeByName = new Map(input.dagBody.dag.nodes.map((node: any) => [node.name, node]));
  const discovery = nodeByName.get("Discovery") as any;
  const design = nodeByName.get("Design") as any;
  const implementation = nodeByName.get("Implementation") as any;
  const verification = nodeByName.get("Verification") as any;
  // Semantic continuation is completed inside one durable node attempt.
  assert.equal(discovery.metadata.completion_attempts, 1);
  assert.ok((input.callsByPhase.get("discovery") || 0) >= 2);
  assert.equal(input.events.filter((event) => event.node_id === discovery.node_id && event.type === "node.completed").length, 1);

  const sequence = (node: any, type: string) => input.events.find((event) => event.node_id === node.node_id && event.type === type)?.sequence || 0;
  assert.ok(sequence(implementation, "node.started") > sequence(discovery, "node.completed"));
  assert.ok(sequence(implementation, "node.started") > sequence(design, "node.completed"));
  assert.ok(sequence(verification, "node.started") > sequence(implementation, "node.completed"));
  assert.ok(input.events.some((event) => event.type === "run.completed"));

  const userMessagesAfterCompletion = input.messages.filter((message) => message.role === "user").length;
  assert.equal(userMessagesAfterCompletion, input.userMessagesBeforeConfirmation);
  assert.ok(input.messages.filter((message) => message.kind === "agent_activity").length >= 10);
  assert.ok(input.messages.some((message) => message.content?.orchestration_summary === true && message.content?.agent_dag_id === input.dagId));
  assert.equal(input.callsByPhase.get("review"), 1);
  assert.equal(input.callsByPhase.get("synthesis"), 1);
}

test("confirmed long task runs every dependent node and returns a final answer without another user turn", async () => {
  resetTestRoot();
  configureLongTaskAgents();
  const provider = createProviderHarness();
  const server = await startTestServer({ conversation: { fetchImpl: provider.fetchImpl } });
  try {
    const { sessionId, proposalId } = await createLongTaskProposal(server.baseUrl);
    const before = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages?limit=500`);
    const userMessagesBeforeConfirmation = before.body.items.filter((message: any) => message.role === "user").length;
    assert.equal(userMessagesBeforeConfirmation, 1);

    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposalId}/confirm`, {
      confirmed_by: "long-task-e2e-user",
      start: true,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.agent_dag?.dag_id || "");
    assert.ok(dagId.startsWith("agent_dag_"));

    const completed = await waitForLongTask(server.baseUrl, sessionId, dagId);
    const eventResponse = await getJson(`${server.baseUrl}/api/agent-dags/${dagId}/events?limit=500`);
    assert.equal(eventResponse.status, 200);
    assertLongTaskEvidence({
      dagId,
      dagBody: completed.dagBody,
      events: eventResponse.body.items,
      messages: completed.messages,
      callsByPhase: provider.callsByPhase,
      userMessagesBeforeConfirmation,
    });
    assert.equal(getSession(sessionId)?.status, "completed");
  } finally {
    await server.close();
  }
});

test("supervisor takes over a confirmed but undispatched long task without user prompting", async () => {
  resetTestRoot();
  configureLongTaskAgents();
  const provider = createProviderHarness();
  const server = await startTestServer({ conversation: { fetchImpl: provider.fetchImpl } });
  try {
    const { sessionId, proposalId } = await createLongTaskProposal(server.baseUrl);
    const before = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages?limit=500`);
    const userMessagesBeforeConfirmation = before.body.items.filter((message: any) => message.role === "user").length;
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposalId}/confirm`, {
      confirmed_by: "long-task-e2e-user",
      start: false,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.agent_dag?.dag_id || "");
    assert.equal(getAgentDag("default", dagId)?.status, "ready");
    assert.equal(provider.callsByPhase.size, 0);

    const supervision = server.app.locals.superviseAgentDags();
    assert.ok(supervision.started.includes(dagId), JSON.stringify(supervision));
    const completed = await waitForLongTask(server.baseUrl, sessionId, dagId);
    await server.app.locals.waitForAgentDagSupervisorIdle();
    const eventResponse = await getJson(`${server.baseUrl}/api/agent-dags/${dagId}/events?limit=500`);
    assertLongTaskEvidence({
      dagId,
      dagBody: completed.dagBody,
      events: eventResponse.body.items,
      messages: completed.messages,
      callsByPhase: provider.callsByPhase,
      userMessagesBeforeConfirmation,
    });
  } finally {
    await server.close();
  }
});
