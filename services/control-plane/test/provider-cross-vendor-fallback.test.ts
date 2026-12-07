import assert from "node:assert/strict";
import test from "node:test";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { generateProviderConversationReply, streamProviderConversationReply, convertHistoryForRoute } from "../src/conversation-provider.js";
import { recordProviderCircuitFailure, resetProviderCircuitBreakersForTest } from "../src/provider-circuit-breaker.js";
import { getProviderConnection, providerModelConfigurationRevision, recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { getSession, saveSession } from "../src/session-store.js";

function addConn(id: string, model: string, protocol: string, provider: string, base: string, verified = true) {
  const c = upsertProviderConnection({
    connection_id: id, name: id, agent_runtime: "glm", provider, protocol: protocol as never, base_url: base,
    models: [model], default_model: model, credential_source: "managed", credential_env: "GLM_API_KEY",
    api_key: `secret-${id}`, status: "active", metadata: {},
  } as never);
  if (verified) recordProviderConnectionVerification(c.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "t", duration_ms: 1, model });
}

async function setup(policy: Record<string, unknown>, verifiedTarget = true) {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  addConn("cv-a", "claude-x", "anthropic-messages", "anthropic-like", "https://a.example");
  addConn("cv-o", "gpt-x", "openai-compatible", "openai-like", "https://o.example", verifiedTarget);
  const server = await startTestServer();
  const created = await postJson(`${server.baseUrl}/api/sessions`, {
    initial_message: "hello", provider_connection_id: "cv-a", model: "claude-x", defer_conversation_reply: true,
  });
  const session = getSession(String(created.body.session.session_id))!;
  const binding = session.metadata.agent_binding_snapshot as Record<string, unknown>;
  binding.model_routing_policy = { routing_mode: "preferred", routing_preference: "balanced", fallback_models: [], allow_model_escalation: false, ...policy };
  session.metadata.agent_binding_snapshot = binding;
  saveSession(session);
  return { server, session };
}
const okOpenAi = () => new Response(JSON.stringify({ model: "gpt-x", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from openai" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
interface HistoryShape { reasoningContent?: unknown; reasoningBlocks?: unknown; toolCalls?: Array<{ id: string }>; results?: Array<{ tool_call_id: string }> }
interface WireMessage { role?: string; tool_call_id?: string; reasoning_content?: unknown; tool_calls?: Array<{ id: string }> }
interface ToolExecInput { session: { workspace_id?: string; session_id: string }; call: { id: string; name: string; arguments: Record<string, unknown> }; turnRequestId?: string }
const route = [{ connection_id: "cv-o", model: "gpt-x" }];

test("anthropic 529 falls back to an explicitly listed openai-compatible route", async () => {
  const { server, session } = await setup({ fallback_routes: route });
  try {
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).includes("a.example")) return new Response("overloaded", { status: 529 });
      assert.match(JSON.stringify(init?.headers || {}), /secret-cv-o/u);
      return okOpenAi();
    };
    const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), fetchImpl, toolsEnabled: false });
    assert.equal(reply.text, "from openai");
    assert.equal(reply.evidence.provider_connection_id, "cv-o");
    assert.equal(reply.evidence.fallback?.cross_vendor, true);
    assert.equal(reply.evidence.fallback?.expected_switch, true);
    assert.equal(reply.evidence.fallback?.to_model, "gpt-x");
    assert.equal(reply.evidence.fallback?.attempt, 2);
  } finally { await server.close(); resetProviderCircuitBreakersForTest(); }
});

test("pinned policy never falls back across vendors", async () => {
  const { server, session } = await setup({ routing_mode: "pinned", fallback_routes: route });
  try {
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).includes("a.example")) return new Response("overloaded", { status: 529 });
      throw new Error("must not call fallback");
    };
    await assert.rejects(generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), fetchImpl, toolsEnabled: false }));
  } finally { await server.close(); resetProviderCircuitBreakersForTest(); }
});

test("unverified cross-vendor target is skipped", async () => {
  const { server, session } = await setup({ fallback_routes: route }, false);
  try {
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).includes("a.example")) return new Response("overloaded", { status: 529 });
      throw new Error("must not call unverified target");
    };
    await assert.rejects(generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), fetchImpl, toolsEnabled: false }));
  } finally { await server.close(); resetProviderCircuitBreakersForTest(); }
});

test("convertHistoryForRoute drops foreign reasoning and keeps tool pairs", () => {
  const history = [
    { role: "user", content: "q" },
    { role: "assistant", content: "", reasoningContent: "secret", toolCalls: [{ id: "t1", name: "web_fetch", arguments: {} }],
      reasoningBlocks: [{ protocol: "anthropic-messages", block: { type: "thinking", thinking: "x", signature: "s" } }] },
    { role: "tool_results", results: [{ tool_call_id: "t1", tool_name: "web_fetch", action_id: "a", is_error: false, content: { ok: true } }] },
  ] as never[];
  const a = { provider: "p", protocol: "anthropic-messages", base_url: "u1" } as never;
  const o = { provider: "q", protocol: "openai-compatible", base_url: "u2" } as never;
  const out = convertHistoryForRoute(history, a, o) as HistoryShape[];
  assert.equal(out[1]!.reasoningContent, undefined);
  assert.equal(out[1]!.reasoningBlocks, undefined);
  assert.equal(out[1]!.toolCalls![0]!.id, "t1");
  assert.equal(out[2]!.results![0]!.tool_call_id, "t1");
  assert.equal(convertHistoryForRoute(history, a, a), history);
});

test("mid-tool-loop switch keeps tool results for the target wire format", async () => {
  const { server, session } = await setup({ fallback_routes: route });
  try {
    const openaiBodies: Array<Record<string, unknown>> = [];
    let aCalls = 0;
    const sseHeaders = { status: 200, headers: { "content-type": "text/event-stream" } };
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).includes("a.example")) {
        aCalls += 1;
        if (aCalls === 1) return new Response([
          'data: {"type":"message_start","message":{"model":"claude-x","usage":{"input_tokens":5}}}\n\n',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc1","name":"web_fetch","input":{"url":"https://w.example"}}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n',
        ].join(""), sseHeaders);
        return new Response("overloaded", { status: 529 });
      }
      openaiBodies.push(JSON.parse(String(init?.body || "{}")));
      return new Response([
        'data: {"model":"gpt-x","choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\n',
        'data: {"model":"gpt-x","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n',
        "data: [DONE]\n\n",
      ].join(""), sseHeaders);
    };
    const reply = await streamProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), fetchImpl, onDelta: () => {},
      allowedToolNames: ["web_fetch"],
      toolExecutor: async ({ session: s, call, turnRequestId }: ToolExecInput) => {
        const action = createConversationAction({ workspaceId: s.workspace_id || "default", sessionId: s.session_id, toolCallId: call.id,
          toolName: call.name, turnRequestId, arguments: call.arguments, riskLevel: "T1" });
        const content = { ok: true, url: "https://w.example", content: "page body", untrusted_content: true };
        completeConversationAction({ action, result: content });
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: false, content };
      },
    } as never);
    assert.equal(reply.evidence.provider_connection_id, "cv-o");
    const msgs = openaiBodies[0]!.messages as WireMessage[];
    const asst = msgs.find((m) => m.tool_calls);
    assert.equal(asst?.tool_calls?.[0]?.id, "tc1");
    assert.equal(asst?.reasoning_content, undefined);
    assert.ok(msgs.some((m) => m.role === "tool" && m.tool_call_id === "tc1"));
  } finally { await server.close(); resetProviderCircuitBreakersForTest(); }
});

test("resolved_route binding never falls back to same-connection fallback_models or cross-vendor fallback_routes", async () => {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  const primaryConn = upsertProviderConnection({
    connection_id: "cv-locked", name: "cv-locked", agent_runtime: "glm", provider: "anthropic-like",
    protocol: "anthropic-messages", base_url: "https://locked.example",
    models: ["claude-locked", "claude-backup"], default_model: "claude-locked",
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "secret-locked", status: "active", metadata: {},
  } as never);
  recordProviderConnectionVerification(primaryConn.connection_id, {
    status: "verified", tested_at: "2026-09-29T00:00:00.000Z", detail: "t", duration_ms: 1, model: "claude-locked",
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  recordProviderConnectionVerification(primaryConn.connection_id, {
    status: "verified", tested_at: "2026-09-29T00:00:00.000Z", detail: "t", duration_ms: 1, model: "claude-backup",
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });
  addConn("cv-o", "gpt-x", "openai-compatible", "openai-like", "https://o.example", true);

  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "hello", provider_connection_id: "cv-locked", model: "claude-locked", defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id))!;
    const refreshedConn = getProviderConnection("cv-locked")!;
    const revision = providerModelConfigurationRevision(refreshedConn, "claude-locked");
    const binding = session.metadata.agent_binding_snapshot as Record<string, unknown>;
    binding.provider_connection_id = "cv-locked";
    binding.model = "claude-locked";
    binding.connection_revision = revision;
    binding.model_deployment_id = "deployment_cv-locked_claude-locked";
    binding.model_routing_policy = {
      routing_mode: "preferred",
      routing_preference: "balanced",
      fallback_models: ["claude-backup"],
      fallback_routes: [{ connection_id: "cv-o", model: "gpt-x" }],
      allow_model_escalation: true,
    };
    binding.resolved_route = {
      provider_connection_id: "cv-locked",
      model: "claude-locked",
      model_deployment_id: "deployment_cv-locked_claude-locked",
      connection_revision: revision,
      requirement: {
        mode: "exact", model: "claude-locked", provider_connection_id: "cv-locked",
        required_capabilities: ["generation"], minimum_context_window: null, minimum_output_tokens: null, fallback: "forbid",
      },
      verification_tested_at: "2026-09-29T00:00:00.000Z",
    };
    session.metadata.agent_binding_snapshot = binding;
    saveSession(session);

    const calledModels: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const parsed = JSON.parse(String(init?.body || "{}")) as { model?: string };
      calledModels.push(`${String(url)}:${parsed.model || ""}`);
      if (String(url).includes("locked.example") && parsed.model === "claude-locked") {
        return new Response("overloaded", { status: 529 });
      }
      throw new Error(`must not fall back to ${String(url)}:${parsed.model}`);
    };
    await assert.rejects(generateProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), fetchImpl, toolsEnabled: false,
    }));
    assert.ok(calledModels.every((entry) => entry.includes("locked.example") && entry.endsWith(":claude-locked")));
  } finally {
    await server.close();
    resetProviderCircuitBreakersForTest();
  }
});

test("cross-vendor fallback skips circuit-open and tool-incapable targets", async () => {
  resetTestRoot();
  resetProviderCircuitBreakersForTest();
  addConn("cv-a", "claude-x", "anthropic-messages", "anthropic-like", "https://a.example");
  addConn("cv-open", "gpt-open", "openai-compatible", "openai-like", "https://open.example");
  for (let i = 0; i < 3; i += 1) recordProviderCircuitFailure("cv-open", "gpt-open");

  const noToolConn = upsertProviderConnection({
    connection_id: "cv-notools", name: "cv-notools", agent_runtime: "glm", provider: "openai-like",
    protocol: "openai-compatible", base_url: "https://notools.example",
    models: ["gpt-notools"], default_model: "gpt-notools",
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "secret-notools", status: "active", metadata: {},
  } as never);
  recordProviderConnectionVerification(noToolConn.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "no tools", duration_ms: 1, model: "gpt-notools",
    capabilities: { generation: true, tool_definitions: false, tool_continuation: false },
  });

  const healthyConn = upsertProviderConnection({
    connection_id: "cv-ok", name: "cv-ok", agent_runtime: "glm", provider: "openai-like",
    protocol: "openai-compatible", base_url: "https://ok.example",
    models: ["gpt-ok"], default_model: "gpt-ok",
    credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "secret-ok", status: "active", metadata: {},
  } as never);
  recordProviderConnectionVerification(healthyConn.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "ok", duration_ms: 1, model: "gpt-ok",
    capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
  });

  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "hello", provider_connection_id: "cv-a", model: "claude-x", defer_conversation_reply: true,
    });
    const session = getSession(String(created.body.session.session_id))!;
    const binding = session.metadata.agent_binding_snapshot as Record<string, unknown>;
    binding.model_routing_policy = {
      routing_mode: "preferred",
      routing_preference: "balanced",
      fallback_models: [],
      fallback_routes: [
        { connection_id: "cv-open", model: "gpt-open" },
        { connection_id: "cv-notools", model: "gpt-notools" },
        { connection_id: "cv-ok", model: "gpt-ok" },
      ],
      allow_model_escalation: false,
    };
    session.metadata.agent_binding_snapshot = binding;
    saveSession(session);

    const visited: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      visited.push(String(url));
      if (String(url).includes("a.example")) return new Response("overloaded", { status: 529 });
      if (String(url).includes("open.example")) throw new Error("must skip circuit-open target");
      if (String(url).includes("notools.example")) throw new Error("must skip tool-incapable target");
      return new Response(JSON.stringify({
        model: "gpt-ok",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from healthy fallback" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      fetchImpl,
      allowedToolNames: ["web_fetch"],
    });
    assert.equal(reply.text, "from healthy fallback");
    assert.equal(reply.evidence.provider_connection_id, "cv-ok");
    assert.equal(visited.some((u) => u.includes("open.example") || u.includes("notools.example")), false);
  } finally {
    await server.close();
    resetProviderCircuitBreakersForTest();
  }
});
