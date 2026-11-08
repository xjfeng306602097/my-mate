import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { resetTestRoot, startTestServer, postJson } from "./helpers.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { listSessionAttachments, saveSessionAttachment } from "../src/session-attachment-store.js";
import { createConversationAction, getConversationAction } from "../src/conversation-action-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { generateProviderConversationReply, streamProviderConversationReply, compactToolResultContent, type ProviderConversationMessage } from "../src/conversation-provider.js";
import { estimateProviderImageTokens, IMAGE_INPUT_TOKENS_ESTIMATED, prepareProviderImageInput, storeToolImageEvidence, validateToolImage } from "../src/conversation-image-evidence.js";
import type { ProviderConnectionRecord } from "../src/types.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const SHA = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
const MODEL = "vision-fixture";

function connection(protocol: ProviderConnectionRecord["protocol"], metadata: Record<string, unknown> = {}) {
  const record = upsertProviderConnection({ connection_id: "vision", name: "Vision fixture", agent_runtime: "codex", provider: "custom",
    protocol, base_url: "https://vision.invalid", models: [MODEL], default_model: MODEL, api_key: "test-only", credential_source: "managed", status: "active", metadata });
  recordProviderConnectionVerification(record.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: MODEL });
  return record;
}

function history(evidence: Record<string, unknown>[]): ProviderConversationMessage[] {
  return [{ role: "tool_results", results: [{ tool_call_id: "shot", tool_name: "browser_screenshot", action_id: "shot-action", is_error: false, content: { ok: true, image_evidence: evidence } }] }];
}

test("image evidence validates bytes, isolates sessions, deduplicates refs and stays out of history text", () => {
  resetTestRoot();
  const provider = connection("openai-compatible");
  const owner = createSession({ initial_message: "fixture" });
  const foreign = createSession({ initial_message: "another fixture" });
  assert.throws(() => validateToolImage(Buffer.from("not a png").toString("base64"), "image/png"));
  assert.throws(() => validateToolImage(PNG, "image/jpeg"));
  assert.throws(() => validateToolImage("A".repeat(12 * 1024 * 1024), "image/png"));
  assert.throws(() => storeToolImageEvidence({ sessionId: owner.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture", expectedSha256: "wrong" }));
  const ref = storeToolImageEvidence({ sessionId: owner.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture" });
  const duplicate = storeToolImageEvidence({ sessionId: owner.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture" });
  const messages = history([ref, duplicate]);
  const before = JSON.stringify(messages);
  assert.equal(estimateProviderImageTokens(owner.session_id, messages), IMAGE_INPUT_TOKENS_ESTIMATED);
  const imageInput = prepareProviderImageInput({ sessionId: owner.session_id, history: messages, connection: provider, model: MODEL });
  assert.equal(imageInput.filter(block => block.type === "image_url").length, 1);
  assert.equal(JSON.stringify(messages), before);
  assert.equal(before.includes(PNG), false);
  assert.deepEqual(prepareProviderImageInput({ sessionId: foreign.session_id, history: messages, connection: provider, model: MODEL }), []);
  const compacted = compactToolResultContent({ image_evidence: [ref], text: "large".repeat(20_000) }, "mcp_fixture_snapshot");
  assert.ok(Array.isArray(compacted.image_evidence));
  assert.equal(estimateProviderImageTokens(owner.session_id, history(compacted.image_evidence as Record<string, unknown>[])), IMAGE_INPUT_TOKENS_ESTIMATED);
  const stored = listSessionAttachments(owner.session_id)[0]!;
  saveSessionAttachment({ ...stored, metadata: { ...stored.metadata, generated_binary_content_base64: PNG.slice(0, -4) + "AAAA" } });
  assert.throws(() => prepareProviderImageInput({ sessionId: owner.session_id, history: history([ref]), connection: provider, model: MODEL }), /integrity/);
});

test("Desktop screenshot upload becomes a session artifact before the action is persisted", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "screenshot" });
  const action = createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "shot",
    toolName: "browser_screenshot", executor: "browser", riskLevel: "T1", arguments: { browser_session_id: "browser-fixture" } });
  const server = await startTestServer({ desktopBridgeToken: "image-test-token" });
  const url = `${server.baseUrl}/api/internal/desktop/sessions/${session.session_id}/conversation-actions/${action.action_id}/result`;
  const body = { status: "succeeded", capability_id: "browser_screenshot", result: { mime_type: "image/png", size_bytes: Buffer.from(PNG, "base64").length, sha256: SHA }, screenshot_image: { data: PNG } };
  try {
    assert.equal((await postJson(url, body)).status, 401);
    assert.equal((await postJson(url, { ...body, screenshot_image: { data: "bad" } }, { authorization: "Bearer image-test-token" })).status, 400);
    assert.equal(listSessionAttachments(session.session_id).length, 0);
    assert.equal((await postJson(url, body, { authorization: "Bearer image-test-token" })).status, 200);
    const persisted = getConversationAction(session.session_id, action.action_id)!;
    assert.equal(persisted.status, "succeeded");
    assert.equal(JSON.stringify(persisted).includes(PNG), false);
    const refs = persisted.result!.image_evidence as Record<string, unknown>[];
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.model_image_input, "available");
    const artifact = listSessionAttachments(session.session_id)[0]!;
    assert.equal(artifact.metadata.generated_binary_content_base64, PNG);
    const downloaded = await fetch(`${server.baseUrl}${refs[0]!.download_url}`);
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), Buffer.from(PNG, "base64"));
    assert.equal((await postJson(url, body, { authorization: "Bearer image-test-token" })).status, 409);
    assert.equal(listSessionAttachments(session.session_id).length, 1);
  } finally { await server.close(); }
});

function response(protocol: ProviderConnectionRecord["protocol"], stream: boolean, first: boolean): Response {
  const args = { browser_session_id: "browser-fixture" };
  const call = { id: "shot", type: "function", function: { name: "browser_screenshot", arguments: JSON.stringify(args) } };
  if (protocol === "openai-compatible") {
    const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "Screenshot inspected." };
    return stream ? sse([{ model: MODEL, choices: [{ delta: first ? { tool_calls: [{ index: 0, ...call }] } : { content: message.content }, finish_reason: first ? "tool_calls" : "stop" }] }])
      : Response.json({ model: MODEL, choices: [{ message, finish_reason: first ? "tool_calls" : "stop" }] });
  }
  if (protocol === "openai-responses") {
    const body = { model: MODEL, status: "completed", output: first ? [{ type: "function_call", call_id: "shot", name: "browser_screenshot", arguments: JSON.stringify(args) }]
      : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Screenshot inspected." }] }] };
    return stream ? sse([{ type: "response.completed", response: body }]) : Response.json(body);
  }
  const content = first ? [{ type: "tool_use", id: "shot", name: "browser_screenshot", input: args }] : [{ type: "text", text: "Screenshot inspected." }];
  return stream ? sse([{ type: "message_start", message: { model: MODEL } }, { type: "content_block_start", index: 0, content_block: content[0] },
    ...(!first ? [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Screenshot inspected." } }] : []),
    { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" } }])
    : Response.json({ model: MODEL, content, stop_reason: first ? "tool_use" : "end_turn" });
}
function sse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

for (const protocol of ["openai-compatible", "openai-responses", "anthropic-messages"] as const) {
  for (const stream of [false, true]) test(`${protocol} ${stream ? "stream" : "generate"} sends the screenshot bytes on the next model round`, async () => {
    resetTestRoot();
    const provider = connection(protocol);
    const session = createSession({ initial_message: "Inspect the browser screenshot.", provider_connection_id: provider.connection_id, model: MODEL });
    let calls = 0;
    const input = { session, messages: listSessionMessages(session.session_id), allowedToolNames: ["browser_screenshot"], maxToolRounds: 2,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, MODEL);
        calls += 1;
        const messages = body.messages || body.input;
        const last = messages.at(-1);
        if (calls === 1) assert.equal(JSON.stringify(messages).includes(PNG), false);
        else {
          assert.equal(last.role, "user");
          const image = last.content.find((block: Record<string, unknown>) => ["image", "image_url", "input_image"].includes(String(block.type)));
          assert.ok(image);
          if (protocol === "anthropic-messages") assert.equal(image.source.data, PNG);
          else if (protocol === "openai-responses") assert.equal(image.image_url, `data:image/png;base64,${PNG}`);
          else assert.equal(image.image_url.url, `data:image/png;base64,${PNG}`);
          assert.equal(last.content.filter((block: Record<string, unknown>) => ["image", "image_url", "input_image"].includes(String(block.type))).length, 1);
          assert.ok(messages.slice(0, -1).some((message: Record<string, unknown>) => message.role === "tool" || message.type === "function_call_output" || Array.isArray(message.content) && message.content.some((block: Record<string, unknown>) => block.type === "tool_result")));
        }
        return response(protocol, stream, calls === 1);
      }) as typeof fetch,
      toolExecutor: async ({ call }: { call: { id: string; name: string } }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: "shot-action", is_error: false,
        content: { ok: true, image_evidence: [storeToolImageEvidence({ sessionId: session.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture" })] } }),
    };
    const reply = stream ? await streamProviderConversationReply({ ...input, onDelta: () => {} }) : await generateProviderConversationReply(input);
    assert.equal(calls, 2);
    assert.match(reply.text, /Screenshot inspected/);
    assert.equal(JSON.stringify(reply).includes(PNG), false);
    assert.equal(reply.evidence.model, MODEL);
  });
}

test("text-only configuration fails explicitly without changing the selected model", () => {
  resetTestRoot();
  const provider = connection("openai-compatible", { model_image_input: { [MODEL]: false } });
  const session = createSession({ initial_message: "fixture" });
  const ref = storeToolImageEvidence({ sessionId: session.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture" });
  assert.throws(() => prepareProviderImageInput({ sessionId: session.session_id, history: history([ref]), connection: provider, model: MODEL }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "conversation_provider_image_input_unsupported" && error.message.includes(MODEL));
});

test("a Provider rejecting images stops with a clear error and preserves the selected route", async () => {
  resetTestRoot();
  const provider = connection("openai-compatible");
  const session = createSession({ initial_message: "Inspect the browser screenshot.", provider_connection_id: provider.connection_id, model: MODEL });
  let calls = 0;
  await assert.rejects(generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), allowedToolNames: ["browser_screenshot"], maxToolRounds: 2,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, MODEL);
      calls += 1;
      return calls === 1 ? response("openai-compatible", false, true) : Response.json({ error: { message: "This model does not support image input." } }, { status: 400 });
    }) as typeof fetch,
    toolExecutor: async ({ call }) => ({ tool_call_id: call.id, tool_name: call.name, action_id: "shot-action", is_error: false,
      content: { ok: true, image_evidence: [storeToolImageEvidence({ sessionId: session.session_id, data: PNG, mimeType: "image/png", source: "mcp", label: "fixture" })] } }),
  }), (error: unknown) => error instanceof Error && "code" in error && error.code === "conversation_provider_image_input_unsupported" && error.message.includes(MODEL));
  assert.equal(calls, 2);
  assert.equal(session.metadata.conversation_model, MODEL);
});

test("a request includes at most the latest four distinct screenshot artifacts", () => {
  resetTestRoot();
  const provider = connection("openai-compatible");
  const session = createSession({ initial_message: "fixture" });
  const refs = Array.from({ length: 6 }, (_, index) => storeToolImageEvidence({ sessionId: session.session_id,
    data: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([index])]).toString("base64"), mimeType: "image/png", source: "mcp", label: `capture ${index}` }));
  const input = prepareProviderImageInput({ sessionId: session.session_id, connection: provider, model: MODEL, history: history(refs) });
  assert.equal(input.filter(block => block.type === "image_url").length, 4);
  assert.equal(JSON.stringify(input).includes(String(refs[0]!.attachment_id)), false);
  assert.equal(JSON.stringify(input).includes(String(refs[5]!.attachment_id)), true);
});
