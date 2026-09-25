// docs/146 U-24: a Task keeps working in its sandbox while the previous
// reply's Change Set waits for review. Edits accumulate in one Change Set that
// the user applies once; apply and reject wait while a reply is adding to it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyConversationWorkspaceOperations,
  conversationChangeSetUpdating,
  finalizeConversationCodingTransaction,
  getConversationCodingTransaction,
} from "../src/conversation-coding-workspace.js";
import { applyRuntimeWorkspaceChangeSet, getRuntimeWorkspaceChangeSet, rejectRuntimeWorkspaceChangeSet } from "../src/runtime/workspace-change-set.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";

function fixture() {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-carry-over-"));
  fs.writeFileSync(path.join(root, "notes.md"), "# Notes\n", "utf8");
  const session = createSession({ initial_message: "Write a report", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-carry-over",
    capabilityId: "capability-carry-over",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  return { root, session };
}

const write = (session: ReturnType<typeof createSession>, key: string, file: string, content: string) =>
  applyConversationWorkspaceOperations({ session, idempotencyKey: key, operations: [{ kind: "write", path: file, content }] });

test("the next reply keeps writing while the Change Set waits, and one apply lands everything", () => {
  const { root, session } = fixture();
  try {
    // Reply 1 writes the HSBC report.
    assert.equal(write(session, "report-v1", "hsbc.md", "HSBC v1\n").ok, true);
    const first = finalizeConversationCodingTransaction(session)!;
    assert.equal(first.status, "pending");
    const transactionId = getConversationCodingTransaction(session.session_id)!.transaction_id;

    // Reply 2 is not blocked by the pending review; it may even reuse a key.
    assert.equal(write(session, "report-v1", "hsbc.md", "HSBC v2\n").ok, true);
    assert.equal(write(session, "sc-report", "standard-chartered.md", "SC v1\n").ok, true);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.transaction_id, transactionId, "the same sandbox carries over");
    assert.equal(transaction.status, "active");
    assert.equal(conversationChangeSetUpdating(getRuntimeWorkspaceChangeSet(first.change_set_id)), true);

    const refreshed = finalizeConversationCodingTransaction(session)!;
    assert.equal(refreshed.change_set_id, first.change_set_id, "one Change Set for the Task");
    assert.equal(refreshed.status, "pending");
    assert.deepEqual(refreshed.changes.map((change) => [change.relative_path, change.kind]), [["hsbc.md", "added"], ["standard-chartered.md", "added"]]);
    assert.equal(getConversationCodingTransaction(session.session_id)!.status, "awaiting_review");
    assert.equal(conversationChangeSetUpdating(refreshed), false);

    applyRuntimeWorkspaceChangeSet({ changeSetId: refreshed.change_set_id, actor: "test" });
    assert.equal(fs.readFileSync(path.join(root, "hsbc.md"), "utf8"), "HSBC v2\n");
    assert.equal(fs.readFileSync(path.join(root, "standard-chartered.md"), "utf8"), "SC v1\n");
    assert.equal(getConversationCodingTransaction(session.session_id)!.status, "closed");

    // After apply, the next write starts a fresh sandbox from the applied folder.
    assert.equal(write(session, "after-apply", "notes.md", "# Notes\nmore\n").ok, true);
    const next = getConversationCodingTransaction(session.session_id)!;
    assert.notEqual(next.transaction_id, transactionId);
    const nextChangeSet = finalizeConversationCodingTransaction(session)!;
    assert.deepEqual(nextChangeSet.changes.map((change) => change.relative_path), ["notes.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted reply refreshes the Change Set it kept working on, but never opens a new one", () => {
  const { root, session } = fixture();
  try {
    // A first reply that is interrupted opens no review.
    write(session, "draft", "draft.md", "draft\n");
    assert.equal(finalizeConversationCodingTransaction(session, { carriedOnly: true }), null);
    assert.equal(getConversationCodingTransaction(session.session_id)!.status, "active");
    const opened = finalizeConversationCodingTransaction(session)!;

    // The next reply edits and is interrupted: the review still matches the sandbox.
    write(session, "draft-2", "draft.md", "draft, second pass\n");
    const refreshed = finalizeConversationCodingTransaction(session, { carriedOnly: true })!;
    assert.equal(refreshed.change_set_id, opened.change_set_id);
    assert.equal(refreshed.changes[0].after_size_bytes, Buffer.byteLength("draft, second pass\n"));
    applyRuntimeWorkspaceChangeSet({ changeSetId: refreshed.change_set_id, actor: "test" });
    assert.equal(fs.readFileSync(path.join(root, "draft.md"), "utf8"), "draft, second pass\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rejected Change Set is not carried over: the next reply starts from the folder again", () => {
  const { root, session } = fixture();
  try {
    write(session, "unwanted", "unwanted.md", "no\n");
    const rejected = finalizeConversationCodingTransaction(session)!;
    rejectRuntimeWorkspaceChangeSet({ changeSetId: rejected.change_set_id, actor: "test" });
    write(session, "wanted", "wanted.md", "yes\n");
    const next = finalizeConversationCodingTransaction(session)!;
    assert.notEqual(next.change_set_id, rejected.change_set_id);
    assert.deepEqual(next.changes.map((change) => change.relative_path), ["wanted.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("apply and reject wait while a reply is adding to the Change Set", async () => {
  const { root, session } = fixture();
  const server = await startTestServer();
  try {
    write(session, "one", "one.md", "1\n");
    const changeSet = finalizeConversationCodingTransaction(session)!;
    write(session, "two", "two.md", "2\n");
    for (const action of ["apply", "reject"]) {
      const response = await postJson(`${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet.change_set_id}/${action}`, {});
      assert.equal(response.status, 409);
      assert.equal(response.body.code, "workspace_change_set_updating");
    }
    assert.equal(getRuntimeWorkspaceChangeSet(changeSet.change_set_id)!.status, "pending");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a second reply keeps editing through the HTTP turn while the first review is still open", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-carry-over-http-"));
  fs.writeFileSync(path.join(root, "README.md"), "before\n", "utf8");
  const writes = [
    { path: "hsbc.md", content: "HSBC report\n" },
    { path: "standard-chartered.md", content: "Standard Chartered report\n" },
  ];
  let streamCalls = 0;
  const sse = (events: unknown[]) => new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1 || body.stream !== true) {
      return new Response(JSON.stringify({ model: "glm-5.2", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    streamCalls += 1;
    // Odd calls write this reply's file; even calls end the reply.
    if (streamCalls % 2 === 1) {
      const file = writes[(streamCalls - 1) / 2];
      return sse([
        { type: "message_start", message: { model: "glm-5.2", usage: { input_tokens: 20 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `write_${streamCalls}`, name: "workspace_apply_operations", input: { idempotency_key: `report-write-${streamCalls}`, operations: [{ kind: "write", path: file.path, content: file.content }] } } },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
      ]);
    }
    return sse([
      { type: "message_start", message: { model: "glm-5.2", usage: { input_tokens: 30 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "The report is written." } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } },
    ]);
  };
  const server = await startTestServer({ doctor: { fetchImpl: providerFetch }, conversation: { fetchImpl: providerFetch } });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "carry-over-provider", name: "Carry-over Provider", agent_runtime: "glm", provider: "anthropic-compatible", protocol: "anthropic-messages",
      base_url: "https://carry-over.example", models: ["glm-5.2"], default_model: "glm-5.2", max_input_tokens: 32768, max_output_tokens: 4096, max_tool_rounds: 8,
      credential_source: "managed", credential_env: "GLM_API_KEY", api_key: "carry-over-secret", status: "active", metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/carry-over-provider/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "Salary research", provider_connection_id: "carry-over-provider", model: "glm-5.2", defer_conversation_reply: true });
    const sessionId = String(created.body.session.session_id);
    registerWorkspaceBinding({ workspaceId: "default", sessionId, desktopInstanceId: "desktop-carry-over-http", capabilityId: "capability-carry-over-http", rootPath: root, access: "sandbox-write", scope: "session" });

    const first = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, { content: "Write the HSBC report into the workspace now.", provider_connection_id: "carry-over-provider", model: "glm-5.2" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const firstChangeSetId = String(getSession(sessionId)!.metadata.latest_workspace_change_set_id);
    assert.equal(getRuntimeWorkspaceChangeSet(firstChangeSetId)!.status, "pending");

    // The user does not apply yet and asks for more.
    const second = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, { content: "Now also write the Standard Chartered report into the workspace.", provider_connection_id: "carry-over-provider", model: "glm-5.2" });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.doesNotMatch(JSON.stringify(second.body), /workspace_review_pending/u);
    const session = getSession(sessionId)!;
    assert.equal(session.metadata.latest_workspace_change_set_id, firstChangeSetId, "the same review keeps growing");
    const changeSet = getRuntimeWorkspaceChangeSet(firstChangeSetId)!;
    assert.equal(changeSet.status, "pending");
    assert.deepEqual(changeSet.changes.map((change) => change.relative_path), ["hsbc.md", "standard-chartered.md"]);
    assert.match(JSON.stringify(second.body), /Updated the same Change Set|已更新隔离工作区里的同一份改动/u);
    assert.equal(fs.existsSync(path.join(root, "hsbc.md")), false, "nothing reaches the folder before apply");

    applyRuntimeWorkspaceChangeSet({ changeSetId: firstChangeSetId, actor: "test" });
    assert.equal(fs.readFileSync(path.join(root, "hsbc.md"), "utf8"), "HSBC report\n");
    assert.equal(fs.readFileSync(path.join(root, "standard-chartered.md"), "utf8"), "Standard Chartered report\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the Task list says when sandbox changes are ready to apply", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const ready = createSession({ initial_message: "Write a report", created_by: "test" });
    ready.status = "waiting_human";
    ready.metadata = { ...ready.metadata, latest_orchestrator_intent: "workspace_change_review" };
    saveSession(ready);
    const blocked = createSession({ initial_message: "Needs approval", created_by: "test" });
    blocked.status = "waiting_human";
    saveSession(blocked);
    const listed = await (await fetch(`${server.baseUrl}/api/missions`)).json() as { items: Array<{ session_id: string; workspace_change_review_pending?: boolean }> };
    const byId = new Map(listed.items.map((item) => [item.session_id, item]));
    assert.equal(byId.get(ready.session_id)?.workspace_change_review_pending, true);
    assert.equal(byId.get(blocked.session_id)?.workspace_change_review_pending, false);
  } finally {
    await server.close();
  }
});
