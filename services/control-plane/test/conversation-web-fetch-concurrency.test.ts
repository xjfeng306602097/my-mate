import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag } from "../src/agent-orchestration-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";

test("a DAG scheduling slice keeps the durable task research allowance", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "research-slice", name: "Research slice", agent_runtime: "glm",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["fixture"], default_model: "fixture", max_tool_rounds: 32,
    api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "fixture", duration_ms: 1, detail: "fixture" });
  const binding = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  binding.tool_policy.allowed_tools = ["web_fetch"];
  const owner = createSession({ initial_message: "Read the supplied source.", provider_connection_id: connection.connection_id, model: "fixture" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: owner.session_id, title: "Research", objective: "Read the source.", idempotencyKey: "research", orchestratorBinding: binding, createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: "Read", objective: "Read the supplied source.", binding, maxToolRounds: 32, idempotencyKey: "read" });
  const child = createSession({ initial_message: "Read the supplied source.", provider_connection_id: connection.connection_id, model: "fixture" });
  child.metadata.agent_task_id = task.task_id; saveSession(child);
  let rounds = 0, checked = false;
  await generateProviderConversationReply({ session: child, messages: [], maxToolRounds: 8, memoryRecall: false, allowedToolNames: ["web_fetch"],
    fetchImpl: async () => Response.json({ model: "fixture", choices: [{ message: rounds++ === 0
      ? { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: "https://source.example/data" }) } }] }
      : { role: "assistant", content: "Source read." }, finish_reason: rounds === 1 ? "tool_calls" : "stop" }] }),
    toolExecutor: async input => {
      checked = true;
      assert.equal(input.webTurnState?.limits.fetch, 16, "eight dispatch rounds must not become an eight-page task ceiling");
      assert.equal(input.webTurnState?.limits.search, 12);
      return { tool_call_id: input.call.id, tool_name: input.call.name, action_id: "read", is_error: false, content: { ok: true, content: "Verified source." } };
    } });
  assert.equal(checked, true);
});

for (const scenario of ["independent", "shared_browser", "discoverable_browser", "searches", "mixed", "duplicate_search", "duplicate_fetch", "writes", "cancelled", "generator"] as const) {
const concurrent = !["duplicate_search", "duplicate_fetch", "writes", "cancelled"].includes(scenario);
test(`independent reads use two slots with browser exposure and preserve write barriers (${scenario})`, async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const model = "fetch-concurrency-model";
  const connection = upsertProviderConnection({ name: "Fetch concurrency", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
  const session = createSession({ initial_message: "联网读取三个不同页面", provider_connection_id: connection.connection_id, model });
  const controller = new AbortController();
  let requests = 0;
  let active = 0;
  let peak = 0;
  const finished: string[] = [];
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const calls = Array.from({ length: 3 }, (_, index) => {
    const name = scenario === "searches" || scenario === "duplicate_search" || scenario === "mixed" && index === 1
      ? "web_search" : scenario === "writes" && index === 1 ? "workspace_run_command" : "web_fetch";
    const args = name === "web_search" ? { query: scenario === "duplicate_search" ? index % 2 ? "  same   QUERY " : "same query" : `query ${index}` }
      : name === "workspace_run_command" ? { command: "sh", args: ["-c", "echo fixture"] }
        : { url: `https://source.example/page${scenario === "duplicate_fetch" ? 0 : index}` };
    return { id: `read_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
  });
  const allowed = [...new Set(calls.map(call => call.function.name))];
  if (scenario === "shared_browser") allowed.push("browser_navigate", "browser_snapshot", "browser_close");
  const operation = generateProviderConversationReply({ session, signal: controller.signal, messages: listSessionMessages(session.session_id),
    allowedToolNames: scenario === "generator" ? allowed.values() : allowed,
    discoverableToolNames: scenario === "discoverable_browser" ? [...allowed, "browser_navigate", "browser_snapshot", "browser_close"] : allowed,
    fetchImpl: async (_url, init) => {
      requests += 1;
      const request = JSON.parse(String(init?.body));
      if (requests === 2) {
        assert.deepEqual(request.messages.filter((message: Record<string, unknown>) => message.role === "tool").map((message: Record<string, unknown>) => message.tool_call_id), ["read_0", "read_1", "read_2"]);
      }
      return Response.json({ model, choices: [{ message: requests === 1 ? { role: "assistant", content: null,
        tool_calls: calls } :
        { role: "assistant", content: "已读取三个页面。" }, finish_reason: requests === 1 ? "tool_calls" : "stop" }] });
    },
    toolExecutor: async ({ call }) => {
      if (scenario === "cancelled") controller.abort();
      active += 1;
      peak = Math.max(peak, active);
      if (concurrent && call.id === "read_0") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([firstGate, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Independent second read did not start")), 1000); })]);
        } finally { clearTimeout(timer); }
      } else {
        await Promise.resolve();
        if (concurrent && call.id === "read_1") releaseFirst();
      }
      active -= 1;
      finished.push(call.id);
      return { tool_call_id: call.id, tool_name: call.name, action_id: call.id, is_error: false,
        content: { ok: true, url: call.arguments.url, content: `Page contents ${call.id}` } };
    },
  });
  if (scenario === "cancelled") {
    await assert.rejects(operation, { name: "AbortError" });
    assert.equal(requests, 1, "Cancellation must prevent another provider round");
    assert.deepEqual(finished, ["read_0"], "Cancellation must prevent the second read and later pair from starting");
    return;
  }
  const reply = await operation;
  assert.equal(requests, 2);
  assert.equal(peak, concurrent ? 2 : 1);
  assert.equal(active, 0);
  assert.equal(finished.length, 3);
  assert.equal(finished.at(-1), "read_2");
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
});
}
