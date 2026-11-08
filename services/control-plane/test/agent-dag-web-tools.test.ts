// docs/146 U-23: a web research step that was started without web tools asks
// after its first attempt instead of spending all of them, and "Retry" gives it
// back its Agent's own web tools. A plan whose own tool list leaves the web
// tools out of such a step reports a capability gap before approval.
import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner, usableWebEvidence, semanticResultFailure } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, listAgentResults, resolveAgentDagGate, saveAgentDag, saveAgentResult } from "../src/agent-orchestration-store.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { createAgentBindingSnapshot, createAgentRun, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { createSession, getSession } from "../src/session-store.js";
import { completeConversationAction, createConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { proposalWebToolGaps } from "../src/dag-proposal-store.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

function configureWebAgent() {
  // Register the built-in web tools (web_search, web_fetch) as in the app.
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "web-provider", name: "Web Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["web-model"], default_model: "web-model", api_key: "web-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "web-model" });
  seedAgentProfile({ profile_id: "default-agent", name: "Main Agent", description: "Main", provider_connection_id: connection.connection_id, agent_runtime: "glm", default_skills: [], allowed_tools: ["dag_status"], policy_tags: ["autopilot"], status: "active", metadata: {} });
  upsertAgentDefinition({ agentId: "web-agent", name: "Web Research", createdBy: "test", version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "web-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] } } });
}

for (const strict of [false, true]) test(`a normal worker loop reports a missing source once (strict=${strict})`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "web_fetch"])];
  const session = createSession({ title: "Ordinary source failure", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "source-failure", title: "Source failure",
    objective: "Read current source and report unavailable evidence honestly", orchestratorBinding: main, createdBy: "test" });
  const worker = addAgentDagTask({ dag, name: "Reader", objective: "Read current public weather source; state any lookup limitation honestly.",
    binding: web, allowedTools: ["web_fetch"], idempotencyKey: "source-reader" });
  worker.node.metadata = { ...worker.node.metadata, evidence_mode: strict ? "live_verified" : "mixed", requires_live_verification: strict };
  saveAgentDag(dag);
  let executions = 0;
  let rounds = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    executions += 1;
    const child = getSession(input.sessionId)!;
    const generated = await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
      completionContext: input.completionContext, allowedToolNames: ["web_fetch"], fetchImpl: async () => {
        rounds += 1;
        return Response.json({ model: "web-model", choices: [{ message: rounds === 1
          ? { role: "assistant", content: null, tool_calls: [{ id: "source", type: "function", function: { name: "web_fetch", arguments: '{"url":"https://source.invalid/"}' } }] }
          : { role: "assistant", content: "The source could not be retrieved. No weather values were verified." }, finish_reason: rounds === 1 ? "tool_calls" : "stop" }] });
      }, toolExecutor: async ({ call }) => {
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: call.id, toolName: call.name,
          arguments: call.arguments, riskLevel: "T0" });
        completeConversationAction({ action, result: { ok: false, code: "web_request_timeout" }, errorCode: "web_request_timeout" });
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: true, content: { ok: false, code: "web_request_timeout" } };
      } });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: generated.text } }), providerEvidence: generated.evidence };
  } });
  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(executions, 1);
  assert.equal(rounds, 2, JSON.stringify({ node: getAgentDag("default", dag.dag_id)!.nodes[0].metadata,
    results: listAgentResults(worker.task.task_id).map(result => ({ summary: result.summary, error: result.error_code })) }));
  assert.equal(result.status, "waiting_human", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes[0].metadata));
  if (!strict) {
    assert.equal(listAgentDagGates("default", dag.dag_id).length, 1);
    const output = listAgentResults(worker.task.task_id).at(-1)!;
    assert.match(output.summary, /No weather values were verified/u);
    assert.ok(listConversationActions(String(output.output.session_id)).some(action => action.error_code === "web_request_timeout"));
  }
});

for (const requiredSource of [false, true]) test(`a strict research worker preserves the empty source requirement (${requiredSource})`, async () => {
  resetTestRoot();
  configureWebAgent();
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Employment sources", provider_connection_id: web.provider_connection_id, model: web.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "empty-optional-page",
    title: "Employment research", objective: "Research current IT employment from public sources", orchestratorBinding: web, createdBy: "test" });
  const worker = addAgentDagTask({ dag, name: "City research", objective: "Research current IT employment from public sources; disclose missing data."
    + (requiredSource ? " Read this exact source: https://source.example/empty" : ""),
    binding: web, allowedTools: ["web_fetch"], idempotencyKey: "city-research" });
  worker.node.metadata = { ...worker.node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
  saveAgentDag(dag);
  let executions = 0;
  let rounds = 0;
  let childSessionId = "";
  const runner = new AgentDagRunner({ turnHandler: async input => {
    executions += 1;
    childSessionId = input.sessionId;
    const child = getSession(input.sessionId)!;
    const generated = await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
      completionContext: input.completionContext, allowedToolNames: ["web_fetch"], fetchImpl: async () => {
        rounds += 1;
        return Response.json({ model: "web-model", choices: [{ message: rounds === 1
          ? { role: "assistant", content: null, tool_calls: ["empty", "source"].map(name => ({ id: name, type: "function",
            function: { name: "web_fetch", arguments: JSON.stringify({ url: `https://source.example/${name}` }) } })) }
          : { role: "assistant", content: "Employment findings use the retrieved industry bulletin. The optional page was empty; unavailable data is not asserted." },
          finish_reason: rounds === 1 ? "tool_calls" : "stop" }] });
      }, toolExecutor: async ({ call }) => {
        const empty = call.id === "empty";
        const content = empty
          ? { ok: false, code: "web_fetch_empty_content", message: "Web page returned HTTP 200 without readable source content. Try another source." }
          : { ok: true, url: "https://source.example/source", title: "Industry bulletin",
            content: "Published software industry employment bulletin. Hiring trends, salary survey methodology, and publication date are recorded in this readable source." };
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: call.id,
          toolName: call.name, arguments: call.arguments, riskLevel: "T0" });
        completeConversationAction({ action, result: content, ...(empty ? { errorCode: "web_fetch_empty_content" } : {}) });
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: empty, content };
      } });
    assert.equal(generated.evidence.completion_contract.status, requiredSource ? "incomplete" : "satisfied");
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: generated.text } }), providerEvidence: generated.evidence };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, requiredSource ? "waiting_human" : "completed");
  assert.equal(executions, 1);
  assert.equal(rounds, 2);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, requiredSource ? 1 : 0);
  assert.equal(listAgentResults(worker.task.task_id).at(-1)?.status, requiredSource ? "blocked" : "completed");
  const failed = listConversationActions(childSessionId).filter(action => action.status === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].error_code, "web_fetch_empty_content");
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes[0].metadata.completion_attempts, 1);
});

for (const legacyContract of [false, true]) test(`four research workers with recovered empty sources reach one synthesis without retries or gates (legacy contract: ${legacyContract})`, async () => {
  resetTestRoot();
  configureWebAgent();
  const workerBinding = createAgentBindingSnapshot({ agentId: "web-agent" });
  upsertAgentDefinition({ agentId: "research-main", name: "Research coordinator", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: workerBinding.provider_connection_id, model: workerBinding.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 8 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const main = createAgentBindingSnapshot({ agentId: "research-main" });
  const session = createSession({ title: "Four-city research recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "four-city-recovery",
    title: "Four-city research", objective: "Research current IT employment in four cities and combine the findings", orchestratorBinding: main, createdBy: "test" });
  const workers = ["Guangzhou", "Shenzhen", "Beijing", "Shanghai"].map(city => {
    const worker = addAgentDagTask({ dag, name: city, objective: `Research current IT employment in ${city}; disclose unavailable figures.`,
      binding: workerBinding, allowedTools: ["web_fetch"], idempotencyKey: city });
    worker.node.metadata = { ...worker.node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
    return worker;
  });
  const synthesis = addAgentDagTask({ dag, name: "Compare cities", objective: "Combine the four saved reports without new research; preserve their source limitations.",
    binding: main, allowedTools: ["agent_dependency_result_read"], dependsOn: workers.map(worker => worker.node.node_id),
    purpose: "synthesis", requiresUpstreamEvidence: true, idempotencyKey: "city-comparison" });
  synthesis.node.metadata = { ...synthesis.node.metadata, final_aggregate: true, evidence_mode: "mixed", requires_live_verification: false };
  saveAgentDag(dag);
  const executions = new Map<string, number>();
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id);
    executions.set(taskId, (executions.get(taskId) || 0) + 1);
    if (taskId === synthesis.task.task_id) {
      assert.ok(workers.every(worker => listAgentResults(worker.task.task_id).at(-1)?.status === "completed"));
      assert.equal(input.completionContext?.requires_web_evidence, false);
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
        content: { text: "The four recorded reports are combined once. Optional sources were empty; unavailable figures remain unverified." } }),
        providerEvidence: { response_source: "provider", provider: "test", model: main.model, finish_reason: "stop",
          usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
    }
    let rounds = 0;
    const generated = await generateProviderConversationReply({ session: child, messages: listSessionMessages(child.session_id),
      completionContext: input.completionContext, allowedToolNames: ["web_fetch"], fetchImpl: async () => {
        rounds += 1;
        return Response.json({ model: workerBinding.model, choices: [{ message: rounds === 1
          ? { role: "assistant", content: null, tool_calls: ["empty", "bulletin"].map(source => ({ id: source, type: "function",
            function: { name: "web_fetch", arguments: JSON.stringify({ url: `https://source.example/${source}` }) } })) }
          : { role: "assistant", content: "Research uses the industry bulletin; the optional source was empty. Missing figures are not asserted." },
          finish_reason: rounds === 1 ? "tool_calls" : "stop" }] });
      }, toolExecutor: async ({ call }) => {
        const failed = call.id === "empty";
        const content = failed ? { ok: false, code: "web_fetch_empty_content" }
          : { ok: true, url: call.arguments.url, title: "Employment bulletin", content: "Industry employment observations with publication date and survey methodology; unavailable city-level figures are disclosed." };
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: call.id, toolName: call.name,
          arguments: call.arguments, riskLevel: "T0" });
        completeConversationAction({ action, result: content, ...(failed ? { errorCode: "web_fetch_empty_content" } : {}) });
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: failed, content };
      } });
    assert.equal(rounds, 2);
    assert.equal(generated.evidence.completion_contract.status, "satisfied");
    if (legacyContract) generated.evidence.completion_contract = { ...generated.evidence.completion_contract,
      status: "incomplete", reason: "Web lookup is unavailable (web_fetch_empty_content). Collected results are saved; retry when the source or network is available.",
      auto_resume_eligible: false };
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: generated.text } }), providerEvidence: generated.evidence };
  } });
  let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  for (let attempt = 0; attempt < 3 && outcome.status === "queued"; attempt += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 0);
  assert.deepEqual([...executions.values()], [1, 1, 1, 1, 1]);
  for (const worker of workers) {
    const result = listAgentResults(worker.task.task_id).at(-1)!;
    assert.equal(result.status, "completed");
    assert.equal(listConversationActions(String(result.output.session_id)).filter(action => action.error_code === "web_fetch_empty_content").length, 1);
  }
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.filter(node => node.status === "completed").length, 5);
});

for (const correctedSource of [true, false]) test(`durable completion reconciles corrected page reads only for the same source (${correctedSource})`, async () => {
  resetTestRoot();
  configureWebAgent();
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Corrected source read", provider_connection_id: web.provider_connection_id, model: web.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "corrected-page",
    title: "Employment research", objective: "Research current employment from public sources", orchestratorBinding: web, createdBy: "test" });
  const worker = addAgentDagTask({ dag, name: "Research", objective: "Research current employment from public sources.",
    binding: web, allowedTools: ["web_fetch"], idempotencyKey: "research" });
  worker.node.metadata = { ...worker.node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
  saveAgentDag(dag);
  let executions = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    executions += 1;
    const child = getSession(input.sessionId)!;
    const source = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "source", toolName: "web_fetch",
      arguments: { url: "https://source.example/bulletin" }, riskLevel: "T0" });
    completeConversationAction({ action: source, result: { ok: true, url: source.arguments.url, title: "Employment bulletin",
      content: "Readable employment bulletin with software industry data, publication date and survey methodology." } });
    const failure = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "wrong-page", toolName: "tool_result_read",
      arguments: { action_id: source.action_id, digest: "sha256:bulletin", page: 6 }, riskLevel: "T0" });
    completeConversationAction({ action: failure, result: { ok: false, code: "tool_result_page_out_of_range", page_count: 2 }, errorCode: "tool_result_page_out_of_range" });
    const digest = correctedSource ? "sha256:bulletin" : "sha256:different";
    const corrected = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "corrected-page", toolName: "tool_result_read",
      arguments: { action_id: source.action_id, digest, page: 2 }, riskLevel: "T0" });
    completeConversationAction({ action: corrected, result: { ok: true, action_id: source.action_id, digest, page: 2, page_count: 2, content: "Final source page." } });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: "Employment findings are based on the retrieved bulletin. The page index was corrected." } }),
      providerEvidence: { response_source: "provider", provider: "test", model: "web-model", finish_reason: "stop",
        usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "incomplete",
          reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
          successful_action_ids: [source.action_id, corrected.action_id], failed_action_ids: [failure.action_id] } } as never };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, correctedSource ? "completed" : "waiting_human");
  assert.equal(executions, 1);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, correctedSource ? 0 : 1);
  assert.equal(listAgentResults(worker.task.task_id).at(-1)?.status, correctedSource ? "completed" : "blocked");
});

test("a web research step without web tools asks at once, and Retry restores its Agent's web tools", async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Salary research", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "salary-web-tools", title: "Salary research", objective: "Research salaries", orchestratorBinding: main, createdBy: "test" });
  // As a plan approved with an explicit empty tool list compiles it.
  const research = addAgentDagTask({ dag, name: "Guangzhou salaries", objective: "Look up current salaries in Guangzhou", binding: web, allowedTools: [], idempotencyKey: "salary-guangzhou" });
  research.node.metadata = { ...research.node.metadata, evidence_mode: "live_verified", allowed_tools_explicit: true };
  saveAgentDag(dag);
  const toolLists: string[][] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const tools = input.allowedToolNames || [];
    toolLists.push(tools);
    if (tools.includes("web_search")) {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `search-${toolLists.length}`, toolName: "web_search", arguments: { query: "Guangzhou salaries" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: true, results: [{ title: "Report", url: "https://example.test/report" }] } });
      const fetch = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `fetch-${toolLists.length}`, toolName: "web_fetch", arguments: { url: "https://example.test/report" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action: fetch, result: { ok: true, url: "https://example.test/report", title: "Report", content: "A readable salary report with enough source material to verify the result. Median salary is 25k/month for the Guangzhou sample." } });
    }
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: tools.includes("web_search") ? "Median 25k/month (example.test report)." : "No web tools in this attempt." } }),
      providerEvidence: { response_source: "provider", provider: "test", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never,
    };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(toolLists.length, 1, "no further attempts are spent without web tools");
  assert.equal(toolLists[0].some((tool) => tool === "web_search" || tool === "web_fetch"), false);
  const stopped = getAgentDag("default", dag.dag_id)!.nodes.find((node) => node.node_id === research.node.node_id)!;
  assert.equal(stopped.metadata.completion_limit_reason, "missing_web_tools");
  assert.equal(stopped.metadata.completion_attempts, 1);
  const gate = listAgentDagGates("default", dag.dag_id).find((item) => item.status === "pending")!;
  assert.match(gate.prompt, /started without web tools[\s\S]*web_search, web_fetch/u);

  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test" });
  const second = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(second.status, "completed");
  assert.ok(toolLists.at(-1)!.includes("web_search") && toolLists.at(-1)!.includes("web_fetch"));
  assert.deepEqual(getAgentTask("default", research.task.task_id)!.permission_ceiling.allowed_tools.filter((tool) => tool.startsWith("web_")).sort(), ["web_fetch", "web_search"]);
});

test("successful search alone, empty content, and login pages are not usable Web evidence", () => {
  assert.equal(usableWebEvidence([{ tool_name: "web_search", status: "succeeded", result: { ok: true, search_status: "results", results: [{ url: "https://example.test" }] } }]).usable, false);
  assert.equal(usableWebEvidence([{ tool_name: "web_search", status: "succeeded", result: { ok: true, search_status: "no_results", results: [] } }]).reason, "no_results");
  assert.equal(usableWebEvidence([{ tool_name: "web_fetch", status: "succeeded", result: { ok: true, url: "https://example.test/login", title: "Login", content: "登录职友集" } }]).reason, "login_or_challenge");
  assert.equal(usableWebEvidence([{ tool_name: "web_fetch", status: "succeeded", result: { ok: true, url: "https://example.test/article", title: "Article", content: "Login is only a navigation link. Median value: 25k." } }]).usable, true);
  assert.equal(usableWebEvidence([{ tool_name: "web_fetch", status: "succeeded", result: { ok: true, url: "https://example.test/short", title: "Data", content: "Tokyo: 25k" } }]).usable, true);
  assert.equal(usableWebEvidence([{ tool_name: "web_fetch", status: "succeeded", result: { ok: true, url: "https://example.test/report", title: "Report", content: "A readable report body with enough factual source material to support a research conclusion and cite the page. It also includes the date, methodology, and several observations that can be checked by the downstream summarizer." } }]).usable, true);
});

test("worker findings declaring partial evidence are not promoted to full completion", () => {
  assert.equal(semanticResultFailure({ properties: { findings: { evidence_status: "PARTIAL_EVIDENCE_GAP — no verified numeric values" } } }, ""), null);
  assert.equal(semanticResultFailure({ findings: { verification_status: "PARTIAL / NOT LIVE-VERIFIED" } }, ""), null);
  assert.equal(semanticResultFailure({ findings: { status: "BLOCKED — source retrieval unavailable" } }, "")?.status, "blocked");
  assert.equal(semanticResultFailure({ status: "completed", findings: [{ status: "incomplete", subject: "Unrelated future work" }] }, ""), null);
  assert.equal(semanticResultFailure({ status: "completed", evidence_status: "partial_evidence_gap" }, ""), null);
  assert.equal(semanticResultFailure({ status: "completed", assessment: { status: "rejected", ok: false }, verification: { status: "failed" } }, ""), null);
  assert.equal(semanticResultFailure({ status: "completed", findings: { status: "failed", subject: "Optional source" } }, ""), null);
  assert.equal(semanticResultFailure({ status: "completed", completion: { status: "blocked" } }, "")?.status, "blocked");
  assert.equal(semanticResultFailure({ status: "completed", ok: false }, "")?.status, "failed");
  for (const text of [
    "报告已完成。日志示例：status: failed 表示请求失败，本任务已完成。",
    "完整报告已交付。其中一项来源提示 unable to verify，已按任务要求标注缺口。",
    "# Report\n```json\n{\"status\":\"failed\"}\n```\nThe requested analysis is complete.",
  ]) assert.equal(semanticResultFailure({ text }, text), null);
  assert.equal(semanticResultFailure({ text: "status: failed" }, "status: failed")?.status, "failed");
});

test("isolated Web DAG branches keep invalid evidence out of the join and bound retries", async () => {
  const cases = ["search-only", "no-results", "login", "empty", "short-valid", "nav-login-valid"] as const;
  for (const mode of cases) {
    resetTestRoot();
    configureWebAgent();
    const main = createAgentBindingSnapshot({ agentId: "default-agent" });
    const web = createAgentBindingSnapshot({ agentId: "web-agent" });
    const session = createSession({ title: `Web ${mode}`, provider_connection_id: main.provider_connection_id, model: main.model });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: `web-${mode}`, title: `Web ${mode}`, objective: "Research current city data", orchestratorBinding: main, createdBy: "isolated-web-test" });
    const research = addAgentDagTask({ dag, name: "City research", objective: "Research current city data", binding: web, allowedTools: ["web_search", "web_fetch"], idempotencyKey: `research-${mode}` });
    research.node.metadata = { ...research.node.metadata, evidence_mode: "live_verified", max_completion_attempts: 2 };
    const summary = addAgentDagTask({ dag, name: "City summary", objective: "Combine completed city research", binding: web, allowedTools: ["web_search", "web_fetch"], dependsOn: [research.node.node_id], joinPolicy: "all", idempotencyKey: `summary-${mode}` });
    summary.node.metadata = { ...summary.node.metadata, requires_upstream_evidence: true };
    saveAgentDag(dag);
    let researchAttempts = 0;
    let summaryAttempts = 0;
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const taskId = String(child.metadata.agent_task_id || "");
      if (taskId === research.task.task_id) {
        researchAttempts += 1;
        if (mode !== "search-only" && mode !== "no-results") {
          const fetch = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `fetch-${mode}-${researchAttempts}`, toolName: "web_fetch", arguments: { url: `https://fixture.test/${mode}` }, riskLevel: "T0", executor: "runtime-worker" });
          const content = mode === "login" ? "Login" : mode === "empty" ? "" : mode === "short-valid" ? "Tokyo: 25k" : "Login is only a navigation link. Median value: 25k.";
          completeConversationAction({ action: fetch, result: { ok: true, url: `https://fixture.test/${mode}`, title: mode === "login" ? "Login" : "City data", content } });
        } else {
          const search = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `search-${mode}-${researchAttempts}`, toolName: "web_search", arguments: { query: mode }, riskLevel: "T0", executor: "runtime-worker" });
          completeConversationAction({ action: search, result: { ok: true, search_status: mode === "no-results" ? "no_results" : "results", results: mode === "no-results" ? [] : [{ url: "https://fixture.test/none" }] } });
        }
      } else if (taskId === summary.task.task_id) {
        summaryAttempts += 1;
      }
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: taskId === summary.task.task_id ? "Combined city data." : "City research result." } }),
        providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never,
      };
    } });
    let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    for (let i = 0; i < 3 && outcome.status === "queued"; i += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const persisted = getAgentDag("default", dag.dag_id)!;
    const researchNode = persisted.nodes.find((node) => node.node_id === research.node.node_id)!;
    const summaryNode = persisted.nodes.find((node) => node.node_id === summary.node.node_id)!;
    if (mode === "short-valid" || mode === "nav-login-valid") {
      assert.equal(outcome.status, "completed", mode);
      assert.equal(researchNode.status, "completed", mode);
      assert.equal(summaryNode.status, "completed", mode);
      assert.equal(summaryAttempts, 1, mode);
    } else {
      assert.ok(["waiting_human", "queued"].includes(String(outcome.status)), mode);
      assert.notEqual(researchNode.status, "completed", mode);
      assert.notEqual(summaryNode.status, "completed", mode);
      assert.equal(summaryAttempts, 0, mode);
      assert.ok(researchAttempts <= 2, `${mode} retried forever`);
    }
  }
});

for (const scenario of ["optional-404", "search-timeout", "search-circuit", "permission-denied", "required-read", "progress-only"] as const) {
test(`a terminal summary classifies observation failure ${scenario}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Observation failure summary", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "observation-failure-summary", title: "Observation failure summary", objective: "Combine upstream findings", orchestratorBinding: main, createdBy: "observation-failure-test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Provide upstream findings", binding: web, allowedTools: ["web_fetch"], idempotencyKey: "observation-research" });
  research.node.metadata = { ...research.node.metadata, evidence_mode: "simulated" };
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Combine upstream findings into a final report", binding: web, allowedTools: ["web_fetch"], dependsOn: [research.node.node_id], joinPolicy: "all", idempotencyKey: "observation-summary" });
  summary.node.metadata = { ...summary.node.metadata, evidence_mode: "simulated", requires_upstream_evidence: true };
  saveAgentDag(dag);
  let summaryAttempts = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === summary.task.task_id) {
      summaryAttempts += 1;
      const successfulFetch = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `successful-fetch-${summaryAttempts}`, toolName: "web_fetch", arguments: { url: "https://fixture.test/source" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action: successfulFetch, result: { ok: true, url: "https://fixture.test/source", title: "Primary source", content: "The primary source records the completed findings, the methodology, and the observations supporting the final report. These are readable facts sufficient to substantiate the conclusion, with source context retained for downstream verification." } });
      const errorCode = scenario === "permission-denied" ? "workspace_scope_denied" : scenario === "required-read" ? "workspace_read_text_not_found" : scenario === "search-timeout" ? "capability_tool_timeout" : scenario === "search-circuit" ? "capability_circuit_open" : "web_fetch_http_404";
      const failedFetch = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `failed-fetch-${summaryAttempts}`, toolName: scenario === "required-read" ? "workspace_read_text" : scenario.startsWith("search-") ? "web_search" : "web_fetch", arguments: { url: "https://fixture.test/missing" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action: failedFetch, result: { ok: false, code: errorCode }, errorCode });
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: scenario === "progress-only" ? "I will continue assembling the report in the next step." : "Final report assembled." } }),
        providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.", successful_action_ids: [], failed_action_ids: [failedFetch.action_id] } } as never,
      };
    }
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Upstream findings ready." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never,
    };
  } });
  let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  for (let index = 0; index < 3 && outcome.status === "queued"; index += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const persisted = getAgentDag("default", dag.dag_id)!;
  const summaryNode = persisted.nodes.find((node) => node.node_id === summary.node.node_id)!;
  const recovered = scenario === "optional-404" || scenario.startsWith("search-") || scenario === "progress-only";
  assert.equal(outcome.status, recovered ? "completed" : "waiting_human");
  assert.equal(summaryNode.status, recovered ? "completed" : "blocked");
  assert.equal(summaryAttempts, 1);
});
}

test("a retrieved live weather report survives optional HTTP 417 and releases its synthesis", async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Guangzhou optional source failure", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "weather-417",
    title: "Weather and itinerary", objective: "Research Guangzhou weather and create a travel itinerary", orchestratorBinding: main, createdBy: "test" });
  const research = addAgentDagTask({ dag, name: "Guangzhou", objective: "Research Guangzhou's 7-day weather and create a 3-day itinerary; mark unavailable humidity and AQI honestly.",
    binding: web, allowedTools: ["web_fetch"], idempotencyKey: "weather-417-research" });
  research.node.metadata = { ...research.node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Summarize the completed weather and travel results without new browsing.",
    binding: web, allowedTools: [], dependsOn: [research.node.node_id], requiresUpstreamEvidence: true, purpose: "synthesis", idempotencyKey: "weather-417-summary" });
  saveAgentDag(dag);
  let researchAttempts = 0;
  let summaryAttempts = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    let contract = { status: "satisfied", reason: "complete", successful_action_ids: [] as string[], failed_action_ids: [] as string[] };
    if (child.metadata.agent_task_id === research.task.task_id) {
      researchAttempts += 1;
      const source = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "primary-weather", toolName: "web_fetch",
        arguments: { url: "https://www.weather.com.cn/weather/101280101.shtml" }, riskLevel: "T0" });
      completeConversationAction({ action: source, result: { ok: true, url: "https://www.weather.com.cn/weather/101280101.shtml",
        content: "Guangzhou 7-day weather forecast: October 11-17, 2026: clear 33/21 C, clear 33/23 C, clear 34/24 C, cloudy 33/23 C, cloudy 32/22 C, cloudy 32/23 C, cloudy 33/24 C. Wind under force 3. Humidity and AQI unavailable." } });
      const failures = [
        ["web_request_timeout", "Web request to www.tianqi.com timed out after 20000 ms."],
        ["web_fetch_access_denied", "Web page returned HTTP 403."],
        ["web_fetch_http_error", "Web page returned HTTP 417."],
        ["web_fetch_http_error", "Web page returned HTTP 404."],
        ["web_request_timeout", "Web request to www.yangshitianqi.com timed out after 20000 ms."],
        ["web_request_timeout", "Web request to www.tianqi.com timed out after 20000 ms."],
      ].map(([code, message], index) => {
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `optional-${index}`, toolName: "web_fetch",
          arguments: { url: `https://optional.example/${index}` }, riskLevel: "T0" });
        completeConversationAction({ action, result: { ok: false, code, message }, errorCode: code });
        return action.action_id;
      });
      contract = { status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
        successful_action_ids: [source.action_id], failed_action_ids: failures };
    } else summaryAttempts += 1;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text",
      content: { text: "Guangzhou forecast: clear then cloudy, 32-34 C; three-day itinerary uses morning outdoor visits and afternoon museums. Humidity and AQI not obtained; optional API failed." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", finish_reason: "stop",
        usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: contract } as never };
  } });
  let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  for (let tick = 0; tick < 3 && outcome.status === "queued"; tick += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(researchAttempts, 1);
  assert.equal(summaryAttempts, 1);
  assert.equal(listAgentDagGates("default", dag.dag_id).length, 0);
  const output = listAgentResults(research.task.task_id).at(-1)!;
  assert.equal(output.status, "completed");
  assert.equal(listConversationActions(String(output.output.session_id)).filter(action => action.status === "failed").length, 6);
});

for (const failureCode of ["capability_tool_timeout", "web_research_budget_reached", "web_fetch_access_denied", "web_tls_certificate_untrusted"]) {
test(`Web recovery boundary ${failureCode} pauses once and explicit recovery preserves its downstream join`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Web outage recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "web-outage", title: "Web outage", objective: "Research population", orchestratorBinding: main, createdBy: "test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Research current population with source evidence", binding: web, allowedTools: ["web_search", "web_fetch"], idempotencyKey: "web-outage-research" });
  research.node.metadata = { ...research.node.metadata, evidence_mode: "live_verified" };
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Combine upstream results", binding: web, allowedTools: [], dependsOn: [research.node.node_id], requiresUpstreamEvidence: true, purpose: "synthesis", idempotencyKey: "web-outage-summary" });
  saveAgentDag(dag);
  let attempts = 0;
  let summaryAttempts = 0;
  const partialReport = `# Population research\nNo current source evidence was obtained.\nThe tool returned:\n\n\`\`\`json\n${JSON.stringify({ ok: false, code: failureCode })}\n\`\`\`\n\nKeep these findings pending source verification.`;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === research.task.task_id) {
      attempts += 1;
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: `web-${attempts}`,
        toolName: attempts === 1 && failureCode === "capability_tool_timeout" ? "web_search" : "web_fetch", arguments: {}, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action, result: attempts === 1 ? { ok: false, code: failureCode } : {
        ok: true, url: "https://official.example/population", content: "Official population census: 2484万人, standard time November 2025. Verified population data and age structure are recorded here." },
        ...(attempts === 1 ? { errorCode: failureCode } : {}) });
      const successfulActionIds = attempts === 1 ? [] : [action.action_id];
      if (attempts === 1 && failureCode !== "capability_tool_timeout") {
        const source = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "saved-weather-source",
          toolName: "web_fetch", arguments: { url: "https://official.example/weather" }, riskLevel: "T0", executor: "runtime-worker" });
        completeConversationAction({ action: source, result: { ok: true, url: "https://official.example/weather",
          content: "Official weather forecast for October 8 through October 14: rain followed by clear weather. This source reports weather observations and does not provide the requested population census." } });
        successfulActionIds.push(source.action_id);
      }
      return { session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: attempts === 1 ? partialReport : "Population: 2484万人 from the official census." } }),
        providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 },
          completion_contract: attempts === 1 ? { status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.", successful_action_ids: successfulActionIds, failed_action_ids: [action.action_id] } :
            { status: "satisfied", reason: "complete", successful_action_ids: [action.action_id], failed_action_ids: [] } } as never };
    }
    summaryAttempts += 1;
    return { session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Population report assembled from verified upstream results." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 },
        completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  for (let tick = 0; tick < 7; tick += 1) {
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  }
  assert.equal(attempts, 1);
  assert.equal(summaryAttempts, 0);
  const savedResult = listAgentResults(research.task.task_id).at(-1)!;
  assert.ok(savedResult);
  assert.match(savedResult.summary, /No current source evidence was obtained/);
  assert.deepEqual(savedResult.output, { session_id: savedResult.output.session_id, text: partialReport });
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === research.node.node_id)!.status, "blocked");
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(attempts, 1);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some(event => event.type === "node.completion.retry_scheduled"), false);
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === summary.node.node_id)!.status, "queued");
  const gate = listAgentDagGates("default", dag.dag_id).find(item => item.status === "pending")!;
  assert.ok(gate);
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test" });
  const recovered = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(recovered.status, "completed");
  assert.equal(attempts, 2);
  assert.equal(summaryAttempts, 1);
});
}

for (const format of ["bare", "fenced", "inline-report", "fenced-report"]) {
test(`explicit machine output interprets top-level JSON status while narrative examples remain data: ${format}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const binding = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Completion status", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: format, title: "Completion status", objective: "Produce findings", orchestratorBinding: binding, createdBy: "test" });
  const task = addAgentDagTask({ dag, name: "Findings", objective: "Produce findings", binding, allowedTools: [], idempotencyKey: format,
    expectedOutput: format.endsWith("report") ? {} : { type: "object", properties: { ok: { type: "boolean" }, code: { type: "string" } }, required: ["ok"] } });
  task.node.metadata = { ...task.node.metadata, evidence_mode: "simulated" };
  saveAgentDag(dag);
  const failure = { ok: false, code: "example_failure" };
  const json = JSON.stringify(failure);
  const fenced = `\`\`\`json\n${json}\n\`\`\``;
  const isReport = format.endsWith("report");
  const report = `# Findings\nVerified findings are ready. An unrelated error example is ${format === "inline-report" ? json : fenced}\nThis is a reference, not the task status.`;
  const text = isReport ? report : format === "bare" ? json : fenced;
  const runner = new AgentDagRunner({ turnHandler: async (input) => ({
    session: getSession(input.sessionId)!,
    assistantMessage: createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text } }),
    providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 },
      completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never,
  }) });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, isReport ? "completed" : "failed");
  const output = listAgentResults(task.task.task_id).at(-1)!.output;
  assert.deepEqual(output, { session_id: output.session_id, ...(isReport ? { text: report } : failure) });
});
}

test("an upstream-evidence join retains approved tools without requiring repeated Web research", async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const web = createAgentBindingSnapshot({ agentId: "web-agent" });
  const session = createSession({ title: "Upstream synthesis", provider_connection_id: main.provider_connection_id, model: main.model });
  main.tool_policy.allowed_tools.push("web_search", "web_fetch", "workspace_read_text");
  web.tool_policy.allowed_tools.push("workspace_read_text");
  web.workspace_policy.read = true;
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "upstream-synthesis", title: "Upstream synthesis", objective: "Combine completed findings", orchestratorBinding: main, createdBy: "upstream-synthesis-test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Provide completed findings", binding: web, allowedTools: ["web_search", "web_fetch"], idempotencyKey: "upstream-research" });
  research.node.metadata = { ...research.node.metadata, evidence_mode: "simulated" };
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Combine completed findings into a report", binding: web, allowedTools: ["web_search", "web_fetch", "workspace_read_text"], dependsOn: [research.node.node_id], joinPolicy: "all", requiresUpstreamEvidence: true, purpose: "synthesis", idempotencyKey: "upstream-summary" });
  summary.node.metadata = { ...summary.node.metadata, evidence_mode: "mixed", requires_upstream_evidence: true };
  saveAgentDag(dag);
  const summaryToolLists: string[][] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === summary.task.task_id) summaryToolLists.push([...(input.allowedToolNames || [])]);
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: taskId === summary.task.task_id ? "Final report assembled." : "Findings ready." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never,
    };
  } });
  let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  for (let index = 0; index < 3 && outcome.status === "queued"; index += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(summaryToolLists.length, 1);
  assert.equal(summaryToolLists[0]?.includes("web_search"), true);
  assert.equal(summaryToolLists[0]?.includes("web_fetch"), true);
  assert.equal(summaryToolLists[0]?.includes("workspace_read_text"), true);
  assert.equal(summaryToolLists[0]?.includes("workspace_apply_operations"), false);
  assert.equal(summaryToolLists[0]?.includes("agent_dependency_result_read"), true);
});

test("offline clock verification and its synthesis share the non-Web completion contract", async () => {
  resetTestRoot();
  configureWebAgent();
  upsertAgentDefinition({ agentId: "clock-main", name: "Clock coordinator", createdBy: "test", version: {
    role: "orchestrator", model_policy: { deployment_id: null, provider_connection_id: "web-provider", model: "web-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["dag_status", "system_clock_read", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 8 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const main = createAgentBindingSnapshot({ agentId: "clock-main" });
  upsertAgentDefinition({ agentId: "clock-agent", name: "Clock verification", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: main.provider_connection_id, model: main.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["system_clock_read", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 8 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "clock-agent" });
  const session = createSession({ title: "Clock contract", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "offline-clock-contract", title: "Clock contract", objective: "Verify local clock and combine results without browsing", orchestratorBinding: main, createdBy: "test" });
  const clock = addAgentDagTask({ dag, name: "Clock", objective: "调用 system_clock_read 验证本地时钟，不联网。", binding, allowedTools: ["system_clock_read"], idempotencyKey: "clock" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "读取上游时钟结果并整理，不联网。", binding, allowedTools: ["agent_dependency_result_read"], dependsOn: [clock.node.node_id], purpose: "synthesis", requiresUpstreamEvidence: true, idempotencyKey: "clock-summary" });
  for (const entry of [clock, summary]) entry.node.metadata = { ...entry.node.metadata, evidence_mode: "live_verified", requires_live_verification: true, allowed_tools_explicit: true };
  saveAgentDag(dag);
  const contexts: Array<{ web: boolean | undefined; tools: string[] }> = [];
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    contexts.push({ web: input.completionContext?.requires_web_evidence, tools: input.allowedToolNames || [] });
    if (child.metadata.agent_task_id === clock.task.task_id) {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "clock", toolName: "system_clock_read", arguments: {}, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: true, iso_time: "2026-10-09T00:00:00Z" } });
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Local clock verified at 2026-10-09T00:00:00Z." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: main.model, usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  let outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  for (let attempt = 0; attempt < 3 && outcome.status === "queued"; attempt += 1) outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(contexts.length, 2);
  assert.ok(contexts.every(context => context.web === false));
  assert.deepEqual(contexts[0].tools, ["system_clock_read", "request_human_input"]);
  assert.deepEqual(contexts[1].tools, ["agent_dependency_result_read", "request_human_input"]);
});

for (const scenario of ["initial-repair", "correction-repair", "correction-valid", "correction-at-tool-budget", "unclosed-string", "length", "budget", "continuation", "tool-limit", "other-structure", "missing-field", "invalid-criteria", "invalid-verdict"] as const) test(`Reviewer terminal array wire repair respects ${scenario}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "web-agent" });
  upsertAgentDefinition({ agentId: "wire-reviewer", name: "Wire Reviewer", createdBy: "test", version: {
    role: "reviewer", model_policy: { deployment_id: null, provider_connection_id: main.provider_connection_id, model: main.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const reviewer = createAgentBindingSnapshot({ agentId: "wire-reviewer" });
  const session = createSession({ title: "Reviewer wire repair", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "wire-repair", title: "Reviewer wire repair", objective: "Review supplied notes without browsing", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Return supplied notes", binding: worker, allowedTools: [], idempotencyKey: "wire-source" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review supplied notes without browsing", binding: reviewer, role: "reviewer", kind: "reviewer", dependsOn: [source.node.node_id], context: { review_task_ids: [source.task.task_id] }, idempotencyKey: "wire-review" });
  for (const entry of [source, review]) entry.node.metadata = { ...entry.node.metadata, evidence_mode: "simulated", max_completion_attempts: 1 };
  source.node.reviewer_node_id = review.node.node_id;
  saveAgentDag(dag);
  const expected = { verdict: "accepted", criteria: [{ name: "notes", passed: true, detail: "Supplied notes checked." }], required_revisions: [], issues: ["Optional source was not requested."] };
  const valid = JSON.stringify(expected);
  const missingArrayClose = valid.slice(0, -2) + "}";
  const shouldComplete = scenario === "initial-repair" || scenario === "correction-repair" || scenario === "correction-valid" || scenario === "correction-at-tool-budget";
  const shouldRepair = scenario === "initial-repair" || scenario === "correction-repair";
  let reviewerCalls = 0;
  let sourceCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const isReview = child.metadata.agent_task_id === review.task.task_id;
    let text = "Supplied notes: population 100.";
    if (isReview) {
      reviewerCalls += 1;
      if (reviewerCalls === 2) {
        assert.match(String(input.content), /previous Reviewer response did not match the required wire format/u);
        assert.deepEqual(input.allowedToolNames, []);
        if (scenario === "correction-at-tool-budget") {
          assert.equal(input.accumulatedToolRounds, review.task.budget.max_tool_rounds);
          assert.equal(input.maxToolRounds, review.task.budget.max_tool_rounds);
        }
      }
      text = scenario !== "initial-repair" && reviewerCalls === 1 ? "Not a JSON verdict." : missingArrayClose;
      if (reviewerCalls === 2) {
        if (scenario === "correction-valid" || scenario === "correction-at-tool-budget") text = valid;
        if (scenario === "unclosed-string") text = missingArrayClose.slice(0, -2) + "}";
        if (scenario === "other-structure") text = missingArrayClose.replace('"passed":true,', '"passed":true,,');
        if (scenario === "missing-field") text = missingArrayClose.replace('"required_revisions":[],', "");
        if (scenario === "invalid-criteria") text = missingArrayClose.replace('"passed":true', '"passed":"true"');
        if (scenario === "invalid-verdict") text = missingArrayClose.replace('"verdict":"accepted"', '"verdict":"unknown"');
      }
    } else sourceCalls += 1;
    const initialIncomplete = isReview && scenario === "correction-at-tool-budget" && reviewerCalls === 1;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }),
      toolRoundsUsed: isReview && scenario === "correction-at-tool-budget" ? review.task.budget.max_tool_rounds : 0,
      providerEvidence: { response_source: "provider", provider: "fixture", model: main.model, usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: isReview && scenario === "length" ? "length" : "stop",
        budget_limit_reached: isReview && scenario === "budget", budget_limit_reason: isReview && scenario === "budget" ? "total_tokens" : null,
        continuation_limit_reached: isReview && scenario === "continuation", tool_round_limit_reached: isReview && scenario === "tool-limit",
        completion_contract: { status: initialIncomplete ? "incomplete" : "satisfied", reason: initialIncomplete ? "Reviewer response requires valid JSON." : "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(sourceCalls, 1);
  assert.equal(reviewerCalls, scenario === "initial-repair" ? 1 : 2);
  const reviewed = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!;
  const repairEvents = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter(event => event.type === "node.output.captured" && (event.payload as { kind?: string } | null)?.kind === "missing_terminal_array_close");
  assert.equal(repairEvents.length, shouldRepair ? 1 : 0);
  if (shouldComplete) {
    assert.equal(outcome.status, "completed");
    assert.equal(reviewed.status, "completed");
    if (scenario === "correction-at-tool-budget") {
      assert.equal(reviewed.metadata.completion_contract_satisfied, true);
      assert.notEqual(reviewed.metadata.completion_limit_reason, "tool_budget");
      const reviewResult = listAgentResults(review.task.task_id).at(-1)!;
      assert.equal(listConversationActions(String(reviewResult.output.session_id)).length, 0);
    }
    assert.deepEqual(listAgentResults(review.task.task_id).at(-1)!.output.review, expected);
    assert.equal(listAgentResults(source.task.task_id).at(-1)!.verification.status, "verified");
    if (shouldRepair) {
      const repair = reviewed.metadata.reviewer_wire_repair as Record<string, unknown>;
      assert.equal(repair.kind, "missing_terminal_array_close");
      assert.match(String(repair.original_digest), /^[a-f0-9]{64}$/u);
      assert.equal(typeof repair.source_message_id, "string");
      assert.ok(String(repair.source_message_id).length > 0);
      assert.ok(Number.isFinite(Date.parse(String(repair.recorded_at))));
      assert.deepEqual(repairEvents[0]!.payload, { execution_generation: reviewed.metadata.execution_generation, ...repair });
    } else assert.equal(reviewed.metadata.reviewer_wire_repair, undefined);
  } else {
    assert.notEqual(outcome.status, "completed");
    assert.equal(reviewed.status, "failed");
    assert.equal(reviewed.metadata.error_code, "reviewer_output_invalid");
    assert.equal(listAgentResults(source.task.task_id).at(-1)!.verification.status, "unverified");
    assert.equal(reviewed.metadata.reviewer_wire_repair, undefined);
  }
});

for (const scenario of ["accepted", "rejected", "prefixed-accepted", "prefixed-rejected", "prefixed-conflict", "prefixed-two-objects", "two-fences", "outside-json-before", "outside-json-after", "missing-field", "missing-schema-field", "invalid-schema", "wrapped-length", "wrapped-budget", "wrapped-continuation", "wrapped-tool-limit", "inline-fence"] as const) test(`Reviewer single fenced JSON protocol respects ${scenario}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "web-agent" });
  upsertAgentDefinition({ agentId: "fenced-reviewer", name: "Fenced Reviewer", createdBy: "test", version: {
    role: "reviewer", model_policy: { deployment_id: null, provider_connection_id: main.provider_connection_id, model: main.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const reviewer = createAgentBindingSnapshot({ agentId: "fenced-reviewer" });
  const session = createSession({ title: "Single fenced Reviewer protocol", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "fenced-review", title: "Single fenced Reviewer protocol", objective: "Review supplied notes without browsing", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Return supplied notes", binding: worker, allowedTools: [], idempotencyKey: "fenced-source" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review supplied notes without browsing", binding: reviewer, role: "reviewer", kind: "reviewer", dependsOn: [source.node.node_id], context: { review_task_ids: [source.task.task_id] }, expectedOutput: { verdict: "string", consolidated_summary: "string" }, idempotencyKey: "fenced-reviewer" });
  for (const entry of [source, review]) entry.node.metadata = { ...entry.node.metadata, evidence_mode: "simulated", max_completion_attempts: 1 };
  review.node.metadata = { ...review.node.metadata, max_auto_rework_rounds: 0 };
  source.node.reviewer_node_id = review.node.node_id;
  saveAgentDag(dag);
  const rejected = scenario === "rejected" || scenario === "prefixed-rejected";
  const expected = { verdict: rejected ? "rejected" : "accepted", consolidated_summary: "Supplied notes checked.", criteria: [{ name: "notes", passed: !rejected, detail: "Reviewed the supplied notes." }], issues: rejected ? ["Notes do not satisfy acceptance criteria."] : [], required_revisions: [] };
  const valid = JSON.stringify(expected);
  let body = valid;
  if (scenario === "missing-field") body = valid.replace(',"required_revisions":[]', "");
  if (scenario === "missing-schema-field") body = valid.replace('"consolidated_summary":"Supplied notes checked.",', "");
  if (scenario === "invalid-schema") body = valid.replace('"consolidated_summary":"Supplied notes checked."', '"consolidated_summary":42');
  let response = `The independent review is complete.\n\n\`\`\`json\n${body}\n\`\`\`\n\nThis is the review result.`;
  const conflicting = JSON.stringify({ ...expected, verdict: "rejected" });
  if (scenario.startsWith("prefixed-")) response = `我会只读核对契约和原测试，并据此给出 JSON 审查结果。\n${valid}`;
  if (scenario === "prefixed-conflict") response = `The verdict is rejected.\n${valid}`;
  if (scenario === "prefixed-two-objects") response = `${conflicting}\n${valid}`;
  if (scenario === "two-fences") response += `\n\`\`\`json\n${conflicting}\n\`\`\``;
  if (scenario === "outside-json-before") response = `${conflicting}\n${response}`;
  if (scenario === "outside-json-after") response += `\n${conflicting}`;
  if (scenario === "inline-fence") response = `The independent review is \`\`\`json\n${valid}\n\`\`\` the final result.`;
  let reviewerCalls = 0;
  let sourceCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const isReview = child.metadata.agent_task_id === review.task.task_id;
    if (isReview) {
      reviewerCalls += 1;
      if (reviewerCalls === 2) {
        assert.match(String(input.content), /previous Reviewer response did not match the required wire format/u);
        assert.deepEqual(input.allowedToolNames, []);
      }
    } else sourceCalls += 1;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: isReview ? response : "Supplied notes: population 100." } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: main.model, usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: isReview && scenario === "wrapped-length" ? "length" : "stop",
        continuation_limit_reached: isReview && scenario === "wrapped-continuation", tool_round_limit_reached: isReview && scenario === "wrapped-tool-limit",
        budget_limit_reached: isReview && scenario === "wrapped-budget", budget_limit_reason: isReview && scenario === "wrapped-budget" ? "total_tokens" : null,
        completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const reviewed = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!;
  const reviewResult = listAgentResults(review.task.task_id).at(-1)!;
  const sourceResult = listAgentResults(source.task.task_id).at(-1)!;
  assert.equal(sourceCalls, 1);
  const extractionKind = scenario.startsWith("prefixed-") ? "terminal_json_object" : "single_json_fence";
  const extractionEvents = listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter(event => event.type === "node.output.captured" && (event.payload as { kind?: string } | null)?.kind === extractionKind);
  if (scenario === "accepted" || scenario === "rejected" || scenario === "prefixed-accepted" || scenario === "prefixed-rejected") {
    assert.equal(reviewerCalls, 1, "A single schema-valid fenced verdict must not trigger correction or rework.");
    const { consolidated_summary: summary, ...verdict } = expected;
    assert.deepEqual(reviewResult.output.review, verdict);
    assert.equal(reviewResult.output.consolidated_summary, summary);
    assert.equal(sourceResult.verification.status, rejected ? "rejected" : "verified");
    assert.equal(outcome.status, rejected ? "waiting_human" : "completed");
    assert.equal(reviewed.status, rejected ? "blocked" : "completed");
    const audit = reviewed.metadata.reviewer_wire_repair as Record<string, unknown>;
    assert.equal(audit.kind, extractionKind);
    assert.equal(typeof audit.source_message_id, "string");
    assert.ok(String(audit.source_message_id).length > 0);
    assert.match(String(audit.original_digest), /^[a-f0-9]{64}$/u);
    assert.ok(Number.isFinite(Date.parse(String(audit.recorded_at))));
    assert.equal(extractionEvents.length, 1);
    assert.deepEqual(extractionEvents[0]!.payload, { execution_generation: reviewed.metadata.execution_generation, ...audit });
  } else {
    assert.notEqual(outcome.status, "completed");
    assert.equal(reviewed.status, "failed");
    assert.equal(sourceResult.verification.status, "unverified");
    assert.equal(reviewResult.output.review, undefined);
    assert.equal(reviewed.metadata.reviewer_wire_repair, undefined);
    assert.equal(extractionEvents.length, 0);
    assert.ok(reviewerCalls <= 2, "Invalid or ambiguous fenced output must not cause unbounded correction.");
  }
});

for (const validSource of [true, false, "unselected-run"] as const) for (const gap of ["per-turn", "optional-fetch", "network-fetch", "length", "budget"]) test(`Reviewer reconciles ${gap} completion only with usable upstream Web evidence (${validSource})`, async () => {
  resetTestRoot();
  getCapabilityPluginHost().discover();
  const connection = upsertProviderConnection({ connection_id: "review-web-provider", name: "Review Web provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["web-model"], default_model: "web-model", api_key: "fixture-secret", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "web-model" });
  for (const role of ["orchestrator", "worker", "reviewer"] as const) upsertAgentDefinition({ agentId: `review-web-${role}`, name: role, createdBy: "test", version: {
    role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "web-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["web_fetch", "agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } });
  const main = createAgentBindingSnapshot({ agentId: "review-web-orchestrator" });
  const worker = createAgentBindingSnapshot({ agentId: "review-web-worker" });
  const reviewer = createAgentBindingSnapshot({ agentId: "review-web-reviewer" });
  const session = createSession({ title: "Upstream review evidence", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "upstream-review-evidence", title: "Review fixture", objective: "Review supplied notes", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Return supplied notes", binding: worker, idempotencyKey: "source" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review supplied source notes and report limitations", binding: reviewer, role: "reviewer", kind: "reviewer", dependsOn: [source.node.node_id], context: { review_task_ids: [source.task.task_id] }, idempotencyKey: "review" });
  review.node.metadata = { ...review.node.metadata, evidence_mode: "live_verified", requires_live_verification: true, max_completion_attempts: 1 };
  source.node.reviewer_node_id = review.node.node_id;
  saveAgentDag(dag);
  let oldResultId: string | null = null;
  let oldActionId: string | null = null;
  const historicalTime = new Date(Date.now() - 60_000).toISOString();
  let reviewCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const isReview = child.metadata.agent_task_id === review.task.task_id;
    let failedId: string | null = null;
    if (isReview) {
      reviewCalls += 1;
      if (validSource === "unselected-run") {
        const selected = listAgentResults(source.task.task_id).at(-1)!;
        const frozenRefs = [...selected.evidence_refs!];
        const oldSession = createSession({ title: "Unselected source attempt", provider_connection_id: worker.provider_connection_id, model: worker.model });
        const oldRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, sessionId: oldSession.session_id,
          workflowRunId: dag.dag_id, nodeRunId: source.node.node_id, metadata: { execution_generation: 0 } });
        const action = createConversationAction({ workspaceId: "default", sessionId: oldSession.session_id, toolCallId: "unselected-source-fetch",
          toolName: "web_fetch", arguments: { url: "https://fixture.invalid/old-source" }, riskLevel: "T0" });
        completeConversationAction({ action, result: { ok: true, url: "https://fixture.invalid/old-source", title: "Old source data",
          content: "Readable historical source body with population 100 and an identified publication date, suitable for checking the supplied notes." } });
        oldRun.status = "completed";
        oldRun.started_at = historicalTime;
        oldRun.finished_at = historicalTime;
        saveAgentRun(oldRun);
        const oldResult = saveAgentResult({ task_id: source.task.task_id, agent_run_id: oldRun.agent_run_id, producer_node_id: source.node.node_id,
          producer_task_id: source.task.task_id, status: "completed", summary: "Old source notes: population 100.", output: { session_id: oldSession.session_id },
          artifact_refs: [], evidence_refs: [action.action_id], generated_at: historicalTime,
          verification: { status: "unverified", reviewer_agent_run_id: null, evidence: { completion_contract: { satisfied: true } } },
          error_code: null, state_revision: dag.state_revision });
        oldResultId = oldResult.result_id;
        oldActionId = action.action_id;
        assert.equal(usableWebEvidence(listConversationActions(oldSession.session_id)).usable, true);
        assert.ok(oldRun.finished_at < selected.created_at);
        assert.equal(frozenRefs.includes(oldActionId), false);
        assert.deepEqual(listAgentResults(source.task.task_id).find(result => result.result_id === selected.result_id)!.evidence_refs, frozenRefs);
      }
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "optional-source-check", toolName: "web_fetch", arguments: { url: "https://fixture.invalid/optional" }, riskLevel: "T0" });
      completeConversationAction({ action, result: { ok: false, code: "web_dns_timeout" }, errorCode: "web_dns_timeout" });
      failedId = action.action_id;
    } else if (validSource !== "unselected-run") {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "source-fetch", toolName: "web_fetch", arguments: { url: "https://fixture.invalid/source" }, riskLevel: "T0" });
      completeConversationAction({ action, result: { ok: true, url: "https://fixture.invalid/source", title: validSource ? "Source data" : "Login", content: validSource ? "Readable source body with a population of 100 and an identified publication date, suitable for checking the supplied notes." : "请登录后访问，验证码" } });
    }
    const text = isReview ? '{"verdict":"accepted","criteria":[{"name":"notes","passed":true,"detail":"Notes checked; optional endpoint unavailable."}],"issues":[],"required_revisions":[]}' : "Supplied notes: population 100.";
    const contract = isReview ? { status: "incomplete", reason: gap === "network-fetch"
      ? "Web lookup is unavailable (web_dns_timeout). Required Web evidence was not retrieved. Collected results are saved; retry when the source or network is available."
      : gap !== "optional-fetch"
      ? "The lookup has no sufficient Web evidence; the response must not be treated as a completed answer."
      : "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved. Required Web evidence is still insufficient.",
      successful_action_ids: [], failed_action_ids: ["optional-fetch", "network-fetch"].includes(gap) ? [failedId] : [] }
      : { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] };
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: isReview && gap === "length" ? "length" : "stop", continuation_limit_reached: false, tool_round_limit_reached: false, budget_limit_reached: isReview && gap === "budget", budget_limit_reason: isReview && gap === "budget" ? "total_tokens" : null, completion_contract: contract } as never };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const shouldComplete = validSource === true && ["per-turn", "optional-fetch", "network-fetch"].includes(gap);
  assert.equal(outcome.status, shouldComplete ? "completed" : "waiting_human", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(node => ({ name: node.name, status: node.status, issues: node.metadata.completion_contract_issues, error: node.metadata.error_message }))));
  assert.equal(reviewCalls, 1);
  const reviewed = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!;
  assert.equal(reviewed.metadata.completion_contract_satisfied, shouldComplete);
  assert.equal(listAgentResults(source.task.task_id).at(-1)!.verification.status, shouldComplete ? "verified" : "unverified");
  if (validSource === "unselected-run") {
    const selected = listAgentResults(source.task.task_id).at(-1)!;
    const bindings = reviewed.metadata.review_result_bindings as Record<string, { result_id: string }>;
    assert.notEqual(selected.result_id, oldResultId);
    assert.equal(selected.evidence_refs!.includes(oldActionId!), false);
    assert.equal(bindings[source.task.task_id].result_id, selected.result_id);
    assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === source.node.node_id)!.metadata.completed_result_id, selected.result_id);
    assert.equal(usableWebEvidence(listConversationActions(String(selected.output.session_id))).usable, false);
    assert.equal(listAgentResults(source.task.task_id).find(result => result.result_id === oldResultId)!.verification.status, "unverified");
    assert.notEqual(reviewed.status, "completed");
    assert.equal(listAgentResults(review.task.task_id).at(-1)!.verification.status, "rejected");
  }
});

test("a plan step that needs live web evidence but lists no web tool is a capability gap", () => {
  const node = (id: string, allowedTools: string[], metadata: Record<string, unknown>) => ({
    node_id: id, name: id, kind: "agent_task", agent_selector: { agent_id: "web-agent", agent_version: null, role: "worker", capability_tags: [] },
    allowed_tools: allowedTools, allowed_skills: [], input_contract: {}, output_contract: {}, metadata,
  });
  const definition = {
    definition_id: "def-1",
    nodes: [
      node("explicit-none", [], { evidence_mode: "live_verified", allowed_tools_explicit: true }),
      node("inherits", [], { evidence_mode: "live_verified", allowed_tools_explicit: false }),
      node("explicit-web", ["web_fetch"], { evidence_mode: "live_verified", allowed_tools_explicit: true }),
      node("no-web-needed", [], { evidence_mode: "simulated", allowed_tools_explicit: true }),
      { ...node("local-clock", ["system_clock_read"], { evidence_mode: "live_verified", allowed_tools_explicit: true }), objective: "调用 system_clock_read 验证本地时钟，不得联网。" },
      { ...node("clock-summary", ["agent_dependency_result_read"], { evidence_mode: "live_verified", allowed_tools_explicit: true }), objective: "读取 clock_result 和 clock_verified 整理 Markdown，禁止联网。", join_policy: "all", depends_on: ["local-clock"] },
    ],
  } as unknown as Parameters<typeof proposalWebToolGaps>[0];
  const gaps = proposalWebToolGaps(definition);
  assert.deepEqual(gaps.map((gap) => gap.requirement_id), ["def-1:explicit-none"]);
  assert.equal(gaps[0].blocking, true);
  assert.match(gaps[0].resolution_hint, /web_search and web_fetch/u);
});


for (const evidence of ["missing", "unrelated", "shanghai-failure", "valid", "quoted-example"] as const) test(`mixed research completion checks required evidence and actual candidates: ${evidence}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "web-agent" });
  main.tool_policy.allowed_tools = [...main.tool_policy.allowed_tools, "web_fetch"];
  const parent = createSession({ title: "Restaurant research", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "food-research", title: "Restaurants", objective: "调研广州餐厅并评审", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "广州调研", objective: "调研广州餐厅，至少给出一家可核查的候选与来源。", binding: worker, allowedTools: ["web_fetch"], idempotencyKey: "food-source" });
  const final = addAgentDagTask({ dag, name: "榜单", objective: "仅汇总上游餐厅", binding: worker, dependsOn: [source.node.node_id], purpose: "synthesis", requiresUpstreamEvidence: true, finalAggregate: true, partialResultPolicy: "forbid", idempotencyKey: "food-final" });
  source.node.metadata = { ...source.node.metadata, evidence_mode: "mixed", max_completion_attempts: 1 };
  saveAgentDag(dag);
  const complete = evidence === "valid" || evidence === "quoted-example";
  let finalCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const isSource = child.metadata.agent_task_id === source.task.task_id;
    if (isSource) {
      assert.equal(input.completionContext?.requires_web_evidence, true);
      if (evidence !== "missing") {
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "source", toolName: "web_fetch", arguments: { url: "https://fixture.invalid/source" }, riskLevel: "T0" });
        completeConversationAction({ action, result: { ok: true, content: complete ? "Guangzhou Example Restaurant, Cantonese cuisine, published guide entry with confirmed address and restaurant name." : "A readable article about unrelated traditional folk literature with enough words to pass the content check." } });
      }
    } else finalCalls += 1;
    const text = !isSource || complete ? "Example Restaurant verified with source.\n> 示例：取证失败报告，候选数量：0 家。" : evidence === "shanghai-failure" ? "本次执行的联网取证**整体失败**，未能产出任何一条可核验的餐厅证据，因此**候选清单为 0 家**。" : "工具过程...## 广州候选清单（取证失败报告）\n本轮可核验餐厅条目：0 家。候选无法交付。";
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }),
      providerEvidence: { response_source: "provider", provider: "fixture", model: "web-model", usage: { input_tokens: 1, output_tokens: 1 }, completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] } } as never };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, complete ? "completed" : "waiting_human", JSON.stringify(getAgentDag("default", dag.dag_id)!.nodes.map(node => ({ status: node.status, ...node.metadata }))));
  assert.equal(finalCalls, complete ? 1 : 0);
  assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === source.node.node_id)!.metadata.completion_contract_satisfied, complete);
});

for (const contextMode of ["upstream_task_ids", "dependencies", "explicit_subset", "empty_explicit", "not_dependency"] as const) test(`Reviewer binds immutable targets before execution: ${contextMode}`, async () => {
  resetTestRoot();
  configureWebAgent();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "web-agent" });
  upsertAgentDefinition({ agentId: "food-reviewer", name: "Reviewer", createdBy: "test", version: { role: "reviewer",
    model_policy: { deployment_id: null, provider_connection_id: worker.provider_connection_id, model: worker.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["agent_dependency_result_read"], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] } } });
  const reviewer = createAgentBindingSnapshot({ agentId: "food-reviewer" });
  const parent = createSession({ title: "Review inputs", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: parent.session_id, idempotencyKey: "review-inputs", title: "Review inputs", objective: "Review supplied notes", orchestratorBinding: main, createdBy: "test" });
  const sources = ["a", "b"].map(id => addAgentDagTask({ dag, name: id, objective: "Return supplied notes without browsing", binding: worker, idempotencyKey: id }));
  const other = contextMode === "not_dependency" ? addAgentDagTask({ dag, name: "Other", objective: "Return supplied notes without browsing", binding: worker, idempotencyKey: "other" }) : null;
  const context = contextMode === "not_dependency" ? { review_task_ids: [other!.task.task_id] } : contextMode === "upstream_task_ids" ? { upstream_task_ids: sources.map(source => source.task.task_id) }
    : contextMode === "explicit_subset" ? { review_task_ids: [sources[0]!.task.task_id] } : contextMode === "empty_explicit" ? { review_task_ids: [] } : {};
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review supplied notes without browsing", binding: reviewer, role: "reviewer", dependsOn: sources.map(source => source.node.node_id), context, idempotencyKey: "review" });
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async input => {
    const child = getSession(input.sessionId)!;
    const isReview = child.metadata.agent_task_id === review.task.task_id;
    if (isReview) {
      calls += 1;
      const bindings = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!.metadata.review_result_bindings as Record<string, { result_id: string }>;
      const expected = contextMode === "explicit_subset" ? [sources[0]!] : sources;
      assert.deepEqual(Object.keys(bindings).sort(), expected.map(source => source.task.task_id).sort());
      for (const source of expected) assert.equal(bindings[source.task.task_id]!.result_id, listAgentResults(source.task.task_id).at(-1)!.result_id);
      assert.doesNotMatch(String(input.content), /"dependencies": \[\s*\]/);
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: isReview ? '{"verdict":"accepted","criteria":[{"name":"notes","passed":true,"detail":"checked"}],"issues":[],"required_revisions":[]}' : "Supplied notes are complete." } }) };
  } });
  if (contextMode === "empty_explicit" || contextMode === "not_dependency") {
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
    assert.equal(getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!.metadata.error_code, contextMode === "empty_explicit" ? "agent_review_targets_missing" : "agent_review_target_not_dependency");
    assert.equal(calls, 0);
    const failedReview = getAgentDag("default", dag.dag_id)!.nodes.find(node => node.node_id === review.node.node_id)!;
    assert.equal(failedReview.metadata.retry_scheduled_at, undefined, "configuration failure must not retry without an AgentRun attempt counter");
    assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter(event => event.node_id === review.node.node_id && event.type === "node.failed").length, 1);
  } else {
    assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
    assert.equal(calls, 1);
  }
});
