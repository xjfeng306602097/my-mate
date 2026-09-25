import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const reportRoot = path.join(repoRoot, "tmp", "kimi3-deepseek-flash-dag", stamp);
const workspaceRoot = path.join(reportRoot, "workspace");
const dataRoot = path.join(reportRoot, "data");
const sqlitePath = path.join(dataRoot, "_storage", "control-plane.sqlite3");
fs.mkdirSync(workspaceRoot, { recursive: true });
fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });

// Local direct-API requests (this standalone script has no Gateway) are allowed
// only when development identity is explicitly opted in — mirror the test helper.
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
// Every dynamic import below reads these values at module initialization. Keep
// the run's SQLite state inside its timestamped evidence directory.
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_SQLITE_PATH = sqlitePath;
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "node";
// The dedicated mock connection resolves its credential from the process
// environment (no managed secret store / master key), so credential resolution
// stays fully deterministic and in-process for this simulation.
process.env.OPENAI_API_KEY = "e2e-mock-deterministic-secret";

const [
  { createApp },
  { executeConversationTool },
  { getAgentDefinition, upsertAgentDefinition },
  { getAgentDag },
  { getDagProposal, listSessionDagProposals },
  { createSession, getSession, saveSession },
  { createSessionMessage, listSessionMessages },
  { getTaskCheckpoint, listTaskCheckpoints },
  { registerWorkspaceBinding },
  { getRuntimeWorkspaceChangeSet, applyRuntimeWorkspaceChangeSet },
  { upsertProviderConnection, recordProviderConnectionVerification },
  { listAgentDagEvents },
] = await Promise.all([
  import("../src/app.js"),
  import("../src/conversation-tools.js"),
  import("../src/agent-runtime-store.js"),
  import("../src/agent-orchestration-store.js"),
  import("../src/dag-proposal-store.js"),
  import("../src/session-store.js"),
  import("../src/session-message-store.js"),
  import("../src/task-checkpoint-store.js"),
  import("../src/workspace-binding-store.js"),
  import("../src/runtime/workspace-change-set.js"),
  import("../src/provider-connection-store.js"),
  import("../src/agent-dag-event-store.js"),
]);

const kimiModel = "kimi-k3";
const flashModel = "deepseek-v4-flash";

// Verification is stored per connection. Keep one deterministic connection for
// each routed model so this test exercises the same binding gate as production.
function createMockConnection(connectionId: string, name: string, model: string) {
  const connection = upsertProviderConnection({
  connection_id: connectionId,
  name,
  agent_runtime: "codex",
  provider: "opencode-go",
  protocol: "openai-compatible",
  base_url: "https://opencode.ai/zen/go/v1",
  models: [model],
  default_model: model,
  credential_source: "environment",
  credential_env: "OPENAI_API_KEY",
  status: "active",
  metadata: { deterministic_mock: true },
  });
  recordProviderConnectionVerification(connection.connection_id, {
  status: "verified",
  tested_at: new Date().toISOString(),
  detail: "deterministic mock verification (no live network)",
  duration_ms: 1,
  model,
  capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  return connection.connection_id;
}
const kimiConnectionId = createMockConnection("e2e-mock-kimi-k3", "E2E Mock Kimi3", kimiModel);
const flashConnectionId = createMockConnection("e2e-mock-deepseek-flash", "E2E Mock DeepSeek Flash", flashModel);

const agentIds = {
  orchestrator: "e2e-kimi3-orchestrator",
  design: "e2e-kimi3-design",
  frontend: "e2e-dsfl-frontend",
  backend: "e2e-dsfl-backend",
  test: "e2e-dsfl-test",
  reviewer: "e2e-dsfl-reviewer",
};

function ensureAgent(input: {
  agentId: string;
  name: string;
  role: "orchestrator" | "specialist" | "reviewer";
  model: string;
  providerConnectionId: string;
  tools: string[];
  write: boolean;
  prompt: string;
}) {
  const existing = getAgentDefinition(input.agentId);
  // Always upsert so the model binding stays deterministic across re-runs.
  void existing;
  return upsertAgentDefinition({
    agentId: input.agentId,
    name: input.name,
    description: `Deterministic E2E agent (kimi3/deepseek-flash DAG): ${input.name}`,
    createdBy: "kimi3-deepseek-flash-dag-e2e",
    version: {
      role: input.role,
      system_prompt: input.prompt,
      model_policy: {
        deployment_id: null,
        provider_connection_id: input.providerConnectionId,
        model: input.model,
        allow_runtime_override: false,
      },
      tool_policy: {
        allowed_tools: input.tools,
        denied_tools: [],
        max_tool_rounds: 12,
      },
      workspace_policy: {
        read: true,
        write: input.write,
        allowed_project_ids: [],
      },
      autonomy_ceiling: input.write ? "autopilot" : "review_first",
      runtime_policy: {
        runtime: "codex",
        sandbox: "docker",
        timeout_seconds: 1800,
      },
    },
  });
}

ensureAgent({ agentId: agentIds.orchestrator, name: "E2E Kimi3 Orchestrator", role: "orchestrator", model: kimiModel, providerConnectionId: kimiConnectionId, tools: ["agent_list", "dag_propose", "dag_status", "dag_run", "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"], write: true, prompt: "Design complete product delivery DAGs, carry the maximum delegable workspace permission ceiling, and wait for Proposal confirmation." });
ensureAgent({ agentId: agentIds.design, name: "E2E Kimi3 Design Engineer", role: "specialist", model: kimiModel, providerConnectionId: kimiConnectionId, tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"], write: true, prompt: "Author the architecture and data-model design document that downstream engineers implement." });
ensureAgent({ agentId: agentIds.frontend, name: "E2E DeepSeek Frontend Engineer", role: "specialist", model: flashModel, providerConnectionId: flashConnectionId, tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"], write: true, prompt: "Implement accessible dependency-free browser interfaces in the shared Task workspace." });
ensureAgent({ agentId: agentIds.backend, name: "E2E DeepSeek Backend Engineer", role: "specialist", model: flashModel, providerConnectionId: flashConnectionId, tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"], write: true, prompt: "Implement bounded Node.js HTTP services in the shared Task workspace." });
ensureAgent({ agentId: agentIds.test, name: "E2E DeepSeek Test Engineer", role: "specialist", model: flashModel, providerConnectionId: flashConnectionId, tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"], write: true, prompt: "Inspect frontend and backend outputs, then add executable Node.js integration tests." });
ensureAgent({ agentId: agentIds.reviewer, name: "E2E DeepSeek Independent Reviewer", role: "reviewer", model: flashModel, providerConnectionId: flashConnectionId, tools: ["workspace_list", "workspace_read_text", "workspace_search"], write: false, prompt: "Review the shared workspace independently and return a structured acceptance verdict." });

const session = createSession({
  title: `Kimi3 + DeepSeek Flash DAG ${stamp}`,
  initial_message: "Build a medium-sized support ticket system using Design, Backend, Frontend, Test, and Reviewer Agents.",
  created_by: "kimi3-deepseek-flash-dag-e2e",
  autonomy_mode: "autopilot",
  provider_connection_id: kimiConnectionId,
  model: kimiModel,
  agent_id: agentIds.orchestrator,
  agent_binding_mode: "pinned",
});
// Parent turns are deterministic status acknowledgements. The durable DAG is
// proposed explicitly below, so do not let conversation reduction synthesize
// another proposal from an intermediate parent prompt.
session.metadata = { ...session.metadata, orchestration_reduce: false };
saveSession(session);
createSessionMessage({
  session_id: session.session_id,
  role: "user",
  kind: "text",
  content: {
    text: "Build a dependency-free support ticket system. Design first, then Backend and Frontend in parallel, then tests, then an independent review. Use one confirmed Proposal-backed AgentDag.",
  },
});
registerWorkspaceBinding({
  workspaceId: session.workspace_id || "default",
  sessionId: session.session_id,
  desktopInstanceId: "kimi3-deepseek-flash-dag-e2e",
  capabilityId: `kimi3-deepseek-flash-dag:${stamp}`,
  rootPath: workspaceRoot,
  displayName: "Kimi3 + DeepSeek Flash Support Desk",
  access: "sandbox-write",
  scope: "session",
  metadata: { test_run: stamp, preauthorized_by: "user_requested_e2e" },
});

const proposed = await executeConversationTool({
  session,
  call: {
    id: `proposal-${stamp}`,
    name: "dag_propose",
    arguments: {
      title: "Kimi3 design + DeepSeek Flash delivery DAG",
      objective: "Design with Kimi3, then build, test, and independently review a dependency-free support ticket system in one shared authorized workspace.",
      idempotency_key: `kimi3-dsfl-${stamp}`,
      risk_level: "medium",
      policy: { max_concurrency: 2, max_delegation_depth: 1, max_total_agent_runs: 8, max_total_tool_rounds: 48, max_runtime_seconds: 1800, require_reviewer: true },
      nodes: [
        {
          node_id: "design",
          name: "Architecture design (Kimi3)",
          kind: "agent_task",
          objective: "Design the support ticket system architecture and data model. Use workspace_apply_operations once to create docs/design.md describing the ticket model, the HTTP API contract, the frontend states, and the test strategy. Do not stop at a plan. Return JSON with design_summary and files.",
          agent_id: agentIds.design,
          role: "specialist",
          depends_on: [],
          allowed_tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"],
          autonomy_mode: "autopilot",
          max_tool_rounds: 8,
          output_contract: { design_summary: "string", files: "array" },
        },
        {
          node_id: "backend",
          name: "Backend API (DeepSeek Flash)",
          kind: "agent_task",
          objective: "Implement the backend support-ticket API. Use workspace_apply_operations once to create package.json, server/store.js, and server/server.js. The server must export createServer, support GET /api/tickets and POST /api/tickets, validate title, and use an in-memory TicketStore. Do not stop at a plan. Return JSON with backend_summary and files.",
          agent_id: agentIds.backend,
          role: "specialist",
          depends_on: ["design"],
          join_policy: "all",
          allowed_tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"],
          autonomy_mode: "autopilot",
          max_tool_rounds: 8,
          output_contract: { backend_summary: "string", files: "array" },
        },
        {
          node_id: "frontend",
          name: "Frontend workspace (DeepSeek Flash)",
          kind: "agent_task",
          objective: "Implement the frontend support-ticket workspace. Use workspace_apply_operations once to create web/index.html, web/styles.css, and web/app.js. Include ticket creation, status filtering, empty/loading/error states, accessible labels, responsive layout, and fetch calls to /api/tickets. Do not stop at a plan. Return JSON with frontend_summary and files.",
          agent_id: agentIds.frontend,
          role: "specialist",
          depends_on: ["design"],
          join_policy: "all",
          allowed_tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"],
          autonomy_mode: "autopilot",
          max_tool_rounds: 8,
          output_contract: { frontend_summary: "string", files: "array" },
        },
        {
          node_id: "tests",
          name: "Contract and integration tests (DeepSeek Flash)",
          kind: "agent_task",
          objective: "Inspect the Backend and Frontend files in the shared workspace. Use workspace_apply_operations once to create test/system.test.js with executable node:test coverage for TicketStore and the HTTP create/list contract. Return JSON with test_summary and files.",
          agent_id: agentIds.test,
          role: "specialist",
          depends_on: ["backend", "frontend"],
          join_policy: "all",
          allowed_tools: ["workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations"],
          autonomy_mode: "autopilot",
          max_tool_rounds: 8,
          output_contract: { test_summary: "string", files: "array" },
        },
        {
          node_id: "review",
          name: "Independent acceptance review (DeepSeek Flash)",
          kind: "reviewer",
          objective: "Inspect all design, server, web, and test files in the shared workspace. Verify completeness, API/frontend agreement, executable tests, security basics, and maintainability. Return a structured accepted verdict only if the complete system is present.",
          agent_id: agentIds.reviewer,
          role: "reviewer",
          depends_on: ["tests"],
          join_policy: "all",
          allowed_tools: ["workspace_list", "workspace_read_text", "workspace_search"],
          autonomy_mode: "review_first",
          max_tool_rounds: 8,
          output_contract: { review_summary: "string" },
        },
      ],
    },
  },
});
assert.equal(proposed.is_error, false, JSON.stringify(proposed));
const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
assert.ok(proposalId.startsWith("prop_"));

const designFiles = [
  { kind: "write", path: "docs/design.md", content: `# Support Desk — Design

## Ticket model
- \`Ticket { id: string, title: string, status: "open" | "closed", createdAt: string }\`
- Title is required and trimmed; empty title is rejected.

## HTTP API
- \`GET /api/tickets\` -> \`{ items: Ticket[] }\`
- \`POST /api/tickets\` -> 201 \`Ticket\` | 400 \`{ code, message }\`

## Frontend states
- loading, empty, error, create, filter (all/open).

## Test strategy
- Unit: TicketStore validation, create, list.
- Integration: HTTP create then list round-trip.
` },
];
const backendFiles = [
  { kind: "write", path: "package.json", content: JSON.stringify({ name: "kimi3-dsfl-support-desk", private: true, type: "module", scripts: { test: "node --test test/system.test.js", start: "node server/server.js" } }, null, 2) + "\n" },
  { kind: "write", path: "server/store.js", content: `export class TicketStore {
  #tickets = [];
  list() { return this.#tickets.map((ticket) => ({ ...ticket })); }
  create(input) {
    const title = String(input?.title || "").trim();
    if (!title) throw Object.assign(new Error("title is required"), { code: "invalid_title" });
    const ticket = { id: String(this.#tickets.length + 1), title, status: "open", createdAt: new Date().toISOString() };
    this.#tickets.push(ticket);
    return { ...ticket };
  }
}
` },
  { kind: "write", path: "server/server.js", content: `import http from "node:http";
import { TicketStore } from "./store.js";

export function createServer(store = new TicketStore()) {
  return http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.method === "GET" && req.url === "/api/tickets") return res.end(JSON.stringify({ items: store.list() }));
    if (req.method === "POST" && req.url === "/api/tickets") {
      let body = "";
      for await (const chunk of req) body += chunk;
      try { res.statusCode = 201; return res.end(JSON.stringify(store.create(JSON.parse(body || "{}")))); }
      catch (error) { res.statusCode = 400; return res.end(JSON.stringify({ code: error.code || "invalid_request", message: error.message })); }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: "not_found" }));
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replaceAll("\\\\", "/"))) createServer().listen(4179);
` },
];
const frontendFiles = [
  { kind: "write", path: "web/index.html", content: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Support Desk</title><link rel="stylesheet" href="styles.css"></head><body><main><header><p>Operations</p><h1>Support Desk</h1></header><form id="ticket-form"><label for="title">Ticket title</label><div><input id="title" name="title" required maxlength="120"><button>Create ticket</button></div></form><nav aria-label="Ticket filters"><button data-filter="all" aria-pressed="true">All</button><button data-filter="open">Open</button></nav><p id="status" role="status">Loading tickets...</p><ul id="tickets" aria-live="polite"></ul></main><script type="module" src="app.js"></script></body></html>` },
  { kind: "write", path: "web/styles.css", content: `:root{font-family:Inter,Segoe UI,sans-serif;color:#1f2933;background:#eef2f5}body{margin:0}main{max-width:760px;margin:auto;padding:32px 20px}header{border-bottom:3px solid #12736b}h1{margin:4px 0 20px;font-size:32px}form div{display:flex;gap:8px}input{flex:1;padding:10px;border:1px solid #aeb8c2}button{padding:9px 14px;border:1px solid #73808c;background:white;cursor:pointer}form button{background:#12736b;color:white;border-color:#12736b}nav{display:flex;gap:8px;margin:24px 0}li{background:white;border-left:4px solid #d59b18;margin:8px 0;padding:12px;list-style:none}ul{padding:0}@media(max-width:520px){form div{display:grid}h1{font-size:26px}}` },
  { kind: "write", path: "web/app.js", content: `const form=document.querySelector("#ticket-form");const list=document.querySelector("#tickets");const status=document.querySelector("#status");let tickets=[];let filter="all";function render(){const visible=filter==="all"?tickets:tickets.filter(t=>t.status===filter);list.replaceChildren(...visible.map(t=>{const li=document.createElement("li");li.textContent=t.title+" - "+t.status;return li}));status.textContent=visible.length?visible.length+" ticket(s)":"No tickets found"}async function load(){try{const response=await fetch("/api/tickets");if(!response.ok)throw new Error();tickets=(await response.json()).items;render()}catch{status.textContent="Tickets could not be loaded"}}form.addEventListener("submit",async event=>{event.preventDefault();status.textContent="Creating ticket...";try{const response=await fetch("/api/tickets",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({title:new FormData(form).get("title")})});if(!response.ok)throw new Error();tickets.push(await response.json());form.reset();render()}catch{status.textContent="Ticket could not be created"}});document.querySelector("nav").addEventListener("click",event=>{if(!event.target.dataset.filter)return;filter=event.target.dataset.filter;document.querySelectorAll("nav button").forEach(button=>button.setAttribute("aria-pressed",String(button===event.target)));render()});load();` },
];
const testFiles = [{ kind: "write", path: "test/system.test.js", content: `import assert from "node:assert/strict";
import test from "node:test";
import { TicketStore } from "../server/store.js";
import { createServer } from "../server/server.js";

test("TicketStore validates, creates, and lists tickets", () => {
  const store = new TicketStore();
  assert.throws(() => store.create({ title: " " }), /title is required/);
  assert.equal(store.create({ title: "Investigate outage" }).status, "open");
  assert.equal(store.list().length, 1);
});

test("HTTP API creates and lists a ticket", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = "http://127.0.0.1:" + address.port;
  try {
    const created = await fetch(base + "/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Reset account" }) });
    assert.equal(created.status, 201);
    const listed = await fetch(base + "/api/tickets");
    assert.deepEqual((await listed.json()).items.map((item) => item.title), ["Reset account"]);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
` }];

let providerRounds = 0;
let parentConversationProviderRounds = 0;
const parentConversationModelCalls: Array<{ round: number; parent_turn: number; model: string }> = [];
function openAiSse(payload: Record<string, unknown>): Response {
  return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const syntheticFetch: typeof fetch = async (_url, init) => {
  providerRounds += 1;
  const body = JSON.parse(String(init?.body || "{}")) as { model?: string; messages?: Array<{ role?: string; content?: unknown }> };
  const requestedModel = body.model || flashModel;
  const messages = body.messages || [];
  const prompt = messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
  // Structured message adapters can omit the plain text projection from the
  // assembled prompt. Keep the deterministic parent-turn fixture detectable
  // from the serialized provider request as well.
  const requestText = `${prompt}\n${JSON.stringify(messages)}`;
  const hasToolResult = messages.some((message) => message.role === "tool");
  let toolName = "workspace_apply_operations";
  let toolArguments: Record<string, unknown> | null = null;
  let finalText = "";
  let returnJsonDirectly = false;
  const reviewerVerdict = { review_summary: "Design, backend, frontend, and executable integration tests are present in the shared workspace.", verdict: "accepted", criteria: [{ name: "complete system", passed: true, detail: "All required layers and contracts are present." }, { name: "independent tests", passed: true, detail: "Store and HTTP behavior are covered." }], issues: [], required_revisions: [] };
  const parentCheckpoint = [...requestText.matchAll(/E2E_PARENT_TURN:(\d+)\s*([^\n"}]+)/gu)].at(-1) || null;
  if (parentCheckpoint) {
    parentConversationProviderRounds += 1;
    parentConversationModelCalls.push({
      round: providerRounds,
      parent_turn: Number(parentCheckpoint[1]),
      model: requestedModel,
    });
    returnJsonDirectly = true;
    finalText = `Checkpoint ${parentCheckpoint[1]} acknowledged: ${parentCheckpoint[2]}`;
  } else if (/raw JSON object/u.test(prompt)) {
    // Reviewer: return the structured acceptance verdict directly (no tool round).
    returnJsonDirectly = true;
    finalText = JSON.stringify(reviewerVerdict);
  } else if (/Design the support ticket system architecture/u.test(prompt)) {
    toolArguments = { idempotency_key: "kimi3-dsfl-design-v1", operations: designFiles };
    finalText = JSON.stringify({ design_summary: "Architecture and data model documented for downstream engineers.", files: designFiles.map((item) => item.path) });
  } else if (/Implement the backend support-ticket API/u.test(prompt)) {
    toolArguments = { idempotency_key: "kimi3-dsfl-backend-v1", operations: backendFiles };
    finalText = JSON.stringify({ backend_summary: "Node HTTP API and bounded TicketStore completed.", files: backendFiles.map((item) => item.path) });
  } else if (/Implement the frontend support-ticket workspace/u.test(prompt)) {
    toolArguments = { idempotency_key: "kimi3-dsfl-frontend-v1", operations: frontendFiles };
    finalText = JSON.stringify({ frontend_summary: "Accessible responsive support workspace completed.", files: frontendFiles.map((item) => item.path) });
  } else if (/Contract and integration tests|Inspect the Backend and Frontend files/u.test(prompt)) {
    toolArguments = { idempotency_key: "kimi3-dsfl-tests-v1", operations: testFiles };
    finalText = JSON.stringify({ test_summary: "Store and HTTP integration tests added after both implementations.", files: testFiles.map((item) => item.path) });
  } else {
    toolName = "workspace_search";
    toolArguments = { query: "TicketStore", path: ".", max_results: 20 };
    finalText = JSON.stringify(reviewerVerdict);
  }
  if (returnJsonDirectly) {
    return openAiSse({ model: requestedModel, choices: [{ delta: { content: finalText }, finish_reason: "stop" }], usage: { prompt_tokens: 3500, completion_tokens: 400 } });
  }
  if (!hasToolResult) {
    return openAiSse({ model: requestedModel, choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${providerRounds}`, type: "function", function: { name: toolName, arguments: JSON.stringify(toolArguments) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3000, completion_tokens: 500 } });
  }
  return openAiSse({ model: requestedModel, choices: [{ delta: { content: finalText }, finish_reason: "stop" }], usage: { prompt_tokens: 3500, completion_tokens: 400 } });
};

const app = createApp({ conversation: { fetchImpl: syntheticFetch } });
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;
async function request(method: string, pathname: string, body?: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json() as Record<string, any>;
  assert.equal(response.ok, true, `${method} ${pathname} failed: ${response.status} ${JSON.stringify(value)}`);
  return value;
}

const parentConversationPrompts = [
  "Restate the delivery goal and the acceptance evidence needed for the support desk.",
  "Confirm that Backend and Frontend will be delegated as independent parallel implementation tasks.",
  "Record that integration tests must wait for both implementation tasks and exercise the HTTP contract.",
  "Record that an independent read-only Reviewer must decide the final acceptance verdict.",
  "Prepare the Proposal-backed DAG for confirmation with a shared sandbox-write workspace and explicitly use a durable workflow.",
  "Record the shared API contract and the expected durable result artifacts.",
  "Confirm the parallel branch must preserve independent Backend and Frontend execution.",
  "Confirm the Test Agent must wait for both implementation branches.",
  "Confirm the Reviewer must be read-only and independent from implementers.",
  "Record that all node outputs and lifecycle events must be persisted.",
  "Record that the final workspace must be reviewable as one Change Set.",
  "Confirm the execution budget and bounded retry policy.",
  "Confirm no node may claim completion without server-backed evidence.",
  "Confirm the final report must include node statuses and Reviewer verdict.",
  "Confirm the test workspace must retain executable integration tests.",
  "Confirm the DAG should finish with all delegated nodes completed.",
];
const conversationCheckpoints: Array<{
  round: number;
  user_message_id: string;
  orchestrator_message_id: string;
  checkpoint_id: string;
  checkpoint_status: string;
  model: string | null;
  response: string;
}> = [];

for (const [index, text] of parentConversationPrompts.entries()) {
  const round = index + 1;
  let started: { userMessage: { message_id: string }; checkpointId: string; model: string | null } | null = null;
  const deltas: string[] = [];
  const result = await app.locals.streamConversationTurn({
    sessionId: session.session_id,
    content: `E2E_PARENT_TURN:${round} ${text}`,
    providerConnectionId: kimiConnectionId,
    model: kimiModel,
    turnOwnerId: `kimi3-deepseek-flash-dag-e2e-parent-${round}`,
    turnRequestId: `kimi3-deepseek-flash-dag-e2e-parent-${round}-${stamp}`,
    onStarted: (input: { userMessage: { message_id: string }; checkpointId: string; model: string | null }) => { started = input; },
    onDelta: (delta: string) => { deltas.push(delta); },
  });
  const response = deltas.join("");
  assert.ok(started, `Parent checkpoint ${round} did not create a persisted checkpoint.`);
  assert.ok(response.length > 0, `Parent checkpoint ${round} did not receive an Agent response.`);
  assert.ok(String(result.assistantMessage.content.text || "").length > 0, `Parent checkpoint ${round} persisted an empty Agent response.`);
  const checkpoint = getTaskCheckpoint(session.session_id, started.checkpointId, session.workspace_id);
  assert.ok(checkpoint, `Parent checkpoint ${round} checkpoint was not persisted.`);
  assert.equal(checkpoint.status, "completed", `Parent checkpoint ${round}: ${JSON.stringify(checkpoint)}`);
  assert.equal(started.model, kimiModel, `Parent checkpoint ${round} should route to Kimi3.`);
  conversationCheckpoints.push({
    round,
    user_message_id: started.userMessage.message_id,
    orchestrator_message_id: result.assistantMessage.message_id,
    checkpoint_id: started.checkpointId,
    checkpoint_status: checkpoint.status,
    model: started.model,
    response,
  });
}
assert.ok(parentConversationProviderRounds >= parentConversationPrompts.length);
const parentMessages = listSessionMessages(session.session_id);
assert.equal(parentMessages.filter((message) => message.role === "user" && /^E2E_PARENT_TURN:\d+\s/u.test(String(message.content.text || ""))).length, parentConversationPrompts.length);
// The durable conversation store persists parent Agent replies as
// `orchestrator`; the UI may project that role as assistant later.
assert.equal(parentMessages.filter((message) => message.role === "orchestrator" && conversationCheckpoints.some((turn) => turn.orchestrator_message_id === message.message_id)).length, parentConversationPrompts.length);
assert.deepEqual(conversationCheckpoints.map((turn) => turn.round), Array.from({ length: 16 }, (_, index) => index + 1));
assert.equal(new Set(conversationCheckpoints.map((turn) => turn.user_message_id)).size, 16);
assert.equal(new Set(conversationCheckpoints.map((turn) => turn.orchestrator_message_id)).size, 16);
assert.equal(new Set(conversationCheckpoints.map((turn) => turn.checkpoint_id)).size, 16);
assert.equal(conversationCheckpoints.every((turn) => turn.checkpoint_status === "completed" && turn.model === kimiModel), true);
assert.equal(listTaskCheckpoints(session.session_id, session.workspace_id).filter((checkpoint) => conversationCheckpoints.some((turn) => turn.checkpoint_id === checkpoint.checkpoint_id)).length, 16);
const routedParentTurns = parentConversationModelCalls.map((call) => call.parent_turn);
assert.ok(routedParentTurns.length >= 16, `Expected at least one provider route per parent turn, got ${routedParentTurns.length}.`);
assert.deepEqual([...new Set(routedParentTurns)].sort((left, right) => left - right), Array.from({ length: 16 }, (_, index) => index + 1));
assert.equal(parentConversationModelCalls.every((call) => call.model === kimiModel), true);

try {
  const blockedRun = await executeConversationTool({
    session,
    call: { id: `blocked-run-${stamp}`, name: "dag_run", arguments: { dag_id: proposalId } },
  });
  assert.equal(blockedRun.is_error, true, "A Proposal must not be executable before human confirmation.");
  assert.equal(blockedRun.content?.code, "agent_dag_not_confirmed");

  const confirmed = await request("POST", `/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "kimi3-deepseek-flash-dag-e2e" });
  const dagId = String(confirmed.proposal.compiled_agent_dag_id || "");
  assert.ok(dagId.startsWith("agent_dag_"));
  await request("POST", `/api/agent-dags/${dagId}/run`, {});
  const deadline = Date.now() + 60_000;
  let dag = getAgentDag("default", dagId);
  while (dag && !["completed", "failed", "waiting_human", "cancelled"].includes(dag.status)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${dagId}; status=${dag.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    dag = getAgentDag("default", dagId);
  }
  assert.equal(dag?.status, "completed", JSON.stringify(dag));
  assert.deepEqual(dag?.nodes.map((node) => node.status), ["completed", "completed", "completed", "completed", "completed"]);

  // Model routing assertions: main agent + design node use Kimi3; the rest use DeepSeek Flash.
  const finalDag = getAgentDag("default", dagId)!;
  const nodeById = new Map(finalDag.nodes.map((node) => [String(node.metadata.definition_node_id || ""), node]));
  assert.equal(finalDag.orchestrator_binding.model, kimiModel, "orchestrator should run on kimi-k3");
  assert.equal(nodeById.get("design")?.binding_snapshot.model, kimiModel, "design node should run on kimi-k3");
  for (const id of ["backend", "frontend", "tests", "review"]) {
    assert.equal(nodeById.get(id)?.binding_snapshot.model, flashModel, `${id} node should run on deepseek-v4-flash`);
    assert.equal(nodeById.get(id)?.binding_snapshot.provider_connection_id, flashConnectionId);
  }
  assert.equal(nodeById.get("review")?.metadata.review_verdict, "accepted");
  const dagEvents = listAgentDagEvents({ workspaceId: "default", dagId }).sort((left, right) => left.sequence - right.sequence);
  assert.ok(dagEvents.length >= 10, "Expected durable DAG lifecycle events for all five nodes.");
  assert.deepEqual(dagEvents.map((event) => event.sequence), Array.from({ length: dagEvents.length }, (_, index) => index + 1));

  let finalSession = getSession(session.session_id)!;
  const projectionDeadline = Date.now() + 10_000;
  while (!finalSession.metadata.latest_workspace_change_set_id && Date.now() < projectionDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    finalSession = getSession(session.session_id)!;
  }
  const changeSetId = String(finalSession.metadata.latest_workspace_change_set_id || "");
  const changeSet = getRuntimeWorkspaceChangeSet(changeSetId);
  assert.ok(changeSet, "AgentDag did not finalize its shared workspace into a Change Set.");
  assert.equal(changeSet.status, "pending");
  assert.equal(changeSet.changes.length, 8);
  applyRuntimeWorkspaceChangeSet({ changeSetId, actor: "kimi3-deepseek-flash-dag-e2e", comment: "Apply the user-requested E2E system after accepted Reviewer verdict." });
  const testRun = await execFileAsync(process.execPath, ["--test", "test/system.test.js"], { cwd: workspaceRoot, timeout: 30_000, windowsHide: true });
  assert.match(testRun.stdout, /pass 2/u);

  const storedProposal = getDagProposal(session.session_id, proposalId)!;
  assert.equal(storedProposal.status, "confirmed");
  assert.equal(listSessionDagProposals(session.session_id).length, 1);

  const report = {
    ok: true,
    mode: "deterministic-provider-simulation",
    verified_at: new Date().toISOString(),
    session_id: session.session_id,
    proposal_id: proposalId,
    agent_dag_id: dagId,
    workspace_change_set_id: changeSetId,
    workspace_root: workspaceRoot,
    data_root: dataRoot,
    sqlite_path: sqlitePath,
    provider_rounds: providerRounds,
    parent_conversation: {
      rounds: conversationCheckpoints.length,
      provider_rounds: parentConversationProviderRounds,
      checkpoints: conversationCheckpoints,
      provider_routes: parentConversationModelCalls,
    },
    approval_gate: {
      run_before_confirmation: { blocked: blockedRun.is_error, code: blockedRun.content?.code || null },
      confirmed_by: "kimi3-deepseek-flash-dag-e2e",
    },
    model_routing: {
      orchestrator: { agent_id: finalDag.orchestrator_binding.agent_id, model: finalDag.orchestrator_binding.model },
      nodes: finalDag.nodes.map((node) => ({ node_id: node.node_id, name: node.name, role: node.role, status: node.status, agent_id: node.binding_snapshot.agent_id, model: node.binding_snapshot.model, reviewer_verdict: node.metadata.review_verdict || null })),
    },
    budget_usage: finalDag.budget_usage,
    dag_events: dagEvents.map((event) => ({ sequence: event.sequence, type: event.type, node_id: event.node_id || null })),
    files: changeSet.changes.map((change) => change.relative_path),
    test_stdout: testRun.stdout,
  };
  fs.writeFileSync(path.join(reportRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
