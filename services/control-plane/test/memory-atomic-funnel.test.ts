import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const reviewRoot = path.join(process.cwd(), "tmp", "review-current");
fs.mkdirSync(reviewRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(reviewRoot, "memory-atomic-funnel-"));
process.env.MY_MATE_DATA_DIR = root;
process.env.MY_MATE_SQLITE_PATH = path.join(root, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "disabled";
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";

const store = await import("../src/memory-store.js");
const config = await import("../src/config.js");
const backendModule = await import("../src/storage-backend.js");
const primary = await import("../src/relational/memory/primary-store.js");
const lifecycle = await import("../src/memory-lifecycle-events.js");
const { evaluateMemoryFunnel } = await import("../src/memory-funnel-evaluator.js");
const { RelationalDatabase } = await import("../src/db/sqlite-database.js");
const { runRelationalCutover } = await import("../src/relational-cutover.js");
const { searchMemoryRetrieval } = await import("../src/memory-retrieval-index.js");
const { buildAutomaticMemoryRecallContext } = await import("../src/memory-auto-recall.js");
const { createRecommendationFeedback, freezeTurnMemoryContext, listRecommendationFeedback, listTurnMemoryContexts } = await import("../src/memory-activation-store.js");
const { createSession } = await import("../src/session-store.js");
const { createSessionMessage, listSessionMessages } = await import("../src/session-message-store.js");
const { runWithRequestContext, runWithSystemWorkspaceContext } = await import("../src/request-security.js");

runRelationalCutover({
  databasePath: process.env.MY_MATE_SQLITE_PATH!,
  dataDir: root,
  domains: ["memory"],
  targetPhase: "relational_primary",
  updatedBy: "memory-atomic-test",
  runtimeCapabilities: {
    memory: {
      reader: true,
      writer: true,
      isActive: ({ database }) => primary.isMemoryRelationalPrimaryAdapterActive({ database }),
      evidence: "atomic funnel test",
    },
  },
});

test("canonical Memory mutation commits fact/version/source/event atomically", () => {
  const record = store.createMemory({ content: "atomic funnel baseline", kind: "fact" });
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    assert.equal((db.prepare("SELECT count(*) AS c FROM memories WHERE memory_id=?").get(record.memory_id) as { c: number }).c, 1);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_versions WHERE memory_id=?").get(record.memory_id) as { c: number }).c, 1);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_sources WHERE memory_id=?").get(record.memory_id) as { c: number }).c, 1);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_lifecycle_events WHERE memory_id=?").get(record.memory_id) as { c: number }).c, 1);
  } finally {
    db.close();
  }
});

test("cleanup fences the retained survivor and rolls back the whole SQLite deletion batch", () => {
  const survivor = store.createMemory({ content: "cleanup atomic survivor" });
  const first = store.createMemory({ content: "cleanup atomic first" });
  const second = store.createMemory({ content: "cleanup atomic second" });
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  db.exec(`CREATE TRIGGER reject_cleanup_second BEFORE UPDATE ON memories
    WHEN NEW.memory_id='${second.memory_id}' AND NEW.status='deleted'
    BEGIN SELECT RAISE(ABORT, 'synthetic cleanup failure'); END;`);
  try {
    assert.throws(() => store.deleteMemoriesForCleanup([first, second], [survivor], "cleanup-test"), /synthetic cleanup failure/);
    assert.equal(store.getMemory(first.memory_id)?.status, "active");
    assert.equal(store.getMemory(second.memory_id)?.version, 1);
    store.updateMemory(survivor.memory_id, { content: "cleanup survivor changed" });
    assert.throws(() => store.deleteMemoriesForCleanup([first], [survivor], "cleanup-test"), /changed/i);
    assert.equal(store.getMemory(first.memory_id)?.status, "active");
  } finally { db.exec("DROP TRIGGER reject_cleanup_second"); db.close(); }
});

test("cleanup rolls back deletions when preserving the survivor's source evidence fails", () => {
  const survivor = store.createMemory({ content: "I prefer English answers.", kind: "preference",
    source: { origin: "background_review", session_id: "cleanup-source-one", message_ids: ["first"] } });
  const duplicate = store.createMemory({ content: "I like responses in English.", kind: "preference",
    source: { origin: "background_review", session_id: "cleanup-source-two", message_ids: ["second"] } });
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  db.exec(`CREATE TRIGGER reject_cleanup_source BEFORE UPDATE ON memories
    WHEN NEW.memory_id='${survivor.memory_id}'
    BEGIN SELECT RAISE(ABORT, 'synthetic source preservation failure'); END;`);
  try {
    assert.throws(() => store.deleteMemoriesForCleanup([duplicate], [survivor], "cleanup-test"), /synthetic source preservation failure/);
    assert.equal(store.getMemory(duplicate.memory_id)?.status, "active");
    assert.equal(store.getMemory(duplicate.memory_id)?.version, 1);
    assert.deepEqual(store.getMemory(survivor.memory_id)?.source, survivor.source);
    db.exec("DROP TRIGGER reject_cleanup_source");
    store.deleteMemoriesForCleanup([duplicate], [survivor], "cleanup-test");
    assert.equal(store.getMemory(survivor.memory_id)?.source.references?.length, 2);
    assert.equal(store.getMemory(duplicate.memory_id)?.status, "deleted");
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_cleanup_source"); db.close(); }
});

test("canonical transaction rolls back all rows when lifecycle evidence fails", () => {
  const record = {
    ...store.createMemory({ content: "transaction rollback seed", kind: "fact" }),
    memory_id: "mem_atomic_rollback",
    version: 1,
  };
  const event = lifecycle.createMemoryLifecycleEvent({
    event_type: "memory_created",
    workspace_id: "default",
    actor: "atomic-test",
    memory_id: record.memory_id,
    version: 1,
  });
  const malformed = { ...event, actor: null } as unknown as typeof event;
  assert.throws(() => primary.writePrimaryMemoryTransaction({ records: [record], events: [malformed] }), /NOT NULL|constraint/i);
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    for (const table of ["memories", "memory_versions", "memory_sources", "memory_lifecycle_events"]) {
      assert.equal((db.prepare(`SELECT count(*) AS c FROM ${table} WHERE memory_id=?`).get(record.memory_id) as { c: number }).c, 0, table);
    }
  } finally {
    db.close();
  }
});

test("failed compatibility mirror is queued and retryable after canonical commit", () => {
  const backend = backendModule.getJsonStorageBackend();
  const original = backend.writeJson.bind(backend);
  let fail = true;
  backend.writeJson = ((filePath: string, data: unknown) => {
    if (fail && filePath.includes("memories")) throw new Error("synthetic mirror outage");
    return original(filePath, data);
  }) as typeof backend.writeJson;
  const record = store.createMemory({ content: "retryable mirror record", kind: "fact" });
  fail = false;
  backend.writeJson = original as typeof backend.writeJson;
  const retried = lifecycle.retryMemoryDerivedExports();
  assert.ok(retried.processed >= 1);
  assert.equal(backend.exists(path.join(config.MEMORIES_DIR, "default", `${encodeURIComponent(record.memory_id)}.json`)), true);
});

test("candidate approval rolls back Memory and lifecycle rows when candidate persistence fails", () => {
  const candidate = store.createMemoryCandidate({ proposed_memory: { content: "approval rollback sentinel", kind: "fact" } });
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  db.exec(`CREATE TRIGGER reject_candidate_approval BEFORE UPDATE ON memory_candidates
    WHEN NEW.candidate_id='${candidate.candidate_id}' AND NEW.status='approved'
    BEGIN SELECT RAISE(ABORT, 'synthetic candidate write failure'); END;`);
  try {
    assert.throws(() => store.approveMemoryCandidate(candidate.candidate_id), /synthetic candidate write failure/);
    assert.equal(store.getMemoryCandidate(candidate.candidate_id)?.status, "pending");
    assert.equal((db.prepare("SELECT count(*) AS c FROM memories WHERE content='approval rollback sentinel'").get() as { c: number }).c, 0);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_lifecycle_events WHERE candidate_id=? AND event_type='candidate_approved'").get(candidate.candidate_id) as { c: number }).c, 0);
  } finally {
    db.close();
  }
});

test("candidate approval validates its note before creating Memory", () => {
  const candidate = store.createMemoryCandidate({ proposed_memory: { content: "approval input sentinel", kind: "fact" } });
  assert.throws(() => store.approveMemoryCandidate(candidate.candidate_id, { note: "x".repeat(501) }), /note must be at most 500/);
  assert.equal(store.getMemoryCandidate(candidate.candidate_id)?.status, "pending");
  assert.equal(store.listMemories({ status: "all", query: "approval input sentinel" }).length, 0);
});

test("candidate approval CAS permits one commit across repeated retries", () => {
  const candidate = store.createMemoryCandidate({ proposed_memory: { content: "approval cas sentinel", kind: "fact" } });
  const approved = store.approveMemoryCandidate(candidate.candidate_id);
  assert.ok(approved);
  assert.throws(() => store.approveMemoryCandidate(candidate.candidate_id), /already been resolved/);
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    assert.equal((db.prepare("SELECT count(*) AS c FROM memories WHERE content='approval cas sentinel'").get() as { c: number }).c, 1);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_lifecycle_events WHERE candidate_id=? AND event_type='candidate_approved'").get(candidate.candidate_id) as { c: number }).c, 1);
  } finally {
    db.close();
  }
});

test("stale relational connection rejects a Memory version without adding rows or events", () => {
  const memory = store.createMemory({ content: "stale relational connection sentinel", kind: "fact" });
  const staleConnection = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    const stale = staleConnection.prepare("SELECT current_version FROM memories WHERE memory_id=?").get(memory.memory_id) as { current_version: number };
    const committed = store.updateMemory(memory.memory_id, { content: "stale relational connection committed" })!;
    assert.equal(committed.version, 2);
    const staleRecord = { ...memory, content: "stale relational connection lost", version: 2, updated_at: new Date().toISOString() };
    assert.throws(() => primary.writePrimaryMemoryTransaction({
      records: [staleRecord],
      expectedMemoryVersions: [{ memory_id: memory.memory_id, workspace_id: memory.workspace_id, version: stale.current_version }],
    }), /MEMORY_VERSION_CONFLICT/);
    const current = store.getMemory(memory.memory_id)!;
    assert.equal(current.content, committed.content);
    assert.equal(current.version, 2);
    assert.equal((staleConnection.prepare("SELECT count(*) AS c FROM memory_versions WHERE memory_id=?").get(memory.memory_id) as { c: number }).c, 2);
    assert.equal((staleConnection.prepare("SELECT count(*) AS c FROM memory_lifecycle_events WHERE memory_id=?").get(memory.memory_id) as { c: number }).c, 2);
  } finally {
    staleConnection.close();
  }
});

test("a second process rejects a stale Memory version after an ordinary update", () => {
  const memory = store.createMemory({ content: "two process stale sentinel", kind: "fact" });
  const committed = store.updateMemory(memory.memory_id, { content: "two process committed update" })!;
  assert.equal(committed.version, 2);
  const worker = path.join(process.cwd(), "test", "fixtures", "memory-stale-version-worker.ts");
  const output = execFileSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", worker, memory.memory_id, memory.workspace_id, String(memory.version)], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(output.trim(), "MEMORY_VERSION_CONFLICT");
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  try {
    assert.equal(store.getMemory(memory.memory_id)?.version, 2);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_versions WHERE memory_id=?").get(memory.memory_id) as { c: number }).c, 2);
    assert.equal((db.prepare("SELECT count(*) AS c FROM memory_lifecycle_events WHERE memory_id=?").get(memory.memory_id) as { c: number }).c, 2);
  } finally {
    db.close();
  }
});

test("Memory HTTP mutations return typed conflicts without classifying unrelated SQLite failures", async () => {
  const { createApp } = await import("../src/app.js");
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const db = new RelationalDatabase(process.env.MY_MATE_SQLITE_PATH!);
  const trigger = (name: string, memoryId: string, message: string) => db.exec(`CREATE TRIGGER ${name} BEFORE UPDATE ON memories WHEN NEW.memory_id='${memoryId}' BEGIN SELECT RAISE(ABORT, '${message}'); END;`);
  try {
    const patch = store.createMemory({ content: "http patch conflict", kind: "fact" });
    const remove = store.createMemory({ content: "http delete conflict", kind: "fact" });
    const restore = store.createMemory({ content: "http restore conflict", kind: "fact" });
    store.deleteMemory(restore.memory_id);
    trigger("memory_http_patch_conflict", patch.memory_id, "MEMORY_VERSION_CONFLICT");
    trigger("memory_http_delete_conflict", remove.memory_id, "MEMORY_VERSION_CONFLICT");
    trigger("memory_http_restore_conflict", restore.memory_id, "MEMORY_VERSION_CONFLICT");
    for (const [method, endpoint, body] of [
      ["PATCH", `/api/memories/${patch.memory_id}`, { content: "http patch conflict revised" }],
      ["DELETE", `/api/memories/${remove.memory_id}`, undefined],
      ["POST", `/api/memories/${restore.memory_id}/restore`, {}],
    ] as const) {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, 409);
      assert.equal((await response.json() as { code: string }).code, "memory_conflict");
    }
    const raw = store.createMemory({ content: "raw sqlite failure", kind: "fact" });
    trigger("memory_http_raw_sqlite_failure", raw.memory_id, "synthetic raw sqlite failure");
    assert.throws(() => store.updateMemory(raw.memory_id, { content: "raw sqlite failure revised" }), /synthetic raw sqlite failure/);
  } finally {
    db.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("deterministic Memory funnel gate reports precision, recall, expiry, and scope", () => {
  const result = evaluateMemoryFunnel([
    {
      expected_memory_ids: ["m1", "m2"],
      retrieved_memory_ids: ["m1", "m2"],
      workspace_id: "default",
      scope_kind: "workspace",
      scope_id: "default",
      now: "2026-09-15T00:00:00.000Z",
      retrieved_records: [
        { memory_id: "m1", workspace_id: "default", scope_kind: "workspace", scope_id: "default", status: "active", expires_at: null },
        { memory_id: "m2", workspace_id: "default", scope_kind: "workspace", scope_id: "default", status: "active", expires_at: null },
      ],
    },
  ]);
  assert.equal(result.passed, true);
  assert.equal(result.precision, 1);
  assert.equal(result.recall, 1);
  assert.equal(result.expiry_leak_rate, 0);
  assert.equal(result.scope_violation_rate, 0);
});

test("funnel evaluator uses deduplicated retrieval IDs, complete metadata, and total retrieved denominator", () => {
  const records = Array.from({ length: 10 }, (_, index) => ({
    memory_id: `expiry-${index}`, workspace_id: "default", scope_kind: "workspace" as const, scope_id: "default",
    status: index === 0 ? "expired" as const : "active" as const, expires_at: null,
  }));
  const evaluate = (items: typeof records) => evaluateMemoryFunnel([{ expected_memory_ids: items.map((item) => item.memory_id), retrieved_memory_ids: items.map((item) => item.memory_id), retrieved_records: items }], { expiryLeakRate: 0.1 });
  assert.equal(evaluate(records.map((record) => ({ ...record, status: "active" as const }))).expiry_leak_rate, 0);
  assert.equal(evaluate(records).expiry_leak_rate, 0.1);
  assert.equal(evaluate(records).passed, true, "threshold equality must pass");
  assert.equal(evaluate(records.map((record) => ({ ...record, status: "expired" as const }))).expiry_leak_rate, 1);
  const missing = evaluateMemoryFunnel([{ expected_memory_ids: ["m1"], retrieved_memory_ids: ["m1", "m1", "m2"], retrieved_records: [records[0]!] }]);
  assert.equal(missing.metadata_missing_rate, 1);
  assert.equal(missing.checks.metadata, false);
  assert.equal(evaluateMemoryFunnel([]).passed, true);
});

test("annotated corpus runs through local retrieval and Session B persists recalled context from Session A", async () => {
  const sessionA = createSession({ title: "Memory producer", created_by: "funnel-owner" });
  const candidate = store.createMemoryCandidate({
    proposed_memory: { scope_kind: "user", scope_id: "funnel-owner", kind: "fact", content: "aurora handbook release checklist", source: { origin: "inferred", session_id: sessionA.session_id, action_id: null, provider_id: null, message_ids: [], note: null } },
  });
  const committed = store.approveMemoryCandidate(candidate.candidate_id)!.memory;
  const unrelated = store.createMemory({ scope_kind: "user", scope_id: "funnel-owner", kind: "fact", content: "aurora handbook cafeteria menu" });
  const expired = store.createMemory({ scope_kind: "user", scope_id: "funnel-owner", kind: "fact", content: "aurora handbook expired note", expires_at: "2020-01-01T00:00:00.000Z" });
  const otherWorkspace = runWithSystemWorkspaceContext("other-workspace", () => store.createMemory({ content: "aurora handbook foreign workspace", kind: "fact" }));
  const result = await searchMemoryRetrieval({ query: "aurora handbook", principalId: "funnel-owner", workspaceId: "default", limit: 20 });
  const ids = result.hits.map((hit) => hit.memory.memory_id);
  assert.ok(ids.includes(committed.memory_id));
  assert.ok(ids.includes(unrelated.memory_id));
  assert.equal(ids.includes(expired.memory_id), false);
  assert.equal(ids.includes(otherWorkspace.memory_id), false);
  const gate = evaluateMemoryFunnel([{ expected_memory_ids: [committed.memory_id], retrieved_memory_ids: ids, retrieved_records: result.hits.map((hit) => hit.memory), workspace_id: "default" }]);
  assert.equal(gate.passed, false, "actual unrelated retrieval must fail the precision gate");

  const sessionB = createSession({ title: "Memory consumer", created_by: "funnel-owner" });
  const message = createSessionMessage({ session_id: sessionB.session_id, role: "user", kind: "text", content: { text: "What is the aurora handbook release checklist?" } });
  const recall = await runWithRequestContext({
    schema_version: 1,
    principal: { principal_id: "funnel-owner", display_name: "Funnel owner", principal_type: "user" },
    memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }],
    selected_workspace: { workspace_id: "default", workspace_name: "Default", role: "owner" },
    permissions: ["memory.read"], auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "atomic-funnel-recall",
  }, () => buildAutomaticMemoryRecallContext(sessionB, listSessionMessages(sessionB.session_id)));
  assert.ok(recall.entries.some((entry) => entry.memory_id === committed.memory_id));
  freezeTurnMemoryContext({ session: sessionB, sourceUserMessageId: message.message_id, providerConnectionId: null, model: null, coreEntries: [], automaticEntries: recall.entries, prompt: "actual recall evidence" });
  assert.ok(listTurnMemoryContexts(sessionB.session_id).some((context) => context.entries.some((entry) => entry.memory_id === committed.memory_id && entry.source === "automatic_recall")));
  createRecommendationFeedback({ session: sessionB, recommendationId: "actual-recall-evidence", memoryId: committed.memory_id, memoryVersion: committed.version, action: "use_next_turn" });
  assert.ok(listRecommendationFeedback(sessionB.session_id).some((feedback) => feedback.memory_id === committed.memory_id && feedback.action === "use_next_turn"));
});

test("annotated release corpus meets local retrieval threshold and rejects scope, expiry, and distractors", async () => {
  const owner = "release-corpus-owner";
  const corpusWorkspace = "release-corpus";
  const { workspace, chinese, synonym, agent, expired } = runWithSystemWorkspaceContext(corpusWorkspace, () => ({
    workspace: store.createMemory({ scope_kind: "workspace", kind: "fact", content: "zircon deployment handoff checklist", tags: ["release"] }),
    chinese: store.createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "星河 发版 核对清单", tags: ["上线"] }),
    synonym: store.createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "orion release handoff checklist", tags: ["ship"] }),
    agent: store.createMemory({ scope_kind: "agent", scope_id: "release-agent", kind: "fact", content: "atlas deployment playbook" }),
    expired: store.createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "zircon retired deployment checklist", expires_at: "2020-01-01T00:00:00.000Z" }),
  }));
  const foreign = runWithSystemWorkspaceContext("release-corpus-foreign", () => store.createMemory({ content: "zircon deployment handoff checklist", kind: "fact" }));

  const searches = await Promise.all([
    searchMemoryRetrieval({ query: "zircon deployment handoff checklist", principalId: owner, workspaceId: corpusWorkspace, scopeKind: "workspace", limit: 20 }),
    searchMemoryRetrieval({ query: "星河 发版 核对清单", principalId: owner, workspaceId: corpusWorkspace, scopeKind: "user", limit: 20 }),
    searchMemoryRetrieval({ query: "orion ship checklist", principalId: owner, workspaceId: corpusWorkspace, scopeKind: "user", limit: 20 }),
    searchMemoryRetrieval({ query: "atlas deployment playbook", principalId: owner, agentId: "release-agent", workspaceId: corpusWorkspace, scopeKind: "agent", limit: 20 }),
  ]);
  const expected = [workspace.memory_id, chinese.memory_id, synonym.memory_id, agent.memory_id];
  const gate = evaluateMemoryFunnel(searches.map((result, index) => ({
    expected_memory_ids: [expected[index]!],
    retrieved_memory_ids: result.hits.map((hit) => hit.memory.memory_id),
    retrieved_records: result.hits.map((hit) => hit.memory),
    workspace_id: corpusWorkspace,
  })), { precision: 0.95, recall: 1 });
  assert.equal(gate.passed, true, JSON.stringify(gate));
  assert.equal(gate.precision, 1);
  assert.equal(gate.recall, 1);

  const defaultIds = searches[0]!.hits.map((hit) => hit.memory.memory_id);
  assert.equal(defaultIds.includes(expired.memory_id), false);
  assert.equal(defaultIds.includes(foreign.memory_id), false);
  const wrongAgent = await searchMemoryRetrieval({ query: "atlas deployment playbook", principalId: owner, agentId: "other-agent", workspaceId: corpusWorkspace, limit: 20 });
  assert.equal(wrongAgent.hits.some((hit) => hit.memory.memory_id === agent.memory_id), false);
  const distractor = runWithSystemWorkspaceContext(corpusWorkspace, () => store.createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "orion cafeteria schedule", tags: ["lunch"] }));
  const noisy = await searchMemoryRetrieval({ query: "orion", principalId: owner, workspaceId: corpusWorkspace, scopeKind: "user", limit: 20 });
  assert.ok(noisy.hits.some((hit) => hit.memory.memory_id === distractor.memory_id));
  const negative = evaluateMemoryFunnel([{
    expected_memory_ids: [synonym.memory_id],
    retrieved_memory_ids: noisy.hits.map((hit) => hit.memory.memory_id),
    retrieved_records: noisy.hits.map((hit) => hit.memory),
    workspace_id: corpusWorkspace,
  }], { precision: 0.95, recall: 1 });
  assert.equal(negative.passed, false, "unrelated lexical matches must block the release gate");
  assert.equal(negative.checks.precision, false);
});
