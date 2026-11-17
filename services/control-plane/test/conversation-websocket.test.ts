import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import {
  createConversationAction,
  getConversationAction,
  markConversationActionApproved,
  markConversationActionPendingApproval,
} from "../src/conversation-action-store.js";
import { appendConversationEvent } from "../src/conversation-event-store.js";
import { ConversationWebSocketHub } from "../src/conversation-websocket.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import type { ConversationProviderEvidence } from "../src/conversation-provider.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { acquireConversationTurnLease, getConversationTurnLease, releaseConversationTurnLease } from "../src/conversation-turn-lease-store.js";
import { getJson, postJson, resetTestRoot, withSyntheticProviderToolProbe } from "./helpers.js";

async function listen(server: http.Server): Promise<number> {
  return await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Server address unavailable.");
      resolve(address.port);
    });
  });
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("Desktop cleanup timeout remains typed, terminates approval and does not leave a live waiter", async () => {
  resetTestRoot();
  const app = createApp();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn, desktopCapabilityTimeoutMs: 25 });
  const session = createSession({ initial_message: "cleanup timeout" });
  try {
    const result = await executeConversationTool({ session, call: { id: "cleanup-timeout", name: "desktop_cleanup_execute",
      arguments: { plan_id: "cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", idempotency_key: "timeout" } },
      onDesktopCapability: (request) => hub.requestDesktopCapability(request),
    });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "desktop_capability_timeout");
    assert.match(String(result.content.message), /Rescan cleanup/u);
    assert.equal(getConversationAction(session.session_id, result.action_id)?.status, "failed");
    assert.equal(getConversationAction(session.session_id, result.action_id)?.error_code, "desktop_capability_timeout");
  } finally { hub.close(); }
});

test("Stop aborts a pending cleanup action immediately and removes its timeout", async () => {
  resetTestRoot();
  const app = createApp();
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn, desktopCapabilityTimeoutMs: 50 });
  const session = createSession({ initial_message: "stop cleanup" });
  const action = markConversationActionPendingApproval(createConversationAction({ sessionId: session.session_id, workspaceId: "default",
    toolCallId: "stop-cleanup", toolName: "desktop_cleanup_execute", executor: "desktop", riskLevel: "T3", arguments: {} }));
  const controller = new AbortController();
  try {
    const pending = hub.requestDesktopCapability({ session_id: session.session_id, action_id: action.action_id, type: "capability.execute", capability_id: action.tool_name, executor: "desktop", risk_level: "T3", arguments: {} }, "stop-cleanup", controller.signal);
    controller.abort(new Error("Stopped by user"));
    await assert.rejects(pending, /Stopped by user/u);
    assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "failed");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(getConversationAction(session.session_id, action.action_id)?.error_code, "desktop_cleanup_action_invalid");
  } finally { hub.close(); }
});

for (const alreadyAborted of [false, true]) test(`DAG pause retires a pending network approval with signal already aborted=${alreadyAborted}`, async () => {
  resetTestRoot();
  const app = createApp();
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn, desktopCapabilityTimeoutMs: 50 });
  const session = createSession({ initial_message: "Install development dependencies" });
  const action = markConversationActionPendingApproval(createConversationAction({ sessionId: session.session_id, workspaceId: "default",
    toolCallId: "install-dependencies", toolName: "workspace_run_command", executor: "runtime-worker", riskLevel: "T2",
    arguments: { command: "npm", args: ["install"], network: "public" } }));
  const controller = new AbortController();
  const reason = Object.assign(new Error("DAG paused for authorized permission maintenance"), { code: "agent_dag_manual_pause" });
  if (alreadyAborted) controller.abort(reason);
  try {
    const waiting = hub.requestDesktopCapability({ session_id: session.session_id, action_id: action.action_id,
      type: "capability.approve", capability_id: action.tool_name, executor: "worker", risk_level: "T2", arguments: action.arguments },
      "dag-network-approval", controller.signal);
    if (!alreadyAborted) controller.abort(reason);
    await assert.rejects(waiting, error => error === reason);
    assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "failed");
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(getConversationAction(session.session_id, action.action_id)?.error_code, "agent_dag_manual_pause");
    assert.equal(getConversationAction(session.session_id, action.action_id)?.result?.desktop_attested, undefined);
  } finally { hub.close(); }
});

test("conversation WebSocket replays a durable request receipt instead of starting a duplicate turn", async () => {
  resetTestRoot();
  const app = createApp();
  let executions = 0;
  let release!: () => void;
  const turnGate = new Promise<void>((resolve) => { release = resolve; });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: async (input) => {
      executions += 1;
      const session = getSession(input.sessionId);
      assert.ok(session);
      const userMessage = createSessionMessage({
        session_id: input.sessionId,
        role: "user",
        kind: "text",
        content: { text: input.content || "" },
      });
      await input.onStarted?.({ userMessage, providerConnectionId: null, model: null, checkpointId: "receipt-checkpoint" });
      await turnGate;
      const assistantMessage = createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "Durable response" } });
      return { session, assistantMessage };
    },
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const created = await postJson(`${baseUrl}/api/sessions`, { initial_message: "receipt test", defer_conversation_reply: true });
  const sessionId = created.body.session.session_id as string;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  const events: Array<Record<string, unknown>> = [];
  try {
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.on("message", (data) => { events.push(JSON.parse(data.toString()) as Record<string, unknown>); });
    socket.send(JSON.stringify({ type: "conversation.status", request_id: "receipt-not-found" }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("not-found receipt was not returned")), 2_000);
      const poll = () => {
        if (events.some((event) => event.type === "conversation.receipt" && event.status === "not_found" && event.request_id === "receipt-not-found")) {
          clearTimeout(timer);
          resolve();
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "receipt-turn", content: "Run once" }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("first turn did not start")), 2_000);
      const poll = () => {
        if (events.some((event) => event.type === "conversation.started")) { clearTimeout(timer); resolve(); return; }
        setTimeout(poll, 10);
      };
      poll();
    });
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "receipt-turn", content: "Run once" }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("active receipt was not returned")), 2_000);
      const poll = () => {
        if (events.some((event) => event.type === "conversation.receipt" && event.status === "active")) { clearTimeout(timer); resolve(); return; }
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(executions, 1);
    release();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("first turn did not complete")), 2_000);
      const poll = () => {
        if (events.some((event) => event.type === "conversation.completed" && event.replayed !== true)) { clearTimeout(timer); resolve(); return; }
        setTimeout(poll, 10);
      };
      poll();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "receipt-turn", content: "Run once" }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("terminal receipt was not replayed")), 2_000);
      const poll = () => {
        const terminalReceipt = events.some((event) => event.type === "conversation.receipt" && event.status === "terminal");
        const terminalReplay = events.some((event) => event.type === "conversation.completed" && event.replayed === true);
        if (terminalReceipt && terminalReplay) { clearTimeout(timer); resolve(); return; }
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(executions, 1);
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "receipt-turn", content: "Changed input must conflict" }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("request payload conflict was not returned")), 2_000);
      const poll = () => {
        if (events.some((event) => event.type === "conversation.error" && event.code === "conversation_request_conflict")) {
          clearTimeout(timer);
          resolve();
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(executions, 1);
  } finally {
    socket.close();
    hub.close();
    await close(server);
  }
});

test("active snapshots flush buffered deltas before publishing their sequence watermark", async () => {
  resetTestRoot();
  const app = createApp();
  const session = createSession({ created_by: "stream-snapshot-test" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: async (input) => {
      const userMessage = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "test" } });
      await input.onStarted?.({ userMessage, providerConnectionId: null, model: null, checkpointId: "snapshot-checkpoint" });
      await input.onDelta("Buffered partial");
      await input.onToolProgress?.({ action_id: "snapshot-tool", tool_call_id: "call", tool_name: "web_search", risk_level: "T0", status: "running", summary: "Searching",
        arguments: { query: "广州天气", api_key: "do-not-publish", url: "https://user:pass@example.com/?access_token=private" }, created_at: "2026-10-10T10:00:00Z" });
      await gate;
      return { session, assistantMessage: createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "Buffered partial" } }) };
    },
  });
  hub.attach(server);
  const port = await listen(server);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${session.session_id}/conversation`);
  const events: Array<Record<string, unknown>> = [];
  try {
    socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      events.push(event);
      if (event.type === "conversation.started") socket.send(JSON.stringify({ type: "conversation.attach" }));
    });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    const snapshot = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Active snapshot was not returned")), 2_000);
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type === "conversation.active") { clearTimeout(timer); resolve(event); }
      });
    });
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "snapshot-turn", content: "test" }));
    const active = await snapshot;
    const delta = events.find((event) => event.type === "conversation.delta");
    assert.ok(delta, "The buffered delta must be published before the active snapshot");
    assert.equal(delta.delta, "Buffered partial");
    assert.equal(active.partial_text, delta.delta);
    const progress = (active.tool_progress as Array<Record<string, any>>)[0]!;
    assert.equal(progress.status, "running");
    assert.equal(progress.arguments.query, "广州天气");
    assert.equal(progress.arguments.api_key, "[redacted]");
    assert.equal(progress.arguments.url, "https://[redacted]@example.com/?access_token=[redacted]");
    assert.equal(progress.created_at, "2026-10-10T10:00:00Z");
    assert.ok(Number(active.latest_sequence) >= Number(delta.sequence));
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(events.filter((event) => event.type === "conversation.delta").length, 1);
  } finally {
    release();
    socket.close();
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket streams Provider deltas and persists the completed reply", async () => {
  resetTestRoot();
  let streamRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream === true) {
      streamRound += 1;
      if (streamRound === 1) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return new Response([
          'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":8}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"ws-tool-search","name":"tool_search","input":{"query":"open desktop application"}}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n',
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (streamRound === 2) {
        return new Response([
          'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":10}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"ws-app-1","name":"desktop_application_open","input":{"application_name":"Test App"}}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n',
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":12}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Incremental "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"reply"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      model: "glm-5.2",
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
    desktopBridgeToken: "desktop-action-secret",
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
    providerFirstResponseTimeoutMs: 5_000,
    providerWaitHeartbeatMs: 250,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-glm",
      name: "WebSocket GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "ws-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-glm/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Start a streamed conversation",
      provider_connection_id: "ws-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const events: Array<Record<string, unknown>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const completed = new Promise<void>((resolve, reject) => {
        socket.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          events.push(event);
          if (event.type === "conversation.desktop_action") {
            void postJson(
              `${baseUrl}/api/internal/desktop/sessions/${sessionId}/conversation-actions/${String(event.action_id)}/result`,
              { status: "succeeded", application_name: "Test App" },
              { authorization: "Bearer desktop-action-secret" },
            ).then((attested) => {
              if (attested.status !== 200) throw new Error("Desktop attestation failed.");
              socket.send(JSON.stringify({
                type: "conversation.desktop_result",
                capability_request_id: event.capability_request_id,
                action_id: event.action_id,
              }));
            }).catch(reject);
          }
          if (event.type === "conversation.completed") resolve();
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-turn-1",
        resume_latest_user: true,
        provider_connection_id: "ws-glm",
        model: "glm-5.2",
      }));
      await completed;
      const persistedDeltas = events
        .filter((event) => event.type === "conversation.delta")
        .map((event) => String(event.delta || ""));
      assert.equal(persistedDeltas.join(""), "Incremental reply");
      assert.equal(persistedDeltas.length, 1);
      assert.deepEqual(
        events
          .filter((event) => event.type === "conversation.tool" && event.tool_name === "desktop_application_open")
          .map((event) => event.status),
        ["running", "pending_approval", "succeeded"],
      );
      assert.deepEqual(
        events.filter((event) => event.type === "conversation.tool" && event.tool_name === "tool_search").map((event) => event.status),
        ["running", "succeeded"],
      );
      const searchProgress = events.filter((event) => event.type === "conversation.tool" && event.tool_name === "tool_search");
      assert.deepEqual(searchProgress[0]!.arguments, { query: "open desktop application" });
      assert.equal(searchProgress[0]!.result, null);
      assert.ok(searchProgress[1]!.result);
      assert.ok(searchProgress[1]!.completed_at);
      const phases = events.filter((event) => event.type === "conversation.phase");
      assert.deepEqual(phases.slice(0, 3).map((event) => event.phase), ["accepted", "understanding", "responding"]);
      const providerWait = phases.find((event) => event.phase === "waiting_provider");
      assert.ok(providerWait, "a delayed first response must emit a visible waiting heartbeat");
      assert.equal(providerWait.timeout_ms, 5_000);
      assert.ok(Number.isFinite(Number(providerWait.elapsed_ms)) && Number(providerWait.elapsed_ms) >= 0);
      assert.match(String(providerWait.summary || ""), /Waiting for glm-5\.2 \(.+ elapsed; timeout at 5s\)/u);
      assert.ok(
        events.findIndex((event) => event.type === "conversation.phase" && event.phase === "understanding") <
          events.findIndex((event) => event.type === "conversation.delta"),
        "the UI must receive meaningful progress before the first model token",
      );
      assert.equal(
        events.some((event) => event.type === "conversation.workspace_updated"),
        true,
        "persisted Assistant messages must invalidate the live Task workspace projection",
      );
      assert.equal(
        events.filter((event) => event.type === "conversation.tool").every((event) => !("root_path" in event)),
        true,
      );
      const detail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      const reply = (detail.body.messages as Array<Record<string, any>>)
        .find((message) => message.role === "orchestrator" && message.kind === "text");
      assert.equal(reply?.content.text, "Incremental reply");
      assert.equal(reply?.content.response_source, "provider");
      assert.equal(detail.body.session.status, "completed");
      assert.equal(detail.body.workspace_state.stage, "deliver");
      assert.deepEqual(detail.body.workspace_state.open_questions, []);
      assert.equal(detail.body.task_checkpoint.status, "completed");
      assert.equal(detail.body.task_checkpoint.provider_state.completion_contract.status, "satisfied");
      assert.equal(detail.body.session.metadata.execution_shape_selected, "direct");
      assert.equal(detail.body.session.metadata.execution_shape_status, "automatic");
    } finally {
      socket.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket persists safe reasoning progress and replays it without raw provider reasoning", async () => {
  resetTestRoot();
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream === true) return new Response([
      'data: {"model":"reasoning-model","choices":[{"delta":{"reasoning_content":"Checking the workspace. authorization: Bearer hidden-token"}}]}\n\n',
      'data: {"model":"reasoning-model","choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    return Response.json({ model: "reasoning-model", choices: [{ message: { content: "OK" }, finish_reason: "stop" }] });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const connection = upsertProviderConnection({
      connection_id: "reasoning-ws", name: "Reasoning WS", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible",
      base_url: "https://provider.example", models: ["reasoning-model"], default_model: "reasoning-model", credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "reasoning-secret", status: "active", metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified",
      tested_at: new Date().toISOString(),
      detail: "deterministic reasoning fixture",
      duration_ms: 1,
      model: "reasoning-model",
      capabilities: { generation: true, tool_definitions: true, tool_continuation: true },
    });
    const created = await postJson(`${baseUrl}/api/sessions`, { initial_message: "Reason about this", provider_connection_id: "reasoning-ws", model: "reasoning-model", defer_conversation_reply: true });
    assert.equal(created.ok, true, JSON.stringify(created.body));
    const sessionId = String(created.body.session.session_id);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const events: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    await new Promise<void>((resolve, reject) => {
      socket.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        events.push(event);
        if (event.type === "conversation.completed") resolve();
        if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
      });
      socket.send(JSON.stringify({ type: "conversation.send", request_id: "reasoning-turn", resume_latest_user: true, provider_connection_id: "reasoning-ws", model: "reasoning-model" }));
    });
    const reasoning = events.find((event) => event.type === "conversation.reasoning");
    assert.equal(reasoning?.request_id, "reasoning-turn");
    assert.equal(reasoning?.session_id, sessionId);
    assert.match(String(reasoning?.progress || ""), /Checking the workspace/);
    assert.doesNotMatch(JSON.stringify(reasoning), /hidden-token|reasoning_content/u);
    const replay = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const replayed: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => { replay.once("open", resolve); replay.once("error", reject); });
    await new Promise<void>((resolve) => {
      replay.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        replayed.push(event);
        if (event.type === "conversation.replay") resolve();
      });
      replay.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0 }));
    });
    assert.equal(replayed.some((event) => event.type === "conversation.reasoning" && event.progress === reasoning?.progress), true);
    socket.close(); replay.close();
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket publishes interrupted instead of completed for an incomplete Provider turn", async () => {
  resetTestRoot();
  let streamRound = 0;
  const providerFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "deepseek-test" }] });
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, any>;
    if (body.stream !== true) {
      return Response.json({
        model: "deepseek-test",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      });
    }
    streamRound += 1;
    if (streamRound === 1) {
      assert.ok(body.tools.some((tool: Record<string, any>) => tool.function?.name === "tool_search"));
      return new Response([
        `data: ${JSON.stringify({ model: "deepseek-test", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ws_incomplete_search", type: "function", function: { name: "tool_search", arguments: JSON.stringify({ query: "system_host_info" }) } }] }, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (streamRound === 2) {
      assert.ok(body.tools.some((tool: Record<string, any>) => tool.function?.name === "system_host_info"));
      return new Response([
        'data: {"model":"deepseek-test","choices":[{"delta":{"content":"I checked the available runtime. ","tool_calls":[{"index":0,"id":"call_ws_incomplete","type":"function","function":{"name":"system_host_info","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ error: { message: "Upstream error: 400", type: "invalid_request_error" } }, { status: 400 });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-incomplete-deepseek",
      name: "WebSocket Incomplete DeepSeek",
      agent_runtime: "codex",
      provider: "openai-compatible",
      protocol: "openai-compatible",
      base_url: "https://deepseek.example",
      models: ["deepseek-test"],
      default_model: "deepseek-test",
      credential_source: "managed",
      credential_env: "OPENAI_API_KEY",
      api_key: "ws-incomplete-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-incomplete-deepseek/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Inspect the host information.",
      provider_connection_id: "ws-incomplete-deepseek",
      model: "deepseek-test",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const events: Array<Record<string, any>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const terminal = new Promise<void>((resolve, reject) => {
        socket.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          events.push(event);
          if (event.type === "conversation.interrupted") resolve();
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-incomplete-turn",
        resume_latest_user: true,
        provider_connection_id: "ws-incomplete-deepseek",
        model: "deepseek-test",
      }));
      await terminal;

      assert.equal(events.some((event) => event.type === "conversation.completed"), false);
      const interrupted = events.find((event) => event.type === "conversation.interrupted");
      assert.equal(interrupted?.code, "conversation_incomplete");
      assert.equal(interrupted?.completion_contract?.status, "incomplete");
      assert.match(String(interrupted?.assistant_message?.content?.text || ""), /HTTP 400|response was interrupted|模型响应已中断/iu);
      const detail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      assert.equal(detail.body.task_checkpoint.status, "resumable", JSON.stringify({
        checkpoint: detail.body.task_checkpoint,
        completion_contract: interrupted?.completion_contract,
      }));
      assert.equal(detail.body.task_checkpoint.reason, "provider_interrupted");
      assert.equal(detail.body.session.status, "waiting_human");
      assert.equal(detail.body.conversation_actions.length, 2);
      assert.equal(detail.body.conversation_actions.find((action: Record<string, any>) => action.tool_name === "tool_search")?.status, "succeeded");
      assert.equal(detail.body.conversation_actions.find((action: Record<string, any>) => action.tool_name === "system_host_info")?.status, "succeeded");
    } finally {
      socket.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket publishes blocked when the completion contract needs user action", async () => {
  resetTestRoot();
  const sessionId = createSession({ initial_message: "blocked fixture" }).session_id;
  const server = http.createServer();
  const hub = new ConversationWebSocketHub({
    security: { allowDevelopmentIdentity: true },
    turnHandler: async (input) => {
      await input.onDelta("The plan is prepared but needs approval.");
      return {
        session: getSession(sessionId)!,
        assistantMessage: {
          message_id: "blocked-assistant",
          session_id: sessionId,
          role: "orchestrator",
          kind: "text",
          content: {
            text: "The plan is prepared but needs approval.",
            completion_contract: {
              status: "blocked",
              reason: "Approve the prepared plan before execution.",
              successful_action_ids: ["plan-action"],
              failed_action_ids: [],
            },
          },
          created_at: new Date().toISOString(), linked_run_id: null, linked_node_run_id: null,
        },
        providerEvidence: {
          response_source: "provider", provider_connection_id: "blocked-fixture", provider: "fixture",
          protocol: "openai-compatible", model: "fixture", requested_model: "fixture", response_model: "fixture",
          usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop",
          continuation_rounds: 0, semantic_repair_rounds: 0, continuation_limit_reached: false,
          context_compacted: false, compaction_count: 0, in_loop_compaction_count: 0,
          context_snapshot_id: null, context_pressure_peak_tokens: 1, active_context_tokens: 1,
          pruned_tool_result_count: 0, repeated_tool_call_limit_reached: false,
          tool_rounds: 1, tool_round_limit_reached: false, action_ids: ["plan-action"],
          memory_context_id: null, active_skills: [],
          completion_contract: {
            status: "blocked",
            reason: "Approve the prepared plan before execution.",
            successful_action_ids: ["plan-action"],
            failed_action_ids: [],
          },
        } satisfies ConversationProviderEvidence,
      };
    },
  });
  hub.attach(server);
  const port = await listen(server);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const terminal = new Promise<Record<string, any>>((resolve, reject) => {
      socket.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, any>;
        if (event.type === "conversation.blocked") resolve(event);
        if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
      });
    });
    socket.send(JSON.stringify({
      type: "conversation.send",
      request_id: "ws-blocked-turn",
      content: "Prepare the plan.",
    }));
    const event = await terminal;
    assert.equal(event.code, "conversation_blocked");
    assert.equal(event.completion_contract.status, "blocked");
    assert.equal(event.assistant_message.message_id, "blocked-assistant");
  } finally {
    socket.close();
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket keeps retry phases visible and stops automatic retries when the Provider circuit opens", async () => {
  resetTestRoot();
  let providerCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerCalls += 1;
    return new Response(JSON.stringify({
      error: { message: "Service temporarily unavailable", type: "api_error" },
    }), { status: 503, headers: { "content-type": "application/json", "retry-after": "0" } });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-retry-glm",
      name: "WebSocket Retry GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "ws-retry-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-retry-glm/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Provide a detailed technical analysis of the current task",
      provider_connection_id: "ws-retry-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const events: Array<Record<string, unknown>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const terminal = new Promise<void>((resolve, reject) => {
        socket.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, unknown>;
          events.push(event);
          if (event.type === "conversation.interrupted") resolve();
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-retry-turn-1",
        resume_latest_user: true,
        provider_connection_id: "ws-retry-glm",
        model: "glm-5.2",
      }));
      await terminal;
      assert.equal(events.some((event) => event.type === "conversation.completed"), false);

      const phases = events
        .filter((event) => event.type === "conversation.phase")
        .map((event) => String(event.phase || ""));
      assert.equal(
        phases.filter((phase) => phase === "retrying").length,
        3,
        JSON.stringify(events.map((event) => ({ type: event.type, phase: event.phase, code: event.code, message: event.message }))),
      );
      assert.deepEqual(phases.slice(0, 4), ["accepted", "understanding", "responding", "retrying"]);
      assert.deepEqual(
        phases.slice(phases.indexOf("retrying")),
        Array.from({ length: 3 }, () => "retrying"),
        "retry phases remain visible until the circuit opens, without empty retries against an unavailable route",
      );
      assert.equal(providerCalls, 3);
      const streamedReply = events
        .filter((event) => event.type === "conversation.delta")
        .map((event) => String(event.delta || ""))
        .join("");
      assert.match(streamedReply, /temporarily unavailable/u);
      assert.match(streamedReply, /all Task state is saved/u);
      assert.equal(streamedReply.includes("HTTP 503"), false);
      assert.equal(streamedReply.includes("api_error"), false);

      const detail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      const replies = (detail.body.messages as Array<Record<string, any>>)
        .filter((message) => message.role === "orchestrator" && message.kind === "text");
      assert.equal(replies.length, 1, JSON.stringify(replies.map((message) => message.content)));
      assert.match(String(replies[0]?.content?.text || ""), /all Task state is saved/u);
    } finally {
      socket.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket returns a download link instead of streaming generated file contents", async () => {
  resetTestRoot();
  let conversationCalls = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    conversationCalls += 1;
    const text = conversationCalls === 1
      ? "好的，我现在开始生成。"
      : '<my-mate-file name="notes-zh.md">\n# 中文内容\n\n完整正文\n</my-mate-file>';
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":30}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-file-glm",
      name: "WebSocket File GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "ws-file-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-file-glm/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Translate an attachment",
      provider_connection_id: "ws-file-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    await postJson(`${baseUrl}/api/sessions/${sessionId}/attachments`, {
      name: "notes-en.md",
      storage_uri: "studio-upload://notes-en.md",
      kind: "context",
      metadata: {
        source: "studio_conversation_upload",
        uploaded_text_content: "# Notes\n\nComplete source.",
      },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    const events: Array<Record<string, any>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const completed = new Promise<void>((resolve, reject) => {
        socket.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          events.push(event);
          if (event.type === "conversation.completed") resolve();
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-file-turn-1",
        content: "请把这个文件翻译成中文，并生成文件给我。",
        provider_connection_id: "ws-file-glm",
        model: "glm-5.2",
      }));
      await completed;
      const deltas = events
        .filter((event) => event.type === "conversation.delta")
        .map((event) => String(event.delta || ""));
      assert.equal(deltas.length, 1);
      assert.match(deltas[0] || "", /download/i);
      assert.doesNotMatch(deltas[0] || "", /\u5b8c\u6574\u6b63\u6587/);
      const completedEvent = events.find((event) => event.type === "conversation.completed");
      assert.equal(completedEvent?.assistant_message?.content?.deliverable_status, "returned");
      const detail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      assert.ok((detail.body.messages as Array<Record<string, any>>).some(
        (message) => message.kind === "artifact_card" && message.content?.name === "notes-zh.md",
      ));
    } finally {
      socket.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket keeps a turn running across disconnect and reattaches to its Session", async () => {
  resetTestRoot();
  let streamStarted = false;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    streamStarted = true;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":8}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Still "}}\n\n',
        ].join("")));
        setTimeout(() => {
          controller.enqueue(encoder.encode([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"running"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
          ].join("")));
          controller.close();
        }, 200);
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-reattach-glm",
      name: "WebSocket reattach GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "ws-reattach-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-reattach-glm/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Run through a network interruption",
      provider_connection_id: "ws-reattach-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const url = `ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`;
    const first = new WebSocket(url);
    let firstCursor = 0;
    await new Promise<void>((resolve, reject) => {
      first.once("open", resolve);
      first.once("error", reject);
    });
    const firstDelta = new Promise<void>((resolve, reject) => {
      first.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        if (event.type === "conversation.delta") {
          firstCursor = Number(event.sequence || 0);
          resolve();
        }
        if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
      });
    });
    first.send(JSON.stringify({
      type: "conversation.send",
      request_id: "ws-reattach-turn-1",
      resume_latest_user: true,
      provider_connection_id: "ws-reattach-glm",
      model: "glm-5.2",
    }));
    await firstDelta;
    first.close(1000, "Simulated client network loss");
    await new Promise<void>((resolve) => first.once("close", () => resolve()));

    const second = new WebSocket(url);
    const events: Array<Record<string, any>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        second.once("open", resolve);
        second.once("error", reject);
      });
      const completed = new Promise<void>((resolve, reject) => {
        second.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          events.push(event);
          if (event.type === "conversation.completed") resolve();
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      assert.ok(firstCursor > 0);
      second.send(JSON.stringify({ type: "conversation.attach", after_sequence: firstCursor }));
      await completed;
      assert.equal(streamStarted, true);
      assert.equal(events.some((event) => event.type === "conversation.active"), true);
      assert.equal(events.some((event) => event.type === "conversation.replay"), true);
      assert.equal(events.filter((event) => typeof event.sequence === "number").every((event) => Number(event.sequence) > firstCursor), true);
      const completedEvent = events.find((event) => event.type === "conversation.completed");
      assert.equal(completedEvent?.assistant_message?.content?.text, "Still running");
      const detail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      assert.equal(detail.body.task_checkpoint?.status, "completed");
      assert.notEqual(detail.body.task_checkpoint?.reason, "client_disconnected");
    } finally {
      second.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket reattaches a pending recovery Desktop capability after the event cursor advanced", async () => {
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const sessionId = createSession({ initial_message: "ws-recovery-desktop-capability" }).session_id;
  const pending = hub.requestDesktopCapability({
    session_id: sessionId,
    action_id: "recovery-workspace-action",
    type: "workspace.authorize",
    capability_id: "workspace_run_command",
    executor: "worker",
    risk_level: "T2",
    arguments: { command: "npm", args: ["test"] },
    workspace_access: "sandbox-write",
    workspace_scope: "session",
  }, "recovery:checkpoint-1");
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  try {
    const desktopAction = new Promise<Record<string, any>>((resolve, reject) => {
      socket.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, any>;
        if (event.type !== "conversation.desktop_action") return;
        socket.send(JSON.stringify({
          type: "conversation.desktop_result",
          capability_request_id: event.capability_request_id,
          action_id: event.action_id,
        }));
        resolve(event);
      });
      socket.once("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    // The persisted action is sequence 1. Attaching after it verifies that the
    // live waiter, not event replay, restores the Desktop authorization flow.
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: 1 }));
    const event = await desktopAction;
    assert.equal(event.request_id, "recovery:checkpoint-1");
    assert.equal(event.action_id, "recovery-workspace-action");
    await pending;
  } finally {
    socket.close();
    hub.close();
    await close(server);
  }
});

test("Desktop approval history is inert while attach restores only the live request", async () => {
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
  hub.attach(server);
  const port = await listen(server);
  const sessionId = createSession({ initial_message: "Desktop approval replay" }).session_id;
  appendConversationEvent({ workspaceId: "default", sessionId, type: "conversation.desktop_action",
    payload: { type: "conversation.desktop_action", session_id: sessionId, capability_request_id: "expired-request", action_id: "expired-action" } });
  const controller = new AbortController();
  const waiting = hub.requestDesktopCapability({ session_id: sessionId, action_id: "live-action", type: "workspace.authorize",
    capability_id: "spreadsheet_create", executor: "worker", risk_level: "T2", workspace_access: "sandbox-write" }, "live-request", controller.signal);
  const settled = waiting.catch(() => undefined);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  try {
    const approvals: Array<Record<string, any>> = [];
    const live = new Promise<void>((resolve, reject) => {
      socket.on("message", data => {
        const event = JSON.parse(data.toString());
        if (event.type !== "conversation.desktop_action") return;
        approvals.push(event);
        if (event.sequence === undefined) resolve();
      });
      socket.once("error", reject);
    });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0 }));
    await live;
    assert.deepEqual(approvals.filter(event => event.replayed !== true).map(event => event.action_id), ["live-action"]);
    assert.deepEqual(approvals.filter(event => event.replayed === true).map(event => event.sequence), [1, 2]);
  } finally {
    controller.abort(new Error("Test complete"));
    await settled;
    socket.close(); hub.close(); await close(server);
  }
});

for (const readiness of ["browser", "desktop", "desktop-unavailable"]) test(`Desktop delivery readiness=${readiness} preserves the child's Action boundary`, async () => {
  const desktopAvailable = readiness !== "browser";
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn,
    desktopCapabilityDeliveryTimeoutMs: 30, desktopCapabilityTimeoutMs: 2_000 });
  hub.attach(server);
  const port = await listen(server);
  const parent = createSession({ initial_message: "Parent PDF task" });
  const child = createSession({ initial_message: "Child PDF step" });
  const action = markConversationActionPendingApproval(createConversationAction({ workspaceId: "default", sessionId: child.session_id,
    toolCallId: "child-pdf", toolName: "pdf_create", arguments: {}, riskLevel: "T2", executor: "runtime-worker" }));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${parent.session_id}/conversation`);
  try {
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    const attached = new Promise<void>(resolve => socket.on("message", data => {
      const event = JSON.parse(data.toString());
      if (event.type === "conversation.receipt" && event.request_id === "readiness-boundary") resolve();
    }));
    socket.send(JSON.stringify({ type: "conversation.attach", desktop_available: desktopAvailable }));
    socket.send(JSON.stringify({ type: "conversation.status", request_id: "readiness-boundary" }));
    await attached;
    const delivery = new Promise<Record<string, any>>(resolve => socket.on("message", data => {
      const event = JSON.parse(data.toString());
      if (event.type === "conversation.desktop_action") resolve(event);
    }));
    const pending = hub.requestDesktopCapability({ session_id: child.session_id, notification_session_id: parent.session_id,
      workspace_session_id: parent.session_id, action_id: action.action_id, type: "workspace.authorize", capability_id: "pdf_create" });
    const settled = pending.then(() => null, error => error);
    const event = await delivery;
    assert.equal(event.session_id, parent.session_id);
    assert.equal(event.action_session_id, child.session_id);
    assert.equal(event.workspace_session_id, parent.session_id);
    if (readiness === "desktop-unavailable") {
      socket.send(JSON.stringify({ type: "conversation.desktop_unavailable", capability_request_id: event.capability_request_id, action_id: action.action_id }));
      assert.equal((await settled)?.code, "desktop_approval_unavailable");
      assert.equal(getConversationAction(child.session_id, action.action_id)?.error_code, "desktop_approval_unavailable");
      assert.equal(getConversationAction(parent.session_id, action.action_id), null);
      assert.equal(getConversationAction(child.session_id, action.action_id)?.result?.desktop_attested, undefined);
    } else if (desktopAvailable) {
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(getConversationAction(child.session_id, action.action_id)?.status, "pending_approval", "readiness is not authorization");
      markConversationActionApproved(action);
      assert.equal(await settled, null);
    } else {
      assert.equal((await settled)?.code, "desktop_client_required");
      assert.equal(getConversationAction(child.session_id, action.action_id)?.error_code, "desktop_client_required");
      assert.equal(getConversationAction(parent.session_id, action.action_id), null);
      assert.equal(getConversationAction(child.session_id, action.action_id)?.result?.desktop_attested, undefined);
    }
  } finally { socket.close(); hub.close(); await close(server); }
});

test("conversation WebSocket notifies the parent Task while attesting a child action", async () => {
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const parentSessionId = createSession({ initial_message: "parent task" }).session_id;
  const childSessionId = "ws-child-agent";
  const action = markConversationActionPendingApproval(createConversationAction({
    workspaceId: "default",
    sessionId: childSessionId,
    toolCallId: "child-browser-call",
    toolName: "browser_navigate",
    arguments: { url: "https://example.test" },
    riskLevel: "T1",
    executor: "browser",
  }));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${parentSessionId}/conversation`);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const desktopAction = new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.on("message", (data) => {
        const candidate = JSON.parse(data.toString()) as Record<string, unknown>;
        if (candidate.type === "conversation.desktop_action") resolve(candidate);
      });
      socket.once("error", reject);
    });
    const pending = hub.requestDesktopCapability({
      session_id: childSessionId,
      notification_session_id: parentSessionId,
      action_id: action.action_id,
      type: "capability.execute",
      capability_id: "browser_navigate",
      executor: "browser",
      risk_level: "T1",
      arguments: action.arguments,
    }, "dag-child-browser");
    const event = await desktopAction;
    assert.equal(event.session_id, parentSessionId);
    assert.equal(event.action_session_id, childSessionId);
    assert.equal(event.action_id, action.action_id);
    markConversationActionApproved(action);
    await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("child action attestation did not resolve")), 2_000)),
    ]);
  } finally {
    socket.close();
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket resumes from persisted Desktop attestation without a renderer ack", async () => {
  resetTestRoot();
  const app = createApp();
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  const sessionId = "ws-persisted-desktop-attestation";
  const action = markConversationActionPendingApproval(createConversationAction({
    workspaceId: "default",
    sessionId,
    toolCallId: "persisted-approval-call",
    toolName: "workspace_run_command",
    arguments: { command: "npm", args: ["test"], network: "public" },
    riskLevel: "T2",
    executor: "runtime-worker",
  }), {
    type: "capability.approve",
    capability_id: "workspace_run_command",
    executor: "worker",
    risk_level: "T2",
    arguments: { command: "npm", args: ["test"], network: "public" },
  });
  try {
    const waiting = hub.requestDesktopCapability({
      session_id: sessionId,
      action_id: action.action_id,
      type: "capability.approve",
      capability_id: "workspace_run_command",
      executor: "worker",
      risk_level: "T2",
      arguments: action.arguments,
    }, "persisted-attestation-checkpoint");
    setTimeout(() => markConversationActionApproved(action), 25);
    await Promise.race([
      waiting,
      new Promise((_, reject) => setTimeout(() => reject(new Error("persisted Desktop attestation did not resume the waiter")), 2_000)),
    ]);
  } finally {
    hub.close();
  }
});

test("background Main handoff reattaches its persisted stream and Stop targets the owning lease", async () => {
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  let executions = 0;
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity,
    turnHandler: async () => { executions += 1; throw new Error("Reattachment must not start another turn."); } });
  hub.attach(server);
  const port = await listen(server);
  const session = createSession({ initial_message: "background Main handoff" });
  const requestId = "dag-delivery:test:1";
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId: session.session_id,
    ownerId: "background-main-test", requestId });
  assert.ok(lease);
  const publish = (payload: Record<string, unknown>, idempotencyKey?: string) => appendConversationEvent({
    workspaceId: "default", sessionId: session.session_id, type: String(payload.type),
    payload: { ...payload, request_id: requestId, session_id: session.session_id }, idempotencyKey });
  publish({ type: "conversation.active", partial_text: "", model: "main-pro" }, `conversation.active:${lease.lease_id}`);
  publish({ type: "conversation.tool", action_id: "children", tool_name: "dag_status", status: "running" });
  publish({ type: "conversation.tool", action_id: "children", status: "completed", summary: "Read child replies" });
  for (let index = 0; index < 1_005; index += 1) publish({ type: "conversation.delta", delta: "x" });
  const cursor = publish({ type: "conversation.phase", phase: "responding", summary: "Main is integrating" }).sequence;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${session.session_id}/conversation`);
  const events: Array<Record<string, any>> = [];
  const next = (type: string) => new Promise<Record<string, any>>((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off("message", listener); reject(new Error(`Missing ${type}`)); }, 4_000);
    const listener = (data: WebSocket.RawData) => {
      const event = JSON.parse(data.toString());
      events.push(event);
      if (event.type !== type) return;
      clearTimeout(timeout);
      socket.off("message", listener);
      resolve(event);
    };
    socket.on("message", listener);
  });
  try {
    const connected = next("conversation.connected");
    assert.equal((await connected).active, true);
    const snapshot = next("conversation.active");
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: cursor }));
    const active = await snapshot;
    assert.equal(active.partial_text, "x".repeat(1_005));
    assert.equal(active.request_id, requestId);
    assert.equal(active.model, "main-pro");
    assert.equal(active.phase.summary, "Main is integrating");
    assert.equal(active.tool_progress.length, 1);
    assert.equal(active.tool_progress[0].status, "completed");
    assert.equal(active.tool_progress[0].tool_name, "dag_status");
    const interrupted = next("conversation.interrupt_requested");
    socket.send(JSON.stringify({ type: "conversation.interrupt", request_id: requestId }));
    await interrupted;
    assert.ok(getConversationTurnLease("default", session.session_id)?.cancel_requested_at);
    const terminal = publish({ type: "conversation.completed", assistant_message: { content: { text: "One Main reply" } } });
    const completed = next("conversation.completed");
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: terminal.sequence }));
    assert.equal((await completed).assistant_message.content.text, "One Main reply");
    releaseConversationTurnLease(lease);
    const idle = next("conversation.idle");
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: terminal.sequence }));
    await idle;
    assert.equal(executions, 0);
    assert.ok(!events.some(event => event.type === "conversation.error"));
  } finally {
    socket.close();
    releaseConversationTurnLease(lease);
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket replay exposes pagination until more than 1000 events are caught up", async () => {
  resetTestRoot();
  const app = createApp();
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const sessionId = createSession({ initial_message: "ws-replay-pagination" }).session_id;
  for (let index = 1; index <= 1_005; index += 1) {
    appendConversationEvent({
      workspaceId: "default",
      sessionId,
      type: "conversation.delta",
      payload: { type: "conversation.delta", session_id: sessionId, request_id: "history", delta: String(index) },
    });
  }
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
  const events: Array<Record<string, any>> = [];
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const firstPage = new Promise<Record<string, any>>((resolve) => {
      const listener = (data: WebSocket.RawData) => {
        const event = JSON.parse(data.toString()) as Record<string, any>;
        events.push(event);
        if (event.type === "conversation.replay") {
          socket.off("message", listener);
          resolve(event);
        }
      };
      socket.on("message", listener);
    });
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0 }));
    const first = await firstPage;
    assert.equal(first.has_more, true);
    assert.equal(first.next_after_sequence, 1_000);
    assert.equal(first.latest_sequence, 1_005);
    assert.equal(first.sequence_gap, null);
    assert.equal(events.filter((event) => typeof event.sequence === "number").length, 1_000);

    const secondPage = new Promise<Record<string, any>>((resolve) => {
      const listener = (data: WebSocket.RawData) => {
        const event = JSON.parse(data.toString()) as Record<string, any>;
        events.push(event);
        if (event.type === "conversation.replay") {
          socket.off("message", listener);
          resolve(event);
        }
      };
      socket.on("message", listener);
    });
    socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: first.next_after_sequence }));
    const second = await secondPage;
    assert.equal(second.has_more, false);
    assert.equal(second.next_after_sequence, 1_005);
    assert.equal(second.sequence_gap, null);
    assert.deepEqual(
      events.filter((event) => typeof event.sequence === "number").slice(-5).map((event) => event.sequence),
      [1_001, 1_002, 1_003, 1_004, 1_005],
    );
  } finally {
    socket.close();
    hub.close();
    await close(server);
  }
});

test("conversation WebSocket stop saves a resumable checkpoint and later continues the same task", async () => {
  resetTestRoot();
  let holdFirstResponse = true;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (holdFirstResponse) {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(Object.assign(new Error("Task stopped by the user."), { name: "AbortError" }));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    }
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":8}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Continued from the saved checkpoint."}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const app = createApp({
    doctor: { fetchImpl: withSyntheticProviderToolProbe(providerFetch) },
    conversation: { fetchImpl: providerFetch },
  });
  const server = http.createServer(app);
  const hub = new ConversationWebSocketHub({
    security: app.locals.conversationSecurity,
    turnHandler: app.locals.streamConversationTurn,
  });
  hub.attach(server);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await postJson(`${baseUrl}/api/registry/provider-connections`, {
      connection_id: "ws-stop-glm",
      name: "WebSocket Stop GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://provider.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "ws-stop-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${baseUrl}/api/registry/provider-connections/ws-stop-glm/test`, {});
    const created = await postJson(`${baseUrl}/api/sessions`, {
      initial_message: "Prepare the complete deliverable, but stop when I ask.",
      provider_connection_id: "ws-stop-glm",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/conversation`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });

      const interrupted = new Promise<Array<Record<string, any>>>((resolve, reject) => {
        const events: Array<Record<string, any>> = [];
        let stopSent = false;
        socket.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          events.push(event);
          if (event.type === "conversation.phase" && event.phase === "responding" && !stopSent) {
            stopSent = true;
            socket.send(JSON.stringify({ type: "conversation.interrupt", request_id: "ws-stop-turn-1" }));
          }
          if (event.type === "conversation.interrupted") resolve(events);
          if (event.type === "conversation.error") reject(new Error(String(event.message || "failed")));
        });
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-stop-turn-1",
        resume_latest_user: true,
        provider_connection_id: "ws-stop-glm",
        model: "glm-5.2",
      }));
      const stopEvents = await Promise.race([
        interrupted,
        new Promise<Array<Record<string, any>>>((_resolve, reject) => setTimeout(() => reject(new Error("Conversation stop did not settle.")), 8_000)),
      ]);
      assert.ok(stopEvents.some((event) => event.type === "conversation.phase" && event.phase === "interrupting"));
      assert.ok(stopEvents.some((event) => event.type === "conversation.interrupted" && event.code === "conversation_interrupted"));

      const pausedDetail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      assert.equal(pausedDetail.body.session.status, "waiting_human");
      assert.equal(pausedDetail.body.task_checkpoint.status, "resumable");
      assert.equal(pausedDetail.body.task_checkpoint.reason, "manual_interrupt");
      assert.equal(pausedDetail.body.task_checkpoint.auto_resume_eligible, false);
      assert.match(String(pausedDetail.body.task_checkpoint.next_action || ""), /Continue from the saved task state/u);
      assert.equal(
        (pausedDetail.body.messages as Array<Record<string, unknown>>).some((message) => message.role === "user"),
        true,
        "the user instruction is retained for resumption",
      );

      holdFirstResponse = false;
      const completed = new Promise<void>((resolve, reject) => {
        const listener = (data: WebSocket.RawData) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          if (event.request_id !== "ws-stop-turn-2") return;
          if (event.type === "conversation.completed") {
            socket.off("message", listener);
            resolve();
          }
          if (event.type === "conversation.error") {
            socket.off("message", listener);
            reject(new Error(String(event.message || "failed")));
          }
        };
        socket.on("message", listener);
      });
      socket.send(JSON.stringify({
        type: "conversation.send",
        request_id: "ws-stop-turn-2",
        resume_latest_user: true,
        provider_connection_id: "ws-stop-glm",
        model: "glm-5.2",
      }));
      await completed;
      const resumedDetail = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
      assert.equal(resumedDetail.body.task_checkpoint.status, "completed");
      assert.equal(
        (resumedDetail.body.messages as Array<Record<string, any>>).some((message) =>
          message.role === "orchestrator" && String((message.content as Record<string, unknown>)?.text || "").includes("Continued from the saved checkpoint."),
        ),
        true,
      );
    } finally {
      socket.close();
    }
  } finally {
    hub.close();
    await close(server);
  }
});
