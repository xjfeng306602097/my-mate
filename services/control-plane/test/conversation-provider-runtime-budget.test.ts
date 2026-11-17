import assert from "node:assert/strict";
import test from "node:test";

import { resetTestRoot } from "./helpers.js";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { createAgentRuntimeBudget, runtimeBudgetFinalizationPrompt } from "../src/agent-runtime-budget.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runtimeFinalizationToolAllowed } from "../src/agent-runtime-budget.js";
import { listConversationActions } from "../src/conversation-action-store.js";

const MODEL = "deepseek-v4-pro";

function setup(id: string) {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: id, name: id, agent_runtime: "codex", provider: "deepseek", protocol: "openai-compatible",
    base_url: "https://runtime-budget.example", models: [MODEL], default_model: MODEL,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "rb-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "t", duration_ms: 1, model: MODEL });
  return createSession({ initial_message: "Research and report.", provider_connection_id: connection.connection_id, model: MODEL });
}

const toolCall = (n: number) => ({ id: `call-${n}`, type: "function", function: { name: "workspace_apply_operations", arguments: '{"operations":[]}' } });
const toolMessage = (n: number) => ({ model: MODEL, choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall(n)] }, finish_reason: "tool_calls" }] });
const finalMessage = (text: string) => ({ model: MODEL, choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] });
const offeredNames = (body: Record<string, unknown>): string[] =>
  ((body.tools || []) as Array<{ function: { name: string } }>).map(tool => tool.function.name);
const executor = (after?: () => void) => async ({ call }: { call: { id: string; name: string } }) => {
  after?.();
  return { tool_call_id: call.id, tool_name: call.name, action_id: `a-${call.id}`, is_error: false, content: { ok: true, text: "x" } };
};

test("the soft deadline still permits a real authorized downloadable file, while closing research and development", async () => {
  const session = setup("rb-delivery");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 120 });
  budget.softDeadlineAtMs = Date.now() - 1;
  const bodies: Array<Record<string, unknown>> = [];
  const reply = await generateProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), runtimeBudget: budget,
    allowedToolNames: ["web_fetch", "workspace_apply_operations", "text_file_create"],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)); bodies.push(body);
      assert.ok(offeredNames(body).every(runtimeFinalizationToolAllowed));
      assert.equal(offeredNames(body).includes("web_fetch"), false);
      assert.equal(offeredNames(body).includes("workspace_apply_operations"), false);
      assert.equal(offeredNames(body).includes("pdf_create"), false, "a delivery phase cannot grant a new tool");
      if (bodies.length === 1) {
        assert.ok(offeredNames(body).includes("text_file_create"));
        return Response.json({ model: MODEL, choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
          tool_calls: [{ id: "deliver", type: "function", function: { name: "text_file_create",
            arguments: JSON.stringify({ idempotency_key: "runtime-delivery", output_name: "verified-notes.md", content: "# Verified findings\nThe collected evidence is retained.\n" }) } }] } }] });
      }
      return Response.json(finalMessage("The saved report is ready."));
    },
  });
  assert.equal(bodies.length, 2);
  assert.equal(reply.evidence.tool_rounds, 1);
  const action = listConversationActions(session.session_id).find(action => action.tool_name === "text_file_create")!;
  assert.equal(action.status, "succeeded");
  assert.ok(JSON.stringify(action.result).includes("download_url"));
});

test("countdown is appended to request history after each tool round and never to the system prompt", async () => {
  const session = setup("rb-countdown");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 1_800 });
  const bodies: Array<Record<string, unknown>> = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), allowedToolNames: ["workspace_apply_operations"],
    runtimeBudget: budget,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      round += 1;
      return Response.json(round === 1 ? toolMessage(1) : finalMessage("done"));
    },
    toolExecutor: executor() as never,
  });
  assert.equal(reply.text, "done");
  const flat = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; content?: unknown }>);
  const countdown = (body: Record<string, unknown>) => flat(body).filter((m) => m.role === "user" && String(m.content).startsWith("Runtime budget:"));
  assert.equal(countdown(bodies[0]!).length, 0, "no countdown before the first tool round");
  assert.equal(countdown(bodies[1]!).length, 1);
  assert.match(String(countdown(bodies[1]!)[0]!.content), /Runtime budget: 0:0\d used of 30:00; (?:30:00|29:5\d) remaining\. Soft deadline at 22:30/u);
  for (const body of bodies) assert.doesNotMatch(String(flat(body)[0]!.content), /Runtime budget/u);
  assert.equal(bodies[1]!.thinking, undefined, "normal rounds keep thinking enabled");
});

test("soft deadline between rounds removes tools, adds the finalization prompt and disables DeepSeek thinking", async () => {
  const session = setup("rb-soft-between");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 1_800 });
  const phases: unknown[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), allowedToolNames: ["workspace_apply_operations"],
    runtimeBudget: budget,
    onRuntimePhase: (event) => { phases.push(event); },
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      round += 1;
      return Response.json(round === 1 ? toolMessage(1) : finalMessage("Delivered with gaps."));
    },
    toolExecutor: executor(() => { budget.softDeadlineAtMs = Date.now() - 1; }) as never,
  });
  assert.equal(reply.text, "Delivered with gaps.");
  assert.equal(bodies.length, 2);
  assert.ok(Array.isArray(bodies[0]!.tools) && (bodies[0]!.tools as unknown[]).length > 0);
  assert.ok(offeredNames(bodies[1]!).every(runtimeFinalizationToolAllowed), "only delivery and result reads remain after the soft deadline");
  assert.equal(offeredNames(bodies[1]!).includes("workspace_apply_operations"), false);
  assert.ok(String((bodies[1]!.messages as Array<{ content: string }>)[0]!.content).includes(runtimeBudgetFinalizationPrompt()));
  assert.deepEqual(bodies[1]!.thinking, { type: "disabled" });
  assert.equal(bodies[0]!.thinking, undefined);
  assert.equal(phases.length, 1);
  assert.deepEqual({ ...(phases[0] as object), remaining_seconds: 0 }, { phase: "finalizing", reason: "runtime_soft_deadline", trigger: "between_rounds", remaining_seconds: 0 });
});

test("a 4xx on the thinking-disabled finalization request is retried once without the thinking parameter", async () => {
  const session = setup("rb-thinking-retry");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 1_800 });
  const bodies: Array<Record<string, unknown>> = [];
  let round = 0;
  const reply = await generateProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), allowedToolNames: ["workspace_apply_operations"],
    runtimeBudget: budget,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.thinking) return Response.json({ error: { message: "unknown parameter: thinking" } }, { status: 400 });
      round += 1;
      return Response.json(round === 1 ? toolMessage(1) : finalMessage("Delivered without the switch."));
    },
    toolExecutor: executor(() => { budget.softDeadlineAtMs = Date.now() - 1; }) as never,
  });
  assert.equal(reply.text, "Delivered without the switch.");
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[1]!.thinking, { type: "disabled" });
  assert.equal(bodies[2]!.thinking, undefined);
  assert.ok(offeredNames(bodies[2]!).every(runtimeFinalizationToolAllowed));
});

function sse(lines: unknown[]): string {
  return lines.map((line) => `data: ${typeof line === "string" ? line : JSON.stringify(line)}\n\n`).join("");
}

test("a reasoning-only generation past the soft deadline is aborted and re-issued as the finalization round", async () => {
  const session = setup("rb-inflight");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 1_800 });
  budget.softDeadlineAtMs = Date.now() + 120;
  const bodies: Array<Record<string, unknown>> = [];
  const phases: Array<{ trigger: string }> = [];
  const texts: string[] = [];
  const reply = await streamProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), allowedToolNames: ["workspace_apply_operations"],
    runtimeBudget: budget,
    onRuntimePhase: (event) => { phases.push(event); },
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sse([{ model: MODEL, choices: [{ delta: { reasoning_content: "thinking hard..." } }] }])));
            init?.signal?.addEventListener("abort", () => { try { controller.error(init.signal!.reason); } catch { /* closed */ } }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(sse([
        { model: MODEL, choices: [{ delta: { content: "Final from evidence." } }] },
        { model: MODEL, choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } },
        "[DONE]",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    onDelta: (text) => { texts.push(text); },
  });
  assert.equal(reply.text, "Final from evidence.");
  assert.equal(bodies.length, 2);
  assert.ok(Array.isArray(bodies[0]!.tools));
  assert.equal(bodies[0]!.thinking, undefined);
  assert.ok(offeredNames(bodies[1]!).every(runtimeFinalizationToolAllowed));
  assert.deepEqual(bodies[1]!.thinking, { type: "disabled" });
  assert.deepEqual(phases.map((phase) => phase.trigger), ["in_flight_reasoning"]);
  assert.equal(texts.join(""), "Final from evidence.");
});

test("a generation already streaming message text is not aborted at the soft deadline", async () => {
  const session = setup("rb-inflight-text");
  const budget = createAgentRuntimeBudget({ budgetSeconds: 1_800 });
  budget.softDeadlineAtMs = Date.now() + 60;
  let calls = 0;
  const reply = await streamProviderConversationReply({
    session, messages: listSessionMessages(session.session_id), allowedToolNames: ["workspace_apply_operations"],
    runtimeBudget: budget,
    fetchImpl: async () => {
      calls += 1;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(sse([{ model: MODEL, choices: [{ delta: { content: "Streaming " } }] }])));
          await new Promise((resolve) => setTimeout(resolve, 200));
          controller.enqueue(encoder.encode(sse([
            { model: MODEL, choices: [{ delta: { content: "to completion." } }] },
            { model: MODEL, choices: [{ delta: {}, finish_reason: "stop" }] },
            "[DONE]",
          ])));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    onDelta: () => {},
  });
  assert.equal(calls, 1);
  assert.equal(reply.text, "Streaming to completion.");
});
