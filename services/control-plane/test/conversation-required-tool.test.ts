import assert from "node:assert/strict";
import test from "node:test";

import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createDagProposal } from "../src/dag-proposal-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

type Protocol = "anthropic-messages" | "openai-compatible" | "openai-responses";
type ProviderRequest = Record<string, unknown>;

function toolNames(request: ProviderRequest): string[] {
  return Array.isArray(request.tools)
    ? request.tools.flatMap((tool) => {
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) return [];
      const definition = (tool as Record<string, unknown>).function;
      if (!definition || typeof definition !== "object" || Array.isArray(definition)) return [];
      const name = (definition as Record<string, unknown>).name;
      return typeof name === "string" ? [name] : [];
    })
    : [];
}

function toolReply(protocol: Protocol, round: number): Response {
  if (protocol === "anthropic-messages") {
    return Response.json(round === 1
      ? { model: "forced-model", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call-proposal", name: "dag_propose", input: {} }] }
      : { model: "forced-model", stop_reason: "end_turn", content: [{ type: "text", text: "Proposal saved." }] });
  }
  if (protocol === "openai-compatible") {
    return Response.json(round === 1
      ? { model: "forced-model", choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call-proposal", type: "function", function: { name: "dag_propose", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
      : { model: "forced-model", choices: [{ message: { role: "assistant", content: "Proposal saved." }, finish_reason: "stop" }] });
  }
  return Response.json(round === 1
    ? { id: "resp-proposal", model: "forced-model", status: "completed", output: [{ type: "function_call", call_id: "call-proposal", name: "dag_propose", arguments: "{}" }] }
    : { id: "resp-final", model: "forced-model", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Proposal saved." }] }] });
}

test("required tools use native protocol choice only until the required result succeeds", async () => {
  for (const protocol of ["anthropic-messages", "openai-compatible", "openai-responses"] as const) {
    resetTestRoot();
    const connection = upsertProviderConnection({
      connection_id: `forced-${protocol}`,
      name: `Forced ${protocol}`,
      agent_runtime: protocol === "anthropic-messages" ? "glm" : "codex",
      provider: protocol === "anthropic-messages" ? "anthropic-compatible" : "openai-compatible",
      protocol,
      base_url: "https://forced-tool.example",
      models: ["forced-model"],
      default_model: "forced-model",
      credential_source: "managed",
      credential_env: protocol === "anthropic-messages" ? "GLM_API_KEY" : "OPENAI_API_KEY",
      api_key: "forced-tool-secret",
      status: "active",
      metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "forced-model",
    });
    const session = createSession({ provider_connection_id: connection.connection_id, model: "forced-model" });
    const requests: Array<Record<string, unknown>> = [];
    let round = 0;
    const reply = await generateProviderConversationReply({
      session,
      messages: [],
      allowedToolNames: ["dag_propose"],
      requiredToolName: "dag_propose",
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        round += 1;
        return toolReply(protocol, round);
      },
      toolExecutor: async ({ call }) => ({
        tool_call_id: call.id,
        tool_name: call.name,
        action_id: "proposal-action",
        is_error: false,
        content: { ok: true, proposal_id: "proposal-1" },
      }),
    });
    assert.equal(reply.text, "Proposal saved.");
    assert.equal(requests.length, 2);
    const first = requests[0] as ProviderRequest;
    const second = requests[1] as ProviderRequest;
    if (protocol === "anthropic-messages") {
      assert.deepEqual(first.tool_choice, { type: "tool", name: "dag_propose" });
    } else if (protocol === "openai-compatible") {
      assert.deepEqual(first.tool_choice, { type: "function", function: { name: "dag_propose" } });
    } else {
      assert.deepEqual(first.tool_choice, { type: "function", name: "dag_propose" });
    }
    assert.equal("tool_choice" in second, false);
  }
});

test("required tool names cannot exceed the projected caller ceiling", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "forced-rejected", name: "Forced Rejected", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible",
    base_url: "https://forced-rejected.example", models: ["forced-model"], default_model: "forced-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "forced-tool-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "forced-model" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "forced-model" });
  await assert.rejects(
    () => generateProviderConversationReply({
      session, messages: [], allowedToolNames: ["web_search"], requiredToolName: "dag_propose",
      fetchImpl: async () => { throw new Error("Provider must not be called."); },
    }),
    (error: unknown) => (error as { code?: string }).code === "conversation_required_tool_not_allowed",
  );
});

test("OpenCode Go uses generic required choice with a single projected proposal tool", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "opencode-go-required", name: "OpenCode Go Required", agent_runtime: "codex",
    provider: "opencode-go", protocol: "openai-compatible", base_url: "https://opencode.example",
    models: ["glm-5.3-flash"], default_model: "glm-5.3-flash", credential_source: "managed",
    credential_env: "OPENAI_API_KEY", api_key: "opencode-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "glm-5.3-flash",
  });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "glm-5.3-flash" });
  const requests: Array<Record<string, unknown>> = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session, messages: [], allowedToolNames: ["dag_propose", "dag_status", "web_search"], requiredToolName: "dag_propose",
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      round += 1;
      return new Response(JSON.stringify(round === 1
        ? { model: "glm-5.3-flash", choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call-proposal", type: "function", function: { name: "dag_propose", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
        : { model: "glm-5.3-flash", choices: [{ message: { role: "assistant", content: "Proposal saved." }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } });
    },
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: "proposal-action", is_error: false, content: { ok: true } }),
  });
  assert.equal(reply.text, "Proposal saved.");
  assert.equal(requests[0]?.tool_choice, "required");
  assert.deepEqual(toolNames(requests[0] || {}), ["dag_propose"]);
  assert.equal("tool_choice" in (requests[1] || {}), false);
});

test("DeepSeek thinking mode retries an initial forced tool choice without weakening the required-tool contract", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "deepseek-thinking-choice", name: "DeepSeek Thinking", agent_runtime: "codex",
    provider: "deepseek", protocol: "openai-compatible", base_url: "https://deepseek.example",
    models: ["deepseek-flash"], default_model: "deepseek-flash", credential_source: "managed",
    credential_env: "OPENAI_API_KEY", api_key: "deepseek-test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "deepseek-flash",
  });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "deepseek-flash" });
  const requests: ProviderRequest[] = [];
  let round = 0;
  const reply = await streamProviderConversationReply({
    session, messages: [], allowedToolNames: ["dag_propose", "web_search"], requiredToolName: "dag_propose", onDelta: () => {},
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as ProviderRequest;
      requests.push(body);
      round += 1;
      if (round === 1) {
        return Response.json({ error: { message: "Thinking mode does not support this tool_choice", type: "invalid_request_error" } }, { status: 400 });
      }
      if (round === 2) {
        return new Response([
          'data: {"model":"deepseek-flash","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-deepseek-proposal","type":"function","function":{"name":"dag_propose","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response([
        'data: {"model":"deepseek-flash","choices":[{"delta":{"content":"Proposal saved."},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async ({ call }) => ({
      tool_call_id: call.id, tool_name: call.name, action_id: "deepseek-proposal-action", is_error: false,
      content: { ok: true, proposal_id: "deepseek-proposal" },
    }),
  });
  assert.equal(reply.text, "Proposal saved.");
  assert.equal(reply.evidence.provider_compatibility_retries, 1);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].tool_choice, { type: "function", function: { name: "dag_propose" } });
  assert.equal("tool_choice" in requests[1], false);
  assert.deepEqual(toolNames(requests[1]), ["dag_propose"]);
  assert.equal("tool_choice" in requests[2], false);
});

test("DeepSeek thinking model with basic verification rejects required DAG tools before calling the provider", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "deepseek-basic-only", name: "DeepSeek Basic Only", agent_runtime: "codex",
    provider: "deepseek", protocol: "openai-compatible", base_url: "https://deepseek.example",
    models: ["deepseek-flash"], default_model: "deepseek-flash", credential_source: "managed",
    credential_env: "OPENAI_API_KEY", api_key: "deepseek-test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "basic generation only", duration_ms: 1,
    model: "deepseek-flash",
    capabilities: { generation: true, tool_definitions: true, tool_continuation: false },
    timings: { model_catalog_ms: 1, tool_call_ms: 1, tool_continuation_ms: null },
  });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "deepseek-flash" });
  await assert.rejects(
    () => generateProviderConversationReply({
      session, messages: [], allowedToolNames: ["dag_propose"], requiredToolName: "dag_propose",
      fetchImpl: async () => { throw new Error("Provider must not be called."); },
    }),
    (error: unknown) => (error as { code?: string }).code === "conversation_required_tool_unsupported",
  );
});

test("non-thinking 400 responses do not trigger the DeepSeek tool-choice compatibility retry", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "ordinary-tool-choice-400", name: "Ordinary Provider", agent_runtime: "codex",
    provider: "ordinary", protocol: "openai-compatible", base_url: "https://ordinary.example",
    models: ["ordinary-model"], default_model: "ordinary-model", credential_source: "managed",
    credential_env: "OPENAI_API_KEY", api_key: "ordinary-test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "ordinary-model",
  });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "ordinary-model" });
  let requests = 0;
  await assert.rejects(
    () => streamProviderConversationReply({
      session, messages: [], allowedToolNames: ["dag_propose"], requiredToolName: "dag_propose", onDelta: () => {},
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ error: { message: "invalid tool choice" } }, { status: 400 });
      },
    }),
    (error: unknown) => error instanceof Error && /Provider returned HTTP 400/u.test(error.message),
  );
  assert.equal(requests, 1);
});

test("non-streaming DeepSeek thinking mode applies the same initial tool-choice retry", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "deepseek-thinking-generate", name: "DeepSeek Thinking Generate", agent_runtime: "codex",
    provider: "deepseek", protocol: "openai-compatible", base_url: "https://deepseek.example",
    models: ["deepseek-flash"], default_model: "deepseek-flash", credential_source: "managed",
    credential_env: "OPENAI_API_KEY", api_key: "deepseek-test-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "deepseek-flash",
  });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "deepseek-flash" });
  const requests: ProviderRequest[] = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session, messages: [], allowedToolNames: ["dag_propose", "web_search"], requiredToolName: "dag_propose",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as ProviderRequest;
      requests.push(body);
      round += 1;
      if (round === 1) return Response.json({ error: { message: "Thinking mode does not support this tool_choice" } }, { status: 400 });
      if (round === 2) return Response.json({
        model: "deepseek-flash",
        choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call-deepseek-generate", type: "function", function: { name: "dag_propose", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
      });
      return Response.json({ model: "deepseek-flash", choices: [{ message: { role: "assistant", content: "Generated proposal saved." }, finish_reason: "stop" }] });
    },
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: "deepseek-generate-action", is_error: false, content: { ok: true } }),
  });
  assert.equal(reply.text, "Generated proposal saved.");
  assert.equal(requests.length, 3);
  assert.equal("tool_choice" in requests[1], false);
  assert.deepEqual(toolNames(requests[1]), ["dag_propose"]);
});

test("streaming keeps native required choice after a failed result, then releases it", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "forced-stream", name: "Forced Stream", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible",
    base_url: "https://forced-stream.example", models: ["forced-model"], default_model: "forced-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "forced-tool-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "forced-model" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "forced-model" });
  const requests: Array<Record<string, unknown>> = [];
  let round = 0;
  const toolCall = (id: string) => new Response(
    `data: {"model":"forced-model","choices":[{"delta":{"tool_calls":[{"index":0,"id":"${id}","type":"function","function":{"name":"dag_propose","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const reply = await streamProviderConversationReply({
    session,
    messages: [],
    allowedToolNames: ["dag_propose"],
    requiredToolName: "dag_propose",
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      round += 1;
      if (round < 3) return toolCall(`call-proposal-${round}`);
      return new Response([
        'data: {"model":"forced-model","choices":[{"delta":{"content":"Proposal saved."}}]}\n\n',
        'data: {"model":"forced-model","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    toolExecutor: async ({ call }) => ({
      tool_call_id: call.id,
      tool_name: call.name,
      action_id: `proposal-action-${call.id}`,
      is_error: call.id === "call-proposal-1",
      content: { ok: call.id !== "call-proposal-1" },
    }),
    onDelta: () => {},
  });
  assert.equal(reply.text, "Proposal saved.");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0]?.tool_choice, { type: "function", function: { name: "dag_propose" } });
  assert.deepEqual(requests[1]?.tool_choice, { type: "function", function: { name: "dag_propose" } });
  assert.equal("tool_choice" in (requests[2] as Record<string, unknown>), false);
});

test("a required name must correspond to an actual projected definition", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "forced-unknown", name: "Forced Unknown", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible",
    base_url: "https://forced-unknown.example", models: ["forced-model"], default_model: "forced-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "forced-tool-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "forced-model" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "forced-model" });
  await assert.rejects(
    () => generateProviderConversationReply({
      session, messages: [], allowedToolNames: ["not_a_real_tool"], requiredToolName: "not_a_real_tool",
      fetchImpl: async () => { throw new Error("Provider must not be called."); },
    }),
    (error: unknown) => (error as { code?: string }).code === "conversation_required_tool_not_allowed",
  );
});

test("a successful required proposal remains checkpoint evidence across repeated resumed interruptions", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "forced-resume", name: "Forced Resume", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible",
    base_url: "https://forced-resume.example", models: ["forced-model"], default_model: "forced-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "forced-tool-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "forced-model" });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "forced-model" });
  const proposal = createDagProposal({
    sessionId: session.session_id, missionId: session.session_id, orchestratorAgentId: "default-agent",
    sourceMessageId: null, sourceRevision: null, sourceOption: null, title: "Recovered proposal", summary: "Ready for review",
    status: "review_ready", missionSpecContract: null, dagDraft: {}, routeCompare: null,
    plannerContext: { provider_id: connection.connection_id, model: "forced-model", orchestrator_agent_id: "default-agent", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
  });
  const action = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "saved-proposal-call", toolName: "dag_propose", arguments: {}, riskLevel: "T1" }),
    result: { ok: true, reviewable: true, proposal: { proposal_id: proposal.proposal_id, status: "review_ready" } },
  });
  const resumeToolHistory = [{
    role: "tool_results" as const,
    results: [{ tool_call_id: action.tool_call_id, tool_name: "dag_propose", action_id: action.action_id, is_error: false, content: { ok: true } }],
  }];
  let firstFailure: unknown = null;
  try {
    await streamProviderConversationReply({
      session, messages: [], allowedToolNames: ["dag_propose"], requiredToolName: "dag_propose", resumeToolHistory,
      fetchImpl: async () => { throw new Error("interrupted after recovered proposal"); }, onDelta: () => {},
    });
  } catch (error) {
    firstFailure = error;
  }
  assert.ok(firstFailure);
  const firstEvidence = (firstFailure as { partial_evidence?: { action_ids?: string[]; completion_contract?: { successful_action_ids?: string[] } } }).partial_evidence;
  assert.ok(firstEvidence?.action_ids?.includes(action.action_id));
  assert.ok(firstEvidence?.completion_contract?.successful_action_ids?.includes(action.action_id));

  const requests: Array<Record<string, unknown>> = [];
  const reply = await streamProviderConversationReply({
    session, messages: [], allowedToolNames: ["dag_propose"], requiredToolName: "dag_propose", resumeToolHistory,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return new Response([
        'data: {"model":"forced-model","choices":[{"delta":{"content":"Recovered proposal finalized."}}]}\n\n',
        'data: {"model":"forced-model","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    onDelta: () => {},
  });
  assert.equal("tool_choice" in (requests[0] as Record<string, unknown>), false);
  assert.ok(reply.evidence.action_ids.includes(action.action_id));
  assert.ok(reply.evidence.completion_contract.successful_action_ids.includes(action.action_id));
});
