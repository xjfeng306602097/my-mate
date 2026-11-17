import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import WebSocket from "ws";
import { ConversationWebSocketHub } from "../src/conversation-websocket.js";
import { cancelConversationInbox, claimConversationInbox, conversationInboxHeads, enqueueConversationInbox, getConversationInbox, listConversationInbox, publicInboxItem, revalidateInboxContext } from "../src/conversation-inbox-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { resolveTrustedRequestContext } from "../src/request-security.js";
import { upsertWorkspaceMember } from "../src/workspace-store.js";
import { readConversationRequestReceipt } from "../src/conversation-request-receipt-store.js";
import { DATA_DIR } from "../src/config.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { resetTestRoot } from "./helpers.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isConversationRelationalPrimaryAdapterActive } from "../src/relational/conversation/primary-store.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";

function setup(relational = false) {
  resetTestRoot();
  if (relational) {
    process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
    setJsonStorageBackend(createJsonStorageBackend("sqlite"));
  }
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);
  const session = createSession({ initial_message: "Queue test" });
  if (relational) {
    const result = runRelationalCutover({ databasePath: path.join(DATA_DIR, "_storage", "control-plane.sqlite3"), dataDir: DATA_DIR,
      domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "inbox-test",
      runtimeCapabilities: { conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }), evidence: "inbox restart test" } } });
    assert.equal(result.domains[0]?.phase, "relational_primary");
  }
  const command = (id: string) => ({ type: "conversation.send" as const, request_id: id, content: `Message ${id}`, provider_connection_id: "fixture", model: "fixture-model" });
  return { context: auth.context, session, command };
}
async function until(predicate: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out waiting for queue state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("coordination queue projection hides internal payload while preserving its durable command", () => {
  const { context, session, command } = setup();
  const content = '{"internal_dag_decision":"private-repair-context"}';
  const entry = enqueueConversationInbox(session.session_id, { ...command("dag-coordination:test"), content }, context);
  const publicEntry = publicInboxItem(entry);
  assert.equal(publicEntry.internal, true);
  assert.doesNotMatch(String(publicEntry.content), /private-repair-context/);
  assert.equal(getConversationInbox("default", session.session_id, entry.request_id)?.command.content, content);
  const userEntry = enqueueConversationInbox(session.session_id, command("user-request"), context);
  assert.equal(publicInboxItem(userEntry).content, userEntry.command.content);
  assert.equal(publicInboxItem(userEntry).internal, undefined);
});

test("durable acceptance freezes payload and principal, enforces FIFO and atomic cancellation", () => {
  const { context, session, command } = setup();
  const first = enqueueConversationInbox(session.session_id, command("first"), context);
  assert.equal(enqueueConversationInbox(session.session_id, command("first"), context).sequence, first.sequence);
  assert.throws(() => enqueueConversationInbox(session.session_id, { ...command("first"), content: "changed" }, context), /conflicts/);
  const second = enqueueConversationInbox(session.session_id, command("second"), context);
  assert.equal(claimConversationInbox(second, "lease-2"), false);
  assert.deepEqual(conversationInboxHeads().map((entry) => entry.request_id), ["first"]);
  cancelConversationInbox("default", session.session_id, "first", context);
  assert.equal(claimConversationInbox(first, "late-lease"), false);
  assert.equal(claimConversationInbox(second, "lease-2"), true);
  assert.throws(() => cancelConversationInbox("default", session.session_id, "second", context), /already claimed/);
  assert.equal(claimConversationInbox(second, "lease-3"), false);
  assert.equal(getConversationInbox("other", session.session_id, "first"), null);
});

test("cancellation before acceptance leaves a tombstone that prevents a delayed enqueue", () => {
  const { context, session, command } = setup();
  cancelConversationInbox("default", session.session_id, "late", context);
  assert.equal(enqueueConversationInbox(session.session_id, command("late"), context).status, "cancelled");
  assert.equal(conversationInboxHeads().length, 0);
});

test("corrupt frozen payload cannot execute under the original accepted digest", () => {
  const { context, session, command } = setup();
  enqueueConversationInbox(session.session_id, command("changed-on-disk"), context);
  const db = openRelationalDatabase(path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
  try { db.prepare("UPDATE conversation_inbox SET command_json=? WHERE request_id=?").run(JSON.stringify({ ...command("changed-on-disk"), content: "unexpected command" }), "changed-on-disk"); }
  finally { db.close(); }
  const hub = new ConversationWebSocketHub({ security: {}, turnHandler: async () => { throw new Error("must not execute"); } });
  try {
    hub.drainInbox();
    assert.equal(getConversationInbox("default", session.session_id, "changed-on-disk")?.status, "recovery_required");
  } finally { hub.close(); }
});

test("execution revalidates revoked membership and never acquires a system identity", () => {
  const { context, session, command } = setup();
  enqueueConversationInbox(session.session_id, command("revoked"), context);
  upsertWorkspaceMember({ workspaceId: "default", principal: context.principal, role: "viewer", status: "active" });
  assert.throws(() => revalidateInboxContext(context, session.session_id), /revoked/);
  const hub = new ConversationWebSocketHub({ security: {}, turnHandler: async () => { throw new Error("must not execute"); } });
  hub.drainInbox();
  assert.equal(getConversationInbox("default", session.session_id, "revoked")?.status, "recovery_required");
  hub.close();
});

for (const blockActive of [false, true]) test(`real WebSocket queue survives disconnect and respects predecessor outcome (blocked=${blockActive})`, async () => {
  const { session, command } = setup();
  const executions: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = http.createServer();
  const hub = new ConversationWebSocketHub({ security: { allowDevelopmentIdentity: true }, turnHandler: async (input) => {
    executions.push(input.turnRequestId!);
    const userMessage = createSessionMessage({ session_id: input.sessionId, role: "user", kind: "text", content: { text: input.content! } });
    await input.onStarted?.({ userMessage, providerConnectionId: "fixture", model: "fixture-model", checkpointId: "" });
    if (input.turnRequestId === "active") await gate;
    const assistantMessage = createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "Done",
      ...(blockActive && input.turnRequestId === "active" ? { completion_contract: { status: "blocked" } } : {}) } });
    return { session: getSession(input.sessionId)!, assistantMessage };
  } });
  hub.attach(server);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${session.session_id}/conversation`);
  const events: Array<Record<string, unknown>> = [];
  socket.on("message", (data) => events.push(JSON.parse(data.toString())));
  try {
    await once(socket, "open");
    socket.send(JSON.stringify(command("active")));
    await until(() => executions.length === 1);
    // The client observed an idle task, but another turn acquired the lease
    // before its send arrived. Preserve the same message in the durable FIFO.
    socket.send(JSON.stringify({ ...command("next"), queue_if_busy: true }));
    socket.send(JSON.stringify({ ...command("last"), type: "conversation.enqueue" }));
    socket.send(JSON.stringify({ ...command("removed"), type: "conversation.enqueue" }));
    socket.send(JSON.stringify({ ...command("next"), type: "conversation.enqueue" }));
    await until(() => events.filter((event) => event.type === "conversation.queued").length === 4);
    socket.send(JSON.stringify({ type: "conversation.cancel_queued", request_id: "removed", control_id: "cancel-removed" }));
    await until(() => events.some((event) => event.type === "conversation.queue" && event.control_id === "cancel-removed"));
    assert.equal(getConversationInbox("default", session.session_id, "removed")?.status, "cancelled");
    assert.equal(listConversationInbox("default", session.session_id).length, 2);
    assert.deepEqual(executions, ["active"]);
    socket.close(); await once(socket, "close");
    release();
    if (blockActive) {
      await until(() => getConversationInbox("default", session.session_id, "next")?.status === "recovery_required");
      assert.deepEqual(executions, ["active"]);
      assert.equal(getConversationInbox("default", session.session_id, "last")?.status, "queued");
      return;
    }
    await until(() => getConversationInbox("default", session.session_id, "last")?.status === "completed");
    assert.deepEqual(executions, ["active", "next", "last"]);
    const durableEvents = listConversationEvents({ workspaceId: "default", sessionId: session.session_id });
    assert.ok(durableEvents.some((event) => event.type === "conversation.active" && event.payload.request_id === "next"));
    assert.equal(readConversationRequestReceipt({ workspaceId: "default", sessionId: session.session_id, requestId: "last" })?.terminal_type, "conversation.completed");
  } finally {
    release(); socket.terminate(); hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function worker(mode: string, sessionId: string) {
  const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "test/fixtures/conversation-inbox-worker.ts", mode, sessionId], {
    cwd: process.cwd(), env: { ...process.env, MY_MATE_DATA_DIR: DATA_DIR }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (data) => { output += data; }); child.stderr.on("data", (data) => { output += data; });
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill(); reject(new Error(`worker timeout: ${output}`)); }, 20000);
    child.on("error", (error) => { clearTimeout(timeout); reject(error); });
    child.on("exit", (code) => { clearTimeout(timeout); code === 0 ? resolve() : reject(new Error(`worker ${code}: ${output}`)); });
  });
}

for (const relational of [false, true]) test(`two fresh processes consume persisted messages once without a desktop (relational=${relational})`, async () => {
  const { context, session, command } = setup(relational);
  enqueueConversationInbox(session.session_id, command("restart"), context);
  await Promise.all([worker("drain", session.session_id), worker("drain", session.session_id)]);
  assert.equal(getConversationInbox("default", session.session_id, "restart")?.status, "completed");
  assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.text === "executed:restart").length, 1);
});

test("crash after inbox claim before receipt blocks replay and later follow-ups", async () => {
  const { context, session, command } = setup();
  enqueueConversationInbox(session.session_id, command("uncertain"), context);
  enqueueConversationInbox(session.session_id, command("later"), context);
  await worker("claim-and-exit", session.session_id);
  await worker("recover", session.session_id);
  assert.equal(getConversationInbox("default", session.session_id, "uncertain")?.status, "recovery_required");
  assert.equal(getConversationInbox("default", session.session_id, "later")?.status, "queued");
  assert.equal(listSessionMessages(session.session_id).some((message) => String(message.content.text).startsWith("executed:")), false);
});
