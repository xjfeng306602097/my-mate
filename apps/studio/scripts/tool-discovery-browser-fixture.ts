import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const dataDir = process.env.MY_MATE_TOOL_DISCOVERY_DATA_DIR;
if (!dataDir) throw new Error("An isolated MY_MATE_TOOL_DISCOVERY_DATA_DIR is required.");
process.env.MY_MATE_DATA_DIR = path.resolve(dataDir);
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "tool-discovery-fixture-secret-key-32";
const { overrideDataDir } = await import("../../../services/control-plane/src/config.js");
const { createJsonStorageBackend, setJsonStorageBackend } = await import("../../../services/control-plane/src/storage-backend.js");
const { createApp } = await import("../../../services/control-plane/src/app.js");
const { ConversationWebSocketHub } = await import("../../../services/control-plane/src/conversation-websocket.js");
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../../../services/control-plane/src/provider-connection-store.js");
const { upsertAgentDefinition } = await import("../../../services/control-plane/src/agent-runtime-store.js");
const { listConversationActions } = await import("../../../services/control-plane/src/conversation-action-store.js");
const { listSessionDagProposals } = await import("../../../services/control-plane/src/dag-proposal-store.js");
const { listAgentDags, listAgentDagGates } = await import("../../../services/control-plane/src/agent-orchestration-store.js");
const { getLatestTaskCheckpoint, listTaskCheckpoints } = await import("../../../services/control-plane/src/task-checkpoint-store.js");
const { createSession, saveSession } = await import("../../../services/control-plane/src/session-store.js");
const { createSessionMessage } = await import("../../../services/control-plane/src/session-message-store.js");
const { evaluateOrchestrationPolicy } = await import("../../../services/control-plane/src/orchestration-policy.js");
const { registerWorkspaceBinding } = await import("../../../services/control-plane/src/workspace-binding-store.js");
const { getConversationCodingTransaction } = await import("../../../services/control-plane/src/conversation-coding-workspace.js");
const { listAgentRuns } = await import("../../../services/control-plane/src/agent-runtime-store.js");
const { agentDagAggregationProjection } = await import("../../../services/control-plane/src/agent-dag-delivery.js");

overrideDataDir(path.resolve(dataDir));
setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
const connection = upsertProviderConnection({ connection_id: "discovery-provider", name: "Tool discovery fixture", agent_runtime: "codex",
  protocol: "openai-compatible", base_url: "http://127.0.0.1:1/v1", models: ["discovery-model"], default_model: "discovery-model",
  api_key: "fixture-key", credential_source: "managed", status: "active" });
recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
  model: "discovery-model", duration_ms: 1, detail: "Deterministic local fixture, not an external model" });
const kanban = JSON.parse(readFileSync(new URL("../../../services/control-plane/test/fixtures/kanban-stage-parallel.json", import.meta.url), "utf8"));
for (const [connectionId, models] of [["deepseek", ["deepseek-v4-pro", "deepseek-flash"]], ["quya-api", ["gpt-6.1-sol"]]] as const) {
  upsertProviderConnection({ connection_id: connectionId, name: connectionId, agent_runtime: "codex", protocol: "openai-compatible",
    base_url: "http://127.0.0.1:1/v1", models: [...models], default_model: models[0], api_key: "fixture-key", credential_source: "managed", status: "active" });
  for (const model of models) recordProviderConnectionVerification(connectionId, { status: "verified", tested_at: new Date().toISOString(),
    model, duration_ms: 1, detail: "Deterministic local fixture, not an external model" });
}
upsertAgentDefinition({ agentId: "discovery-worker", name: "Discovery worker", createdBy: "test", version: {
  role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "discovery-model", allow_runtime_override: true },
  tool_policy: { allowed_tools: ["agent_dependency_result_read", "agent_task_context_read", "workspace_status", "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations", "workspace_run_command"], denied_tools: [], max_tool_rounds: 4 },
  workspace_policy: { read: true, write: true, allowed_project_ids: [] },
} });
upsertAgentDefinition({ agentId: "repair-pinned-worker", name: "Pinned repair fixture", createdBy: "test", version: {
  role: "worker", model_policy: { deployment_id: null, provider_connection_id: "deepseek", model: "deepseek-v4-pro", allow_runtime_override: false },
  tool_policy: { allowed_tools: ["workspace_status", "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations", "workspace_run_command"], denied_tools: [], max_tool_rounds: 4 },
  workspace_policy: { read: true, write: true, allowed_project_ids: [] },
} });
const kanbanProposal = {
  title: kanban.definition.title, objective: kanban.definition.objective, idempotency_key: "kanban-stage-parallel-browser",
  nodes: kanban.definition.nodes.map((node: Record<string, any>) => {
    const { agent_selector, metadata, ...fields } = node;
    return { ...fields, agent_id: agent_selector ? "discovery-worker" : null, role: agent_selector?.role,
      execution_purpose: metadata.execution_purpose, evidence_mode: metadata.evidence_mode,
      requires_upstream_evidence: metadata.requires_upstream_evidence, outcome_path: metadata.outcome_path };
  }),
  edges: kanban.definition.edges.filter((edge: Record<string, any>) => edge.metadata.derived_from !== "depends_on")
    .map(({ metadata, ...edge }: Record<string, any>) => edge),
};
const requests: Array<{ mode: string; round: number; tools: string[] }> = [];
const handoffProposal = {
  title: "HANDOFF_DAG_E2E", objective: "两个顺序节点，架构写入两份设计文件，实现节点读取后创建前端文件。", idempotency_key: "browser-handoff-plan",
  nodes: [
    { node_id: "architecture", name: "Architecture handoff", kind: "agent_task", agent_id: "discovery-worker", role: "worker",
      objective: "HANDOFF_ARCHITECTURE_E2E 实际创建docs/architecture.md和docs/api-contract.md。", depends_on: [],
      allowed_tools: ["workspace_apply_operations"], max_tool_rounds: 4 },
    { node_id: "implementation", name: "Implementation handoff", kind: "agent_task", agent_id: "discovery-worker", role: "worker",
      objective: "HANDOFF_IMPLEMENTATION_E2E 读取架构文件后，实际创建frontend/src/api.ts和frontend/.env.example。", depends_on: ["architecture"],
      allowed_tools: ["workspace_read_text", "workspace_apply_operations"], max_tool_rounds: 4 },
  ],
};
const recoveryProposal = { ...handoffProposal, title: "RECOVERY_DAG_E2E", idempotency_key: "browser-recovery-plan",
  nodes: handoffProposal.nodes.map(node => ({ ...node, objective: node.objective.replace("HANDOFF_", "RECOVERY_"),
    max_tool_rounds: node.node_id === "architecture" ? 1 : 4 })) };
const fetchImpl: typeof fetch = async (_url, init) => {
  const request = JSON.parse(String(init?.body));
  const messages = JSON.stringify(request.messages);
  const latestUser = JSON.stringify([...request.messages].reverse().find((message: { role: string; content: unknown }) =>
    message.role === "user" && !JSON.stringify(message.content || "").includes("Server instructions for this turn only"))?.content || "");
  const assignment = JSON.stringify([...request.messages].reverse().find((message: { role: string; content: unknown }) =>
    message.role === "user" && JSON.stringify(message.content).includes("The DAG Proposal has been confirmed and this is an execution turn"))?.content || "");
  const mode = latestUser.includes("PLANNING_REPAIR_REVISION") ? "planning-repair-revision"
    : latestUser.includes("PLANNING_REPAIR_E2E") ? "planning-repair"
    : assignment.includes("RECOVERY_ARCHITECTURE_E2E") ? "recovery-architecture"
    : assignment.includes("RECOVERY_IMPLEMENTATION_E2E") ? "recovery-implementation"
    : messages.includes("RECOVERY_DAG_E2E") && messages.includes("Act as the Main Agent completing a multi-Agent task.") ? "recovery-summary"
    : messages.includes("RECOVERY_DAG_E2E") ? "recovery"
    : assignment.includes("HANDOFF_ARCHITECTURE_E2E") ? "handoff-architecture"
    : assignment.includes("HANDOFF_IMPLEMENTATION_E2E") ? "handoff-implementation"
    : messages.includes("HANDOFF_DAG_E2E") && messages.includes("Act as the Main Agent completing a multi-Agent task.") ? "handoff-summary"
    : messages.includes("HANDOFF_DAG_E2E") ? "handoff"
    : latestUser.includes("Change the frontend task to also cover keyboard dragging.") ? "kanban-plain-edit"
    : latestUser.includes("人工审核不过之后，返还给前端/后端开发") ? "kanban-revision"
    : messages.includes("团队任务看板系统") ? "kanban" : messages.includes("DISCOVERY_ONLY_E2E") ? "discovery" : messages.includes("CLARIFICATION_E2E") ? "clarification" : "proposal";
  const round = requests.filter(item => item.mode === mode).length + 1;
  const behavior = mode.replace(/^recovery/u, "handoff");
  const tools = (request.tools || []).map((tool: { function: { name: string } }) => tool.function.name);
  const discoveredName = mode === "discovery" ? "agent_list" : "dag_propose";
  requests.push({ mode, round, tools });
  const childExecution = ["handoff-architecture", "handoff-implementation"].includes(behavior);
  assert.ok(round <= (mode === "planning-repair-revision" ? 4 : mode === "planning-repair" ? 3 : mode === "recovery-architecture" ? 4 : behavior === "handoff-summary" ? 1 : behavior === "handoff-implementation" || mode === "kanban-plain-edit" ? 3 : 2), `Unexpected planning or child retry (${mode}:${round} tools=${tools.join(",")} latestUser=${latestUser.slice(0, 120)})`);
  if (behavior === "handoff-implementation" && round > 1) {
    assert.ok(request.messages.some((message: { role: string; content: unknown }) => message.role === "tool"
      && JSON.stringify(message.content).includes("GET /api/tasks")), "The dependent Agent must receive the actual upstream file content");
  }
  if (mode === "discovery") assert.ok(tools.includes("tool_search"));
  if (!childExecution && behavior !== "handoff-summary" && (round > 1 || !["discovery", "kanban-plain-edit", "planning-repair-revision"].includes(mode))) assert.ok(tools.includes(discoveredName), `Required schema was not hydrated: ${mode}:${round}: ${tools.join(",")}`);
  if (mode === "discovery" && round === 1) assert.ok(!tools.includes(discoveredName), "Discovery case must begin with lazy schemas");
  if (mode === "kanban-plain-edit" && round === 1) {
    assert.ok(tools.includes("tool_search") && !tools.includes("dag_propose"), "A plain-language edit starts with lazy discovery");
    assert.ok(!tools.includes("delegate_task") && !tools.includes("delegate_batch"), "Revision must not enable dispatch");
  }
  const revisionUsesDiscovery = mode === "planning-repair-revision"
    && (requests.find(item => item.mode === mode && item.round === 1)?.tools.includes("tool_search") ?? tools.includes("tool_search"));
  let revisedProposal;
  const repairRound = round - (revisionUsesDiscovery ? 1 : 0);
  if (mode.startsWith("planning-repair") && repairRound > 0 && repairRound < 3) {
    revisedProposal = structuredClone(kanbanProposal);
    revisedProposal.idempotency_key = `${mode}-${round}`;
    revisedProposal.title = `${mode} round ${round}`;
    revisedProposal.objective = `本次规划修订：${kanbanProposal.objective}`;
    for (const node of revisedProposal.nodes) node.objective = `本节点职责：${node.objective}`;
    if (mode === "planning-repair" && round === 1) delete revisedProposal.nodes.find(node => node.kind === "human_gate")!.objective;
    if (mode === "planning-repair-revision") {
      const previous = [...request.messages].reverse().find((message: { role: string; content: unknown }) =>
        message.role === "tool" && JSON.stringify(message.content).includes("proposal_id"));
      const previousResult = previous && typeof previous.content === "string" ? JSON.parse(previous.content) : previous?.content;
      const world = [...request.messages].reverse().find((message: { role: string; content: unknown }) => String(message.content).includes("Authoritative World State"));
      const proposalId = repairRound === 1 ? String(world?.content).match(/"dag_proposal"\s*:\s*\{\s*"proposal_id"\s*:\s*"([^"]+)"/u)?.[1] : previousResult?.proposal?.proposal_id;
      assert.ok(proposalId, "A repair must target the saved current Proposal receipt");
      revisedProposal.supersedes_proposal_id = proposalId;
      if (repairRound === 1) {
        for (const node of revisedProposal.nodes) if (node.agent_id) node.agent_id = "repair-pinned-worker";
      } else assert.equal(previousResult.proposal.status, "draft", "The route conflict must produce a real unreviewable draft");
    }
  }
  if (mode === "kanban-revision" && round === 1 || mode === "kanban-plain-edit" && round === 2) {
    const world = [...request.messages].reverse().find((message: { role: string; content: unknown }) =>
      String(message.content).includes("Authoritative World State"));
    const proposalId = String(world?.content).match(/"dag_proposal"\s*:\s*\{\s*"proposal_id"\s*:\s*"([^"]+)"/u)?.[1];
    assert.ok(proposalId, "The model must receive the current saved Proposal, not assume it is absent");
    revisedProposal = { ...kanbanProposal, supersedes_proposal_id: proposalId, idempotency_key: `${mode}-revision`,
      nodes: kanbanProposal.nodes.map(node => node.node_id === "human_acceptance" ? { ...node,
        objective: "人工批准后进入Testing；拒绝则先交给前后端开发返工，完成后重新Review并再次人工验收。",
        human_gate: { ...node.human_gate, prompt: "批准后进入Testing；拒绝请选择返工节点并填写问题，所选开发节点先返工，再Review并重新人工验收。",
          input_schema: { ...node.human_gate.input_schema, properties: { ...node.human_gate.input_schema.properties,
            revision_node_ids: { type: "array", items: { type: "string", enum: ["frontend_implementation", "backend_implementation"] }, uniqueItems: true } },
            required: [...node.human_gate.input_schema.required, "revision_node_ids"] } },
        rework: { ...node.rework, allowed_target_node_ids: ["frontend_implementation", "backend_implementation"], target_node_ids_path: "output.revision_node_ids" } } : node) };
    if (mode === "kanban-plain-edit") revisedProposal.nodes = revisedProposal.nodes.map(node => node.node_id === "frontend_implementation"
      ? { ...node, objective: `${node.objective} 补充键盘拖拽的实现与验证。` } : node);
  }
  const call = behavior === "handoff-architecture" && round === 1 ? { name: "workspace_apply_operations", arguments: {
    idempotency_key: "handoff-architecture-write", operations: [
      { kind: "write", path: "docs/architecture.md", content: "# Architecture\nREST API handoff.\n" },
      { kind: "write", path: "docs/api-contract.md", content: "# API contract\nGET /api/tasks\n" },
    ].slice(0, mode === "recovery-architecture" ? 1 : 2) } }
    : mode === "recovery-architecture" && round === 3 ? { name: "workspace_apply_operations", arguments: {
      idempotency_key: "handoff-api-contract-write", operations: [{ kind: "write", path: "docs/api-contract.md", content: "# API contract\nGET /api/tasks\n" }] } }
    : behavior === "handoff-implementation" && round === 1 ? { name: "workspace_read_text", arguments: { path: "docs/api-contract.md" } }
    : behavior === "handoff-implementation" && round === 2 ? { name: "workspace_apply_operations", arguments: {
      idempotency_key: "handoff-implementation-write", operations: [
        { kind: "write", path: "frontend/src/api.ts", content: "export const tasksEndpoint = '/api/tasks';\n" },
        { kind: "write", path: "frontend/.env.example", content: "VITE_API_BASE_URL=http://localhost:3000\n" },
      ] } }
    : behavior === "handoff" && round === 1 ? { name: "dag_propose", arguments: mode === "recovery" ? recoveryProposal : handoffProposal }
    : mode === "discovery" && round === 1 ? { name: "tool_search", arguments: { query: `+${discoveredName}`, limit: 1 } }
    : mode === "kanban-plain-edit" && round === 1 ? { name: "tool_search", arguments: { query: "+dag_propose", limit: 1 } }
    : mode === "planning-repair-revision" && revisionUsesDiscovery && round === 1 ? { name: "tool_search", arguments: { query: "+dag_propose", limit: 1 } }
    : mode === "kanban" && round === 1 ? { name: "dag_propose", arguments: kanbanProposal }
    : revisedProposal ? { name: "dag_propose", arguments: revisedProposal }
    : !childExecution && !["discovery", "handoff-summary"].includes(behavior) && round === 1 ? { name: "dag_propose", arguments: {
      title: "Tool discovery UI regression plan", objective: "为团队看板准备并行的 UX 和后端架构设计，等待用户确认后执行。", idempotency_key: "browser-discovery-plan",
      nodes: [
        { node_id: "ux", name: "UX design", kind: "agent_task", objective: "设计看板的用户界面。", agent_id: "discovery-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated" },
        { node_id: "architecture", name: "Backend architecture", kind: "agent_task", objective: "设计后端接口和数据结构。", agent_id: "discovery-worker", role: "worker", depends_on: [], allowed_tools: [], evidence_mode: "simulated" },
      ],
    } } : null;
  const content = call ? null : mode.startsWith("planning-repair") ? `${mode === "planning-repair" ? "PLANNING_REPAIR_OK" : "PLANNING_REVISION_OK"}：规划已修正，等待人工确认，未执行任务。`
    : behavior === "handoff-summary" ? "HANDOFF_COMPLETE：架构与实现已顺序完成，四份文件已保存到共享沙箱，等待用户审阅后应用。"
    : mode === "recovery-architecture" && round === 2 ? "The architecture draft is saved. docs/api-contract.md is not written yet."
    : childExecution ? "The assigned work is complete. Files are saved in the shared workspace."
    : mode === "kanban-plain-edit" ? "TOOL_PLAIN_EDIT_OK：前端任务已加入键盘拖拽，模型与其它节点未变，等待确认。"
    : mode === "kanban-revision" ? "TOOL_REVISION_OK：新版计划已保存，人工驳回后先返工前后端再Review，尚未执行。"
    : mode === "discovery" ? "TOOL_DISCOVERY_OK：已找到 agent_list，未创建或执行工作流。" : "TOOL_PROPOSAL_OK：计划已保存，等待确认，尚未启动任何 Agent。";
  const calls = call ? [{ index: 0, id: `${mode}-${round}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] : [];
  const payload = { model: request.model, choices: [{ delta: { content, ...(calls.length ? { tool_calls: calls } : {}) },
    finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
  return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
const app = createApp({ conversation: { fetchImpl } });
app.post("/api/__e2e/bind-workspace/:sessionId", (req, res) => {
  const root = path.join(path.resolve(dataDir), "handoff-project");
  mkdirSync(root, { recursive: true });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: req.params.sessionId, desktopInstanceId: "isolated-browser-e2e",
    capabilityId: "isolated-browser-e2e", rootPath: root, access: "sandbox-write", scope: "session" });
  res.json({ ok: true });
});
app.post("/api/__e2e/seed-clarification", (_req, res) => {
  const session = createSession({ title: "CLARIFICATION_E2E", provider_connection_id: connection.connection_id, model: "discovery-model" });
  session.current_goal = "CLARIFICATION_E2E 整个开发流程你需要结合DAG流程来做，为团队看板安排 UX 和后端架构两个并行设计节点，保存计划，等待确认后执行。";
  session.metadata.orchestration_decision = evaluateOrchestrationPolicy({ missionSpec: null, userText: "为什么没有可调用的？" });
  saveSession(session);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
    text: "是否所有注册用户共用看板，并接受默认技术栈？", completion_contract: { status: "satisfied", awaiting_user_reply: true },
  } });
  res.json({ session_id: session.session_id });
});
app.get("/api/__e2e/state/:sessionId", (req, res) => {
  const dags = listAgentDags("default", req.params.sessionId);
  const runs = listAgentRuns("default").filter(run => dags.some(dag => dag.dag_id === run.workflow_run_id) && run.node_run_id);
  const transaction = getConversationCodingTransaction(req.params.sessionId);
  const workspaceFiles = ["docs/architecture.md", "docs/api-contract.md", "frontend/src/api.ts", "frontend/.env.example"]
    .filter(file => transaction && existsSync(path.join(transaction.sandbox_root, file)));
  res.json({ requests, actions: listConversationActions(req.params.sessionId), proposals: listSessionDagProposals(req.params.sessionId),
    dags, checkpoint: getLatestTaskCheckpoint(req.params.sessionId), workspace_files: workspaceFiles,
    aggregation: dags.map(dag => agentDagAggregationProjection(dag.workspace_id, dag)),
    gates: dags.flatMap(dag => listAgentDagGates(dag.workspace_id, dag.dag_id)),
    child_runs: runs.map(run => ({ node_id: run.node_run_id, session_id: run.session_id, status: run.status,
      checkpoints: run.session_id ? listTaskCheckpoints(run.session_id).map(checkpoint => ({ id: checkpoint.checkpoint_id, status: checkpoint.status })) : [],
      actions: run.session_id ? listConversationActions(run.session_id).map(action => ({ tool: action.tool_name, status: action.status })) : [] })) });
});
const server = http.createServer(app);
const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
hub.attach(server);
server.listen(Number(process.env.MY_MATE_TOOL_DISCOVERY_PORT), "127.0.0.1", () => console.log("tool discovery fixture ready"));
