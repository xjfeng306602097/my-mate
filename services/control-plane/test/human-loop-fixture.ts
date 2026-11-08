import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { providerInstructionText } from "./provider-instruction-text.js";
import { addAgentDagTask, createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";

export interface HumanLoopProviderMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
}

export interface HumanLoopProviderRequest {
  messages: HumanLoopProviderMessage[];
  [key: string]: unknown;
}

export function seedHumanLoopFixture(options: { autoResume?: boolean } = {}) {
  const connection = upsertProviderConnection({ connection_id: "human-loop-fixture", name: "Human Loop deterministic fixture",
    agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture"],
    default_model: "fixture", api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), duration_ms: 1, model: "fixture", detail: "Deterministic fixture, not a real Provider test." });
  upsertAgentDefinition({ agentId: "human-loop-agent", name: "Human Loop Agent", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["request_human_input", "human_review_decide", "dag_status"], denied_tools: [], max_tool_rounds: 20 },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "human-loop-agent" });
  const session = createSession({ title: "Human Loop production E2E", provider_connection_id: connection.connection_id, model: "fixture", agent_id: binding.agent_id });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Frontend and backend human revision",
    objective: "Build both branches, review, then obtain human acceptance. Revise only the selected branch.",
    orchestratorBinding: binding, idempotencyKey: session.session_id, createdBy: session.created_by,
    policy: { max_total_agent_runs: 40, max_total_tool_rounds: 300, max_concurrency: 2 } });
  const frontend = addAgentDagTask({ dag, name: "Frontend", objective: "HUMAN_FRONTEND: produce the requested frontend result.", binding,
    allowedTools: ["request_human_input"], idempotencyKey: "frontend" });
  const backend = addAgentDagTask({ dag, name: "Backend", objective: "HUMAN_BACKEND: produce the requested backend result.", binding,
    allowedTools: ["request_human_input"], idempotencyKey: "backend" });
  const review = addAgentDagTask({ dag, name: "Review", objective: 'HUMAN_REVIEW: offline review of provided inputs only. Return {"approved":true} when frontend and backend results are acceptable. Do not search.', binding,
    allowedTools: [], dependsOn: [frontend.node.node_id, backend.node.node_id], idempotencyKey: "review" });
  review.node.rework = { when: { path: "output.approved", operator: "equals", value: false },
    allowed_target_node_ids: [frontend.node.node_id, backend.node.node_id], target_node_ids_path: "revision_node_ids",
    return_to_node_id: review.node.node_id, max_rounds: 8 };
  const human = addAgentDagTask({ dag, name: "Human acceptance", objective: "Accept the release or request focused revision.", binding, kind: "human_gate",
    dependsOn: [review.node.node_id], humanGate: { gate_type: "approval", prompt: "请审核前后端成果，或提出需要调整的内容。", input_schema: {}, auto_resume: options.autoResume ?? true }, idempotencyKey: "human" });
  human.node.rework = { when: { path: "output.decision", operator: "equals", value: "rejected" },
    allowed_target_node_ids: [], target_node_ids_path: null, return_to_node_id: review.node.node_id, max_rounds: 8 };
  addAgentDagTask({ dag, name: "Testing passed", objective: "Deliver only after human acceptance.", binding, kind: "end",
    dependsOn: [human.node.node_id], condition: { path: `gates.${human.node.node_id}.decision`, operator: "equals", value: "approved" }, idempotencyKey: "end" });
  saveAgentDag(dag);
  return { session, dag, frontend, backend, review, human, connection, ...humanLoopFixtureProvider(frontend.node.node_id) };
}

export function humanLoopFixtureProvider(frontendNodeId: string) {
  const requests: Array<{ mode: string; body: HumanLoopProviderRequest }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as HumanLoopProviderRequest;
    const system = providerInstructionText(body as unknown as Record<string, unknown>);
    const text = JSON.stringify(body.messages.filter((message) => message.role === "user").at(-1));
    const mode = system.includes("collaborating with a human") ? "consultation" : text.includes("HUMAN_FRONTEND") ? "frontend"
      : text.includes("HUMAN_BACKEND") ? "backend" : text.includes("HUMAN_REVIEW") ? "review" : "other";
    requests.push({ mode, body });
    let content = mode === "review" ? '{"approved":true}' : `${mode} result completed.`;
    let calls: NonNullable<HumanLoopProviderMessage["tool_calls"]> = [];
    if (mode === "consultation") {
      content = "建议只调整前端布局，保留后端成果。";
      if (body.messages.at(-1)?.role !== "tool") {
        const approved = text.includes("审核通过");
        calls = [{ id: `decision-${requests.length}`, type: "function", function: { name: "human_review_decide",
          arguments: JSON.stringify({ decision: approved ? "approve" : "revise", target_node_ids: approved ? [] : [frontendNodeId], feedback: "调整前端布局，保留后端", summary: content }) } }];
      }
    }
    return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: calls.length ? null : content,
      ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 120, completion_tokens: 25 } });
  };
  return { requests, fetchImpl };
}
