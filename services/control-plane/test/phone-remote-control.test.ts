import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createApp, type ConversationStreamTurnInput, type ConversationStreamTurnResult } from "../src/app.js";
import type { SessionMessageRecord } from "../src/types.js";
import { ConversationWebSocketHub } from "../src/conversation-websocket.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSessionAttachment } from "../src/session-attachment-store.js";
import { acquireConversationTurnLease, releaseConversationTurnLease, requestConversationTurnCancellation } from "../src/conversation-turn-lease-store.js";
import { createConversationAction, getConversationAction, markConversationActionPendingApproval, saveConversationAction } from "../src/conversation-action-store.js";
import { listAuditEvents } from "../src/audit-store.js";
import { resetTestRoot, TEST_ROOT } from "./helpers.js";
// Load the other package at runtime so Control Plane's TypeScript root remains
// scoped to this service while this test exercises the real Gateway boundary.
const { createApp: createGateway } = await import(new URL("../../api-gateway/src/app.ts", import.meta.url).href);
const { ConversationWebSocketProxy } = await import(new URL("../../api-gateway/src/conversation-websocket-proxy.ts", import.meta.url).href);
const { RemoteAccessHost } = createRequire(import.meta.url)("../../../apps/desktop/src/remote-access-host.cjs");
interface WireEvent { type: string; request_id?: string; replayed?: boolean; }
interface PhoneApproval { action_id: string; desktop_required: boolean; proof: string; expires_at: string; }

const listen = async (server: http.Server) => await new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as import("node:net").AddressInfo).port)));
async function fixture(t: test.TestContext, handler?: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>) {
  resetTestRoot();
  const app = createApp({ desktopBridgeToken: "phone-test-bridge", security: { internalAuthSecret: "phone-test-internal", allowDevelopmentIdentity: false } });
  const cp = http.createServer(app);
  const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: handler || app.locals.streamConversationTurn,
    desktopCapabilityDeliveryTimeoutMs: 75 }); hub.attach(cp);
  const cpPort = await listen(cp);
  const config = { port: 0, bindHost: "127.0.0.1", controlPlaneBaseUrl: `http://127.0.0.1:${cpPort}`, apiKey: "", identities: [], internalAuthSecret: "phone-test-internal", allowDevelopmentIdentity: true, requestTimeoutMs: 30_000 };
  const gateway = http.createServer(createGateway(config)); const proxy = new ConversationWebSocketProxy(config); proxy.attach(gateway);
  const gatewayPort = await listen(gateway);
  const host = new RemoteAccessHost({ storeFile: path.join(TEST_ROOT, `phone-devices-${Date.now()}.json`), port: 0,
    gatewayBaseUrl: `http://127.0.0.1:${gatewayPort}`, controlPlaneBaseUrl: `http://127.0.0.1:${cpPort}`, bridgeToken: "phone-test-bridge",
    assetsRoot: fileURLToPath(new URL("../../../apps/studio/mobile", import.meta.url)) });
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const socket of sockets) socket.terminate(); await host.stop(); proxy.close(); hub.close(); app.locals.shutdown?.(); gateway.closeAllConnections(); cp.closeAllConnections(); await Promise.all([new Promise(resolve => gateway.close(resolve)), new Promise(resolve => cp.close(resolve))]); });
  await host.configure({ enabled: true, publicOrigin: "" });
  const base = host.status().localUrl;
  const paired = await fetch(`${base}/remote/pair`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ code: host.issuePairing().code, name: "E2E phone" }) });
  assert.equal(paired.status, 200); const cookie = paired.headers.get("set-cookie")!.split(";")[0]; const session = await paired.json() as { csrf: string; device: { id: string } };
  const request = async <T = Record<string, unknown>>(route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method: body ? "POST" : "GET", headers: { cookie, origin: base, "content-type": "application/json", "x-csrf-token": session.csrf }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as T };
  };
  const phone = async (id: string) => {
    const socket = new WebSocket(`${base.replace("http:", "ws:")}/remote/api/sessions/${id}/conversation`, ["my-mate-remote", `csrf.${session.csrf}`], { headers: { cookie, origin: base } });
    sockets.push(socket); const events: WireEvent[] = []; socket.on("message", data => events.push(JSON.parse(data.toString()) as WireEvent));
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return { socket, events };
  };
  const download = (route: string) => fetch(`${base}${route}`, { headers: { cookie, origin: base } });
  return { host, request, phone, hub, sockets, gatewayPort, download };
}
async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) { if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 15)); }
}

test("phone and Desktop share a durable turn: disconnect, replay, duplicate request and Stop", { timeout: 25_000 }, async t => {
  let runs = 0;
  let finish: (() => void) | undefined;
  const f = await fixture(t, async input => {
    runs += 1;
    assert.equal(input.providerConnectionId, "pc-selected-provider");
    assert.equal(input.model, "pc-selected-model");
    const userMessage = createSessionMessage({ session_id: input.sessionId, role: "user", kind: "text", content: { text: input.content, turn_request_id: input.turnRequestId } });
    await input.onStarted?.({ userMessage, providerConnectionId: null, model: null, checkpointId: "phone-checkpoint" });
    await input.onDelta("电脑正在执行");
    await new Promise<void>((resolve, reject) => {
      finish = resolve;
      const abort = () => reject(Object.assign(new Error("Stopped from paired phone"), { code: "conversation_interrupted" }));
      if (input.signal?.aborted) abort(); else input.signal?.addEventListener("abort", abort, { once: true });
    });
    const assistantMessage = createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "同一会话已完成", turn_request_id: input.turnRequestId } });
    return { session: getSession(input.sessionId)!, assistantMessage };
  });
  const sessionId = createSession({ title: "PC existing conversation", initial_message: "Existing chat", provider_connection_id: "pc-selected-provider", model: "pc-selected-model" }).session_id;
  const state = await f.request<{ latest_sequence: number; provider_connection_id: string; model: string }>(`/remote/api/sessions/${sessionId}/state`);
  assert.equal(state.status, 200); assert.equal(state.body.provider_connection_id, "pc-selected-provider"); assert.equal(state.body.model, "pc-selected-model");
  const observer = new WebSocket(`ws://127.0.0.1:${f.gatewayPort}/api/sessions/${sessionId}/conversation`); f.sockets.push(observer);
  const desktopEvents: WireEvent[] = []; observer.on("message", data => desktopEvents.push(JSON.parse(data.toString()) as WireEvent));
  await new Promise<void>(resolve => observer.once("open", resolve)); observer.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0 }));
  const first = await f.phone(sessionId);
  const command = { type: "conversation.send", request_id: "phone-original-command", content: "Continue from the phone" };
  first.socket.send(JSON.stringify(command));
  await until(() => desktopEvents.some(event => event.type === "conversation.started"), "PC sees the phone turn");
  first.socket.terminate(); finish!();
  await until(() => desktopEvents.some(event => event.type === "conversation.completed"), "PC completes while phone disconnected");
  const reconnected = await f.phone(sessionId); reconnected.socket.send(JSON.stringify({ type: "conversation.attach", after_sequence: 0 }));
  await until(() => reconnected.events.some(event => event.type === "conversation.completed"), "phone catches up");
  reconnected.socket.send(JSON.stringify(command));
  await until(() => reconnected.events.some(event => event.type === "conversation.completed" && event.replayed), "same request returns its saved receipt");
  assert.equal(runs, 1); assert.equal(listSessionMessages(sessionId).filter(item => item.content.text === command.content).length, 1);
  const history = await f.request<{ items: SessionMessageRecord[] }>(`/remote/api/sessions/${sessionId}/messages`); assert.equal(history.status, 200); assert.ok(history.body.items.some(item => item.content.text === "同一会话已完成"));
  reconnected.socket.send(JSON.stringify({ type: "conversation.send", request_id: "phone-stop-command", content: "Wait for Stop" }));
  await until(() => runs === 2 && reconnected.events.some(event => event.type === "conversation.started" && event.request_id === "phone-stop-command"), "second turn starts");
  reconnected.socket.send(JSON.stringify({ type: "conversation.interrupt", request_id: "phone-stop-command" }));
  await until(() => desktopEvents.some(event => event.type === "conversation.interrupted" && event.request_id === "phone-stop-command"), "PC confirms phone Stop");
});

test("paired-device approval binds the action and live lease, expires, cannot be reused, and records its actor", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const sessionId = createSession({ initial_message: "Remote approval" }).session_id;
  const lease = acquireConversationTurnLease({ workspaceId: "default", sessionId, requestId: "approval-turn" })!;
  t.after(() => releaseConversationTurnLease(lease));
  const args = { command: "npm", args: ["test"], network: "public" };
  const create = () => markConversationActionPendingApproval(createConversationAction({ workspaceId: "default", sessionId, toolCallId: `call-${Date.now()}`, toolName: "workspace_run_command", arguments: args, turnRequestId: "approval-turn", riskLevel: "T2", executor: "runtime-worker" }), {
    type: "capability.approve", capability_id: "workspace_run_command", executor: "worker", risk_level: "T2", arguments: args,
  });
  let action = create();
  const getProof = async (id: string) => {
    const item = (await f.request<{ items: PhoneApproval[] }>(`/remote/api/sessions/${sessionId}/approvals`)).body.items.find(item => item.action_id === id);
    assert.ok(item); return item;
  };
  const decide = (proof: PhoneApproval, decision = "approve") => f.request(`/remote/api/sessions/${sessionId}/approvals/${proof.action_id}`, { ...proof, decision, request_id: "phone-approval-command" });
  let approval = await getProof(action.action_id); assert.equal(approval.desktop_required, false);
  assert.equal((await decide({ ...approval, expires_at: new Date(Date.now() - 1000).toISOString() })).status, 410);
  saveConversationAction({ ...action, arguments: { ...args, args: ["publish"] } });
  assert.equal((await decide(approval)).status, 409);
  saveConversationAction(action);
  const waiting = f.hub.requestDesktopCapability({ session_id: sessionId, action_id: action.action_id, type: "capability.approve", capability_id: action.tool_name, executor: "worker", risk_level: "T2", arguments: args }, "approval-checkpoint");
  void waiting.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(getConversationAction(sessionId, action.action_id)?.status, "pending_approval", "phone delivery must retain the approval after the Desktop delivery deadline");
  assert.equal((await decide(approval)).status, 200); await waiting;
  assert.equal(getConversationAction(sessionId, action.action_id)?.result?.approval_origin, "paired_device");
  assert.equal((await decide(approval)).status, 409);
  action = create(); approval = await getProof(action.action_id);
  assert.equal((await decide(approval, "reject")).status, 200); assert.equal(getConversationAction(sessionId, action.action_id)?.status, "failed");
  const audit = listAuditEvents({ workspaceId: "default", limit: 100 });
  assert.ok(audit.some(event => event.action === "remote.approval.approve" && event.principal_id === "dev-user" && event.metadata.device_id));
  action = create(); approval = await getProof(action.action_id);
  requestConversationTurnCancellation({ workspaceId: "default", sessionId, requestId: "approval-turn", reason: "Stopped on Desktop" });
  assert.equal((await decide(approval)).status, 409);
  const otherSession = createSession({ workspace_id: "other-workspace", initial_message: "Other user" }).session_id;
  assert.equal((await f.request(`/remote/api/sessions/${otherSession}/approvals`)).status, 404);
});

test("phone artifact download preserves canonical bytes and rejects another workspace", async t => {
  const f = await fixture(t);
  const session = createSession({ title: "Phone artifact", initial_message: "Download test" });
  const text = "# Phone artifact\nCanonical bytes from the PC.\n";
  const artifact = createSessionAttachment({ sessionId: session.session_id, request: { name: "phone-artifact.md", storage_uri: `session-output://${session.session_id}/phone-artifact.md`, kind: "generated_output", mime_type: "text/markdown", metadata: { source: "conversation_generated_output", generated_text_content: text } } });
  createSessionMessage({ session_id: session.session_id, role: "system", kind: "artifact_card", content: { artifact_id: artifact.attachment_id, name: artifact.name } });
  const history = await f.request<{ items: SessionMessageRecord[] }>(`/remote/api/sessions/${session.session_id}/messages`);
  assert.ok(history.body.items.some(item => item.kind === "artifact_card" && item.content.artifact_id === artifact.attachment_id));
  const response = await f.download(`/remote/api/sessions/${session.session_id}/artifacts/${artifact.attachment_id}/download`);
  assert.equal(response.status, 200); assert.equal(await response.text(), text); assert.match(response.headers.get("content-disposition") || "", /attachment/);
  const other = createSession({ workspace_id: "another-workspace", initial_message: "Private artifact" });
  const denied = await f.download(`/remote/api/sessions/${other.session_id}/artifacts/${artifact.attachment_id}/download`);
  assert.equal(denied.status, 404);
});
