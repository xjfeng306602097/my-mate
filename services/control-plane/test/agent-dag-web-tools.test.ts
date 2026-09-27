// docs/146 U-23: a web research step that was started without web tools asks
// after its first attempt instead of spending all of them, and "Retry" gives it
// back its Agent's own web tools. A plan whose own tool list leaves the web
// tools out of such a step reports a capability gap before approval.
import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner, usableWebEvidence } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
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
    const summary = addAgentDagTask({ dag, name: "City summary", objective: "Combine completed city research", binding: web, allowedTools: [], dependsOn: [research.node.node_id], joinPolicy: "all", idempotencyKey: `summary-${mode}` });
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
    ],
  } as unknown as Parameters<typeof proposalWebToolGaps>[0];
  const gaps = proposalWebToolGaps(definition);
  assert.deepEqual(gaps.map((gap) => gap.requirement_id), ["def-1:explicit-none"]);
  assert.equal(gaps[0].blocking, true);
  assert.match(gaps[0].resolution_hint, /web_search and web_fetch/u);
});
