import assert from "node:assert/strict";
import test from "node:test";
import { appendConversationEvent } from "../src/conversation-event-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { getSessionListRevision } from "../src/storage-backend.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

// The Studio reloads these lists after most interactions. On a long-lived
// profile each one parsed every Session on the request thread (1-2 s) and
// shipped megabytes of turn-internal state the list never renders.
test("session lists are slim, honour limit, and stay current after a write", async () => {
  resetTestRoot();
  const first = createSession({ title: "First task" });
  const stored = getSession(first.session_id)!;
  stored.metadata = { ...stored.metadata, working_goal: "Keep this",
    context_working_set_query: "x".repeat(5_000), turn_context_log: [{ note: "internal" }],
    agent_dag_coordination_context: { principal: { principal_id: "dev-user" }, permissions: ["mission.edit"] } };
  saveSession(stored);
  const server = await startTestServer();
  try {
    const url = `${server.baseUrl}/api/sessions?projection=compact`;
    const compact = await getJson(url);
    const item = compact.body.items.find((entry: { session_id: string }) => entry.session_id === first.session_id);
    assert.equal(item.metadata.working_goal, "Keep this");
    assert.equal(item.working_goal, "Keep this");
    for (const key of ["context_working_set_query", "turn_context_log", "agent_dag_coordination_context", "mission_spec_contract"]) {
      assert.equal(key in item.metadata, false, `${key} must not be sent with a list`);
    }
    assert.equal("mission_spec_contract" in item, true, "the top-level contract the list renders is kept");

    // A streamed turn appends events constantly; that must not rebuild lists.
    const revision = getSessionListRevision();
    appendConversationEvent({ workspaceId: "default", sessionId: first.session_id, type: "conversation.delta", payload: { delta: "…" } });
    assert.equal(getSessionListRevision(), revision);

    // A new or changed Session is visible on the very next request.
    const second = createSession({ title: "Second task" });
    assert.notEqual(getSessionListRevision(), revision);
    const after = await getJson(url);
    assert.ok(after.body.items.some((entry: { session_id: string }) => entry.session_id === second.session_id));
    const renamed = getSession(second.session_id)!;
    renamed.title = "Renamed task";
    saveSession(renamed);
    const tree = await getJson(`${server.baseUrl}/api/sessions?visibility=all&projection=task_tree`);
    assert.equal(tree.body.items.find((entry: { session_id: string }) => entry.session_id === second.session_id).title, "Renamed task");
    const missions = await getJson(`${server.baseUrl}/api/missions`);
    assert.ok(missions.body.items.some((entry: { session_id: string }) => entry.session_id === second.session_id));

    const limited = await getJson(`${url}&limit=1`);
    assert.equal(limited.body.items.length, 1);
    assert.equal((await getJson(url)).body.items.length, 2);
  } finally { await server.close(); }
});

test("the default (full) session list honours limit before building summaries and keeps newest-first order", async () => {
  resetTestRoot();
  for (let index = 0; index < 4; index += 1) {
    const session = createSession({ title: `Task ${index}` });
    const stored = getSession(session.session_id)!;
    stored.updated_at = `2026-01-0${index + 1}T00:00:00.000Z`;
    saveSession(stored);
  }
  const server = await startTestServer();
  try {
    const all = await getJson(`${server.baseUrl}/api/sessions`);
    const limited = await getJson(`${server.baseUrl}/api/sessions?limit=2`);
    assert.equal(all.body.items.length, 4);
    assert.deepEqual(limited.body.items.map((item: { session_id: string }) => item.session_id),
      all.body.items.slice(0, 2).map((item: { session_id: string }) => item.session_id));
  } finally { await server.close(); }
});
