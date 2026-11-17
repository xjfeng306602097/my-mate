import assert from "node:assert/strict";
import test from "node:test";
import { getAgentDag, listAgentResults, listAgentTasks } from "../src/agent-orchestration-store.js";
import { listAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import {
  recordProviderConnectionVerification,
  upsertProviderConnection,
} from "../src/provider-connection-store.js";
import { createSessionAttachment } from "../src/session-attachment-store.js";
import { getSession, listSessions } from "../src/session-store.js";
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
  let lastDagBody: LongTaskDagBody | null = null;
  let lastTransportError: unknown = null;
  while (Date.now() < deadline) {
    let dagResponse: Awaited<ReturnType<typeof getJson>>;
    let messagesResponse: Awaited<ReturnType<typeof getJson>>;
    try {
      [dagResponse, messagesResponse] = await Promise.all([
        getJson(`${baseUrl}/api/agent-dags/${encodeURIComponent(dagId)}`),
        getJson(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=500`),
      ]);
    } catch (error) {
      lastTransportError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    assert.equal(dagResponse.status, 200, JSON.stringify(dagResponse.body));
    assert.equal(messagesResponse.status, 200, JSON.stringify(messagesResponse.body));
    const dagBody = dagResponse.body as LongTaskDagBody;
    const messages = messagesResponse.body as { items: MessageWithContent[] };
    lastDagBody = dagBody;
    if (["failed", "cancelled"].includes(dagBody.dag.status)) {
      throw new Error(JSON.stringify({ status: dagBody.dag.status, failures: listAgentRuns("default")
        .filter((run) => run.workflow_run_id === dagId && run.status === "failed")
        .map((run) => ({ node: run.node_run_id, code: run.error_code, message: run.error_message?.slice(0, 800) })) }));
    }
    const summary = messages.items.find((message) => message.content?.orchestration_summary === true);
    if (dagBody.dag?.status === "completed" && summary) {
      return { dagBody, messages: messages.items };
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const persistedDag = getAgentDag("default", dagId);
  const transport = lastTransportError as { message?: string; cause?: { code?: string; message?: string } } | null;
  throw new Error(`Long task did not complete within ${LONG_TASK_TIMEOUT_MS}ms: ${JSON.stringify({ status: lastDagBody?.dag.status,
    nodes: lastDagBody?.dag.nodes.map((node) => ({ name: node.name, status: node.status, error: node.metadata.error_code, attempts: node.metadata.completion_attempts })),
    persisted_status: persistedDag?.status, persisted_nodes: persistedDag?.nodes.map(node => ({ name: node.name, status: node.status, error: node.metadata.error_code })),
    transport_error: transport ? { message: transport.message, cause: transport.cause?.code, detail: transport.cause?.message } : null,
  })}`);
}

function assertLongTaskEvidence(input: {
  dagId: string;
  dagBody: LongTaskDagBody;
  events: LongTaskEvent[];
  messages: MessageWithContent[];
  callsByPhase: Map<string, number>;
  userMessagesBeforeConfirmation: number;
}) {
  assert.equal(input.dagBody.dag.status, "completed");
  assert.equal(input.dagBody.dag.nodes.length, 5);
  assert.equal(input.dagBody.dag.nodes.every((node) => node.status === "completed"), true);
  const executableNodes = input.dagBody.dag.nodes.filter((node) => node.kind !== "end");
  assert.equal(new Set(executableNodes.map((node) => node.objective)).size, executableNodes.length);
  const ordinaryWorkers = executableNodes.filter((node) => node.kind === "agent_task");
  assert.equal(ordinaryWorkers.every((node) => !node.acceptance_criteria?.length && !node.verification_steps?.length), true);
  assert.equal(ordinaryWorkers.every((node) => !Object.keys(node.output_contract || {}).length), true);

  const nodeByName = new Map(input.dagBody.dag.nodes.map((node) => [node.name, node]));
  const discovery = requireLongTaskNode(nodeByName, "Discovery");
  const design = requireLongTaskNode(nodeByName, "Design");
  const implementation = requireLongTaskNode(nodeByName, "Implementation");
  const verification = requireLongTaskNode(nodeByName, "Verification");
  assert.equal(discovery.metadata.completion_attempts, 1);
  assert.equal(input.callsByPhase.get("discovery"), 1);
  assert.equal(input.events.filter((event) => event.node_id === discovery.node_id && event.type === "node.completed").length, 1);

  const sequence = (node: LongTaskNode, type: string) => input.events.find((event) => event.node_id === node.node_id && event.type === type)?.sequence || 0;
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

const FOUR_BRANCH_FACTS = {
  alpha: { city: "Lisbon", salary: 92_000 },
  beta: { city: "Oslo", salary: 118_000 },
  gamma: { city: "Seoul", salary: 84_000 },
  delta: { city: "Toronto", salary: 105_000 },
} as const;
const FOUR_BRANCHES = Object.keys(FOUR_BRANCH_FACTS) as Array<keyof typeof FOUR_BRANCH_FACTS>;

type FourBranchProviderHarness = {
  fetchImpl: typeof fetch;
  joinBundles: JoinDependencyBundle[];
  readResults: Array<Record<string, unknown>>;
  attachedBranches: Set<string>;
};

type JoinDependency = {
  node_id: string;
  result: {
    status: string;
    result_id: string;
    producer_node_id: string;
    producer_task_id: string;
    summary: unknown;
    typed_output?: unknown;
    artifact_refs: Array<Record<string, unknown>>;
  };
};

type JoinDependencyBundle = {
  dependencies?: JoinDependency[];
  [key: string]: unknown;
};

type MessageWithContent = {
  content?: Record<string, unknown>;
  role?: string;
  kind?: string;
};

type LongTaskNode = {
  node_id: string;
  name: string;
  kind: string;
  objective: string;
  status: string;
  metadata: Record<string, unknown>;
  acceptance_criteria?: unknown[];
  verification_steps?: unknown[];
  output_contract?: Record<string, unknown>;
};

type LongTaskDagBody = { dag: { status: string; nodes: LongTaskNode[] } };
type LongTaskEvent = { node_id?: string; type?: string; sequence?: number };

function requireLongTaskNode(nodes: Map<string, LongTaskNode>, name: string): LongTaskNode {
  const node = nodes.get(name);
  if (!node) throw new Error(`Long task node ${name} was not found.`);
  return node;
}

function immediateSse(text: string): Response {
  return new Response(
    `data: ${JSON.stringify({ model: "long-task-e2e-model", choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ model: "long-task-e2e-model", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function messageText(body: Record<string, unknown>): string {
  return (Array.isArray(body.messages) ? body.messages : [])
    .map((message) => {
      const content = message && typeof message === "object" ? (message as Record<string, unknown>).content : "";
      return typeof content === "string" ? content : JSON.stringify(content || "");
    })
    .join("\n");
}

function jsonObjectAt(text: string, start: number): Record<string, unknown> {
  const objectStart = text.indexOf("{", start);
  assert.notEqual(objectStart, -1, "dependency bundle JSON was missing");
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = objectStart; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") quoted = false;
      continue;
    }
    if (character === "\"") quoted = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return JSON.parse(text.slice(objectStart, index + 1));
  }
  throw new Error("dependency bundle JSON was not balanced");
}

function compactedText(value: unknown): string {
  return typeof value === "string"
    ? value
    : value && typeof value === "object" && typeof (value as Record<string, unknown>).value === "string"
      ? String((value as Record<string, unknown>).value)
      : "";
}

function isCompacted(value: unknown): value is { truncated: true; original_bytes: number } {
  return Boolean(value && typeof value === "object" && (value as Record<string, unknown>).truncated === true && typeof (value as Record<string, unknown>).original_bytes === "number");
}

function attachBranchArtifact(branch: keyof typeof FOUR_BRANCH_FACTS, attachedBranches: Set<string>): void {
  if (attachedBranches.has(branch)) return;
  const task = listAgentTasks("default").find((candidate) => candidate.objective.includes(`Research branch ${branch}`));
  const session = task && listSessions().find((candidate) => candidate.metadata?.agent_task_id === task.task_id);
  assert.ok(task, `missing durable task for ${branch}`);
  assert.ok(session, `missing child session for ${branch}`);
  createSessionAttachment({
    sessionId: session!.session_id,
    request: {
      name: `branch-${branch}.json`,
      storage_uri: `memory://four-branch/${branch}.json`,
      mime_type: "application/json",
      size_bytes: 512,
      kind: "report",
      summary: `Durable research artifact for ${branch}.`,
      created_by: "four-branch-e2e",
      metadata: { source: "runtime_artifact", sha256: `sha256-${branch}` },
    },
  });
  attachedBranches.add(branch);
}

function createFourBranchProviderHarness(): FourBranchProviderHarness {
  const harness: FourBranchProviderHarness = { fetchImpl: undefined as unknown as typeof fetch, joinBundles: [], readResults: [], attachedBranches: new Set() };
  harness.fetchImpl = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const prompt = messageText(body);
    if (prompt.includes("Act as the Main Agent completing a multi-Agent task")) {
      return immediateSse("The four-branch research comparison completed.");
    }
    if (prompt.includes("Act as the Main Agent coordinating the existing DAG at a node outcome boundary")) {
      return immediateSse("The completed branches are preserved; remaining work can continue without intervention.");
    }
    const prefix = "Direct dependency manifest (durable Control Plane pins):\n";
    if (prompt.includes(prefix)) {
      const bundle = jsonObjectAt(prompt, prompt.indexOf(prefix) + prefix.length);
      const dependencies = Array.isArray(bundle.dependencies) ? bundle.dependencies as JoinDependency[] : [];
      assert.equal(dependencies.length, 4);
      const messages = body.messages as Array<{ role: string; content: string }>;
      const readMessage = messages.find((message) => message.role === "tool" && message.content.includes('"excerpts"'));
      if (!readMessage) {
        harness.joinBundles.push(bundle);
        const requests = dependencies.map((dependency) => ({
          mode: "inspect", result_id: dependency.result.result_id, field: "summary",
          digest: (dependency.result.summary as Record<string, unknown>).content_digest,
          excerpts: [{ start_marker: '{"branch"', end_marker: ',"padding"', include_content: true }],
        }));
        const tool = { index: 0, id: "read-branch-facts", type: "function", function: {
          name: "agent_dependency_result_read", arguments: JSON.stringify({ mode: "batch", requests }),
        } };
        return new Response(`data: ${JSON.stringify({ model: "long-task-e2e-model", choices: [{ delta: { tool_calls: [tool] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const readResponse = JSON.parse(readMessage.content);
      const results = readResponse.results || readResponse.content?.results;
      assert.ok(Array.isArray(results), `missing batch result: ${readMessage.content.slice(0, 200)}`);
      harness.readResults.push(...results);
      const comparisons = dependencies.map((dependency) => {
        const read = results.find((result: Record<string, unknown>) => result.result_id === dependency.result.result_id);
        const text = read.excerpts[0].content as string;
        const fact = FOUR_BRANCHES.find((branch) => text.includes(FOUR_BRANCH_FACTS[branch].city) && text.includes(String(FOUR_BRANCH_FACTS[branch].salary)));
        assert.ok(fact, `compacted summary lost the branch fact for ${dependency.node_id}: ${JSON.stringify({ summary: compactedText(dependency.result?.summary).slice(0, 150), keys: Object.keys(dependency.result || {}) })}`);
        return { node_id: dependency.node_id, city: FOUR_BRANCH_FACTS[fact].city, salary: FOUR_BRANCH_FACTS[fact].salary };
      });
      return immediateSse(JSON.stringify({ summary: comparisons.map((item) => `${item.city}: ${item.salary}`).join(" | "), comparisons }));
    }
    const branch = FOUR_BRANCHES.find((candidate) => prompt.includes(`Research branch ${candidate}`));
    assert.ok(branch, `unexpected provider prompt: ${prompt.slice(0, 500)}`);
    attachBranchArtifact(branch!, harness.attachedBranches);
    const fact = FOUR_BRANCH_FACTS[branch!];
    const padding = "escaped \\ slash \" quote\" newline\n".repeat(1_300);
    return immediateSse(JSON.stringify({ branch, city: fact.city, salary: fact.salary, findings: `${fact.city} compensation evidence`, padding }));
  };
  return harness;
}

async function createFourBranchProposal(baseUrl: string) {
  const created = await postJson(`${baseUrl}/api/sessions`, {
    title: "Four branch dependency compression E2E",
    initial_message: "Create and execute a durable DAG workflow with four parallel simulated Agent research branches using supplied city and salary facts, then return one durable summary. Do not browse; this is an offline dependency-compression fixture.",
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
      id: `four-branch-proposal-${sessionId}`,
      name: "dag_propose",
      arguments: {
        title: "Four branch research and all-join summary",
        objective: session.current_goal,
        idempotency_key: `four-branch-proposal-${sessionId}`,
        nodes: [
          ...FOUR_BRANCHES.map((branch) => ({
            node_id: `research-${branch}`,
            name: `Research ${branch}`,
            kind: "agent_task",
            objective: `Research branch ${branch}: report ${FOUR_BRANCH_FACTS[branch].city} and salary ${FOUR_BRANCH_FACTS[branch].salary}.`,
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: [],
            allowed_tools: [],
            evidence_mode: "simulated",
          })),
          {
            node_id: "all-join",
            name: "All-join summary",
            kind: "agent_task",
            objective: "All-join summary: compare every direct research result and return the city and salary mapping.",
            agent_id: "long-task-worker",
            role: "worker",
            depends_on: FOUR_BRANCHES.map((branch) => `research-${branch}`),
            join_policy: "all",
            allowed_tools: [],
            evidence_mode: "simulated",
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

test("four branch all-join compacts durable results and completes the main session", { timeout: 60_000 }, async () => {
  resetTestRoot();
  configureLongTaskAgents();
  const provider = createFourBranchProviderHarness();
  const server = await startTestServer({ conversation: { fetchImpl: provider.fetchImpl } });
  try {
    const { sessionId, proposalId } = await createFourBranchProposal(server.baseUrl);
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposalId}/confirm`, {
      confirmed_by: "four-branch-e2e-user",
      start: true,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.agent_dag?.dag_id || "");
    assert.ok(dagId.startsWith("agent_dag_"));

    const completed = await waitForLongTask(server.baseUrl, sessionId, dagId);
    const dag = getAgentDag("default", dagId)!;
    assert.equal(dag.status, "completed");
    assert.equal(dag.nodes.length, 5);
    assert.equal(dag.nodes.every((node) => node.status === "completed"), true);
    assert.equal(provider.attachedBranches.size, 4);
    assert.equal(provider.joinBundles.length, 1);

    const bundle = provider.joinBundles[0];
    assert.ok(Buffer.byteLength(JSON.stringify(bundle), "utf8") <= 32 * 1024);
    const dependencies = bundle.dependencies as JoinDependency[];
    assert.equal(dependencies.length, 4);
    const joinNode = dag.nodes.find((node) => node.name === "All-join summary")!;
    const bindings = joinNode.metadata.dependency_result_bindings as Record<string, { result_id?: string }>;
    for (const branch of FOUR_BRANCHES) {
      const node = dag.nodes.find((candidate) => candidate.name === `Research ${branch}`);
      assert.ok(node);
      const dependency = dependencies.find((candidate) => candidate.node_id === node!.node_id);
      assert.ok(dependency);
      const persistentResult = listAgentResults(node!.task_id)[0];
      assert.ok(persistentResult);
      assert.equal(dependency.result.status, "completed");
      assert.equal(dependency.result.result_id, persistentResult.result_id);
      assert.equal(dependency.result.producer_node_id, node!.node_id);
      assert.equal(dependency.result.producer_task_id, node!.task_id);
      assert.equal(bindings[node!.node_id]?.result_id, dependency.result.result_id);
      const persistentArtifact = persistentResult.artifact_refs[0];
      const bundledArtifact = dependency.result.artifact_refs[0];
      assert.equal(bundledArtifact.artifact_id, persistentArtifact.artifact_id);
      assert.equal(bundledArtifact.name, persistentArtifact.name);
      assert.equal(bundledArtifact.sha256, persistentArtifact.sha256);
      assert.equal(bundledArtifact.name, `branch-${branch}.json`);
      assert.equal(bundledArtifact.sha256, `sha256-${branch}`);
      assert.equal(compactedText(dependency.result.summary), "");
      assert.ok(persistentResult.summary.includes(FOUR_BRANCH_FACTS[branch].city));
      assert.ok(persistentResult.summary.includes(String(FOUR_BRANCH_FACTS[branch].salary)));
      assert.ok(Buffer.byteLength(persistentResult.summary, "utf8") > 32 * 1024);
    }
    assert.equal(provider.readResults.length, 4);
    assert.ok(dependencies.some((dependency) => isCompacted(dependency.result.summary)));
    assert.ok(dependencies.some((dependency) => isCompacted(dependency.result.typed_output)));

    const tasks = listAgentTasks("default", dagId);
    assert.equal(tasks.length, 5);
    assert.equal(tasks.every((task) => task.status === "completed" && listAgentResults(task.task_id).length === 1 && listAgentResults(task.task_id)[0].status === "completed"), true);
    const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dagId);
    const coordinationRuns = runs.filter((run) => run.metadata.orchestration_phase === "coordinate");
    assert.equal(runs.length, dag.nodes.length + 2 + coordinationRuns.length);
    for (const run of coordinationRuns) {
      assert.equal(run.node_run_id, null);
      assert.equal(run.metadata.dag_node_budget_accounting, "separate_coordination_receipt");
      assert.equal(run.status, "completed", JSON.stringify(run));
    }
    const rootRuns = runs.filter((run) => run.node_run_id === null && run.metadata.root_orchestrator === true);
    assert.equal(rootRuns.length, 1);
    assert.equal(rootRuns[0].status, "completed");
    const reduceRuns = runs.filter((run) => run.metadata.orchestration_phase === "reduce");
    assert.equal(reduceRuns.length, 1);
    assert.equal(reduceRuns[0].status, "completed");
    for (const node of dag.nodes) {
      const nodeRuns = runs.filter((run) => run.node_run_id === node.node_id);
      assert.equal(nodeRuns.length, 1);
      assert.equal(nodeRuns[0].status, "completed");
    }
    const joinResult = listAgentResults(joinNode.task_id)[0];
    assert.deepEqual(joinResult.typed_output?.comparisons, FOUR_BRANCHES.map((branch) => {
      const node = dag.nodes.find((candidate) => candidate.name === `Research ${branch}`)!;
      return { node_id: node.node_id, city: FOUR_BRANCH_FACTS[branch].city, salary: FOUR_BRANCH_FACTS[branch].salary };
    }));
    const summaries = completed.messages.filter((message: MessageWithContent) =>
      message.content?.orchestration_summary === true && message.content?.agent_dag_id === dagId,
    );
    assert.equal(summaries.length, 1);
    assert.equal(getSession(sessionId)?.status, "completed");
    assert.equal(getSession(sessionId)?.metadata.latest_aggregated_agent_dag_id, dagId);
  } finally {
    await server.close();
  }
});

test("confirmed long task runs every dependent node and returns a final answer without another user turn", { timeout: 60_000 }, async () => {
  resetTestRoot();
  configureLongTaskAgents();
  const provider = createProviderHarness();
  const server = await startTestServer({ conversation: { fetchImpl: provider.fetchImpl } });
  try {
    const { sessionId, proposalId } = await createLongTaskProposal(server.baseUrl);
    const before = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages?limit=500`);
    const userMessagesBeforeConfirmation = (before.body as { items: MessageWithContent[] }).items.filter((message) => message.role === "user").length;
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

test("supervisor takes over a confirmed but undispatched long task without user prompting", { timeout: 60_000 }, async () => {
  resetTestRoot();
  configureLongTaskAgents();
  const provider = createProviderHarness();
  const server = await startTestServer({ conversation: { fetchImpl: provider.fetchImpl } });
  try {
    const { sessionId, proposalId } = await createLongTaskProposal(server.baseUrl);
    const before = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/messages?limit=500`);
    const userMessagesBeforeConfirmation = (before.body as { items: MessageWithContent[] }).items.filter((message) => message.role === "user").length;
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
