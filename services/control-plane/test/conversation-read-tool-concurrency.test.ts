import assert from "node:assert/strict";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";

type Spec = { name: string; args: Record<string, unknown> };

async function runBatch(specs: Spec[]) {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const model = "read-concurrency-model";
  const connection = upsertProviderConnection({ name: "Read concurrency", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "fixture-secret", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
  const session = createSession({ initial_message: "读取工作区里的几个文件", provider_connection_id: connection.connection_id, model });
  const calls = specs.map((spec, index) => ({ id: `call_${index}`, type: "function", function: { name: spec.name, arguments: JSON.stringify(spec.args) } }));
  const allowed = [...new Set(specs.map(spec => spec.name))];
  let requests = 0;
  let active = 0;
  let peak = 0;
  const events: string[] = [];
  let toolOrder: string[] = [];
  await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    allowedToolNames: allowed, discoverableToolNames: allowed,
    fetchImpl: async (_url, init) => {
      requests += 1;
      const request = JSON.parse(String(init?.body));
      if (requests === 2) {
        toolOrder = request.messages.filter((message: Record<string, unknown>) => message.role === "tool").map((message: Record<string, unknown>) => String(message.tool_call_id));
      }
      return Response.json({ model, choices: [{ message: requests === 1 ? { role: "assistant", content: null, tool_calls: calls }
        : { role: "assistant", content: "已完成。" }, finish_reason: requests === 1 ? "tool_calls" : "stop" }] });
    },
    toolExecutor: async ({ call }) => {
      active += 1;
      peak = Math.max(peak, active);
      events.push(`start:${call.id}`);
      await new Promise(resolve => setTimeout(resolve, 25));
      events.push(`end:${call.id}`);
      active -= 1;
      return { tool_call_id: call.id, tool_name: call.name, action_id: call.id, is_error: false, content: { ok: true } };
    },
  });
  return { peak, events, toolOrder };
}

const read = (path: string): Spec => ({ name: "workspace_read_text", args: { path } });

test("independent local reads fan out and keep provider result order", async () => {
  const { peak, toolOrder } = await runBatch([read("a.ts"), read("b.ts"), { name: "workspace_list", args: { path: "." } }, read("c.ts")]);
  assert.equal(peak, 4);
  assert.deepEqual(toolOrder, ["call_0", "call_1", "call_2", "call_3"]);
});

test("a state-changing call is a barrier between read groups", async () => {
  const write: Spec = { name: "workspace_apply_operations", args: { operations: [{ kind: "write", path: "a.ts", content: "x" }] } };
  const { peak, events, toolOrder } = await runBatch([read("a.ts"), read("b.ts"), write, read("a.ts")]);
  assert.equal(peak, 2);
  const at = (event: string) => events.indexOf(event);
  assert.ok(at("start:call_2") > at("end:call_0") && at("start:call_2") > at("end:call_1"), "write must start after earlier reads finish");
  assert.ok(at("start:call_3") > at("end:call_2"), "later read must observe the write");
  assert.deepEqual(toolOrder, ["call_0", "call_1", "call_2", "call_3"]);
});

test("duplicate local reads stay serial", async () => {
  const { peak } = await runBatch([read("same.ts"), read("same.ts")]);
  assert.equal(peak, 1);
});

test("local read width is configurable", async () => {
  process.env.MY_MATE_CONVERSATION_READ_TOOL_CONCURRENCY = "2";
  try {
    const { peak } = await runBatch([read("a.ts"), read("b.ts"), read("c.ts"), read("d.ts")]);
    assert.equal(peak, 2);
  } finally {
    delete process.env.MY_MATE_CONVERSATION_READ_TOOL_CONCURRENCY;
  }
});
