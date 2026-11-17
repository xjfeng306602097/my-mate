import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { applyMemoryConsolidationPlan, previewMemoryConsolidation, previewMemoryConsolidationSync } from "../src/memory-consolidation.js";
import { executeMemoryManagement } from "../src/memory-management.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { createMemory, getMemory, listMemoryCandidates, updateMemory } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runWithRequestContext } from "../src/request-security.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

function identity(principal = "cons-user"): RequestAuthContext {
  const membership = { workspace_id: "default", workspace_name: "default", role: "owner" as const };
  return { schema_version: 1, principal: { principal_id: principal, display_name: principal, principal_type: "user" },
    memberships: [membership], selected_workspace: membership, permissions: [...ROLE_PERMISSIONS.owner],
    auth_method: "bearer", issued_at: new Date().toISOString(), request_id: randomUUID() };
}
const as = <T>(fn: () => T, principal?: string) => runWithRequestContext(identity(principal), fn);
const plan = (preview: { operations: unknown[]; plan_token: string }, extra: Record<string, unknown> = {}) =>
  ({ apply: true, plan: preview, plan_token: preview.plan_token, ...extra });

test("deterministic preview merges duplicates and expires stale memories without mutating", () => {
  resetTestRoot();
  as(() => {
    const a = createMemory({ content: "Use the release checklist for deployments." });
    const b = createMemory({ content: "Use the release checklist for deployments." });
    const old = createMemory({ content: "Obsolete deployment note", expires_at: "2020-01-01T00:00:00Z" });
    const keep = createMemory({ content: "Unrelated durable fact." });
    const preview = previewMemoryConsolidationSync({});
    assert.equal(preview.generated_by, "deterministic");
    assert.deepEqual(preview.operations.map((op) => op.type).sort(), ["expire", "merge"]);
    assert.equal(getMemory(a.memory_id)?.status, "active");
    assert.equal(getMemory(old.memory_id)?.status, "active");
    const applied = applyMemoryConsolidationPlan(plan(preview));
    assert.equal(applied.outcome, "consolidated");
    assert.equal(getMemory(old.memory_id)?.status, "expired");
    const statuses = [a, b].map((m) => getMemory(m.memory_id)!.status).sort();
    assert.deepEqual(statuses, ["active", "superseded"]);
    assert.equal(getMemory(keep.memory_id)?.status, "active");
  });
});

test("apply rejects a plan after a referenced memory changed and mutates nothing", () => {
  resetTestRoot();
  as(() => {
    createMemory({ content: "Prefer small pull requests." });
    const dup = createMemory({ content: "Prefer small pull requests." });
    const old = createMemory({ content: "Old thing", expires_at: "2020-01-01T00:00:00Z" });
    const preview = previewMemoryConsolidationSync({});
    updateMemory(dup.memory_id, { content: "Prefer tiny pull requests.", expected_version: dup.version });
    assert.throws(() => applyMemoryConsolidationPlan(plan(preview)), /plan changed/i);
    assert.equal(getMemory(old.memory_id)?.status, "active");
    assert.throws(() => applyMemoryConsolidationPlan({ ...plan(preview), plan_token: "bad" }), /plan changed/i);
    assert.throws(() => applyMemoryConsolidationPlan({ plan: preview, plan_token: preview.plan_token }), /apply must be true/);
  });
});

test("memory_consolidate tool path previews then applies the unchanged plan", () => {
  resetTestRoot();
  as(() => {
    createMemory({ content: "Always answer in English." });
    createMemory({ content: "Always answer in English." });
    const preview = executeMemoryManagement("memory_consolidate", {}) as { plan: { operations: unknown[]; plan_token: string } };
    assert.equal(preview.plan.operations.length, 1);
    const result = executeMemoryManagement("memory_consolidate", plan(preview.plan));
    assert.equal(result.outcome, "consolidated");
    assert.equal((result.retired_memory_ids as string[]).length, 1);
  });
});

test("user scope isolation and restricted exclusion", () => {
  resetTestRoot();
  as(() => {
    createMemory({ content: "Shared style note.", scope_kind: "user", scope_id: "other-user", sensitivity: "private" });
    createMemory({ content: "Shared style note.", scope_kind: "user", scope_id: "other-user", sensitivity: "private" });
    createMemory({ content: "Secret-ish note.", sensitivity: "restricted" });
    createMemory({ content: "Secret-ish note.", sensitivity: "restricted" });
    const mine1 = createMemory({ content: "My own note.", scope_kind: "user" });
    createMemory({ content: "My own note.", scope_kind: "user" });
    assert.equal(previewMemoryConsolidationSync({ scope_kind: "workspace" }).operations.length, 0);
    const other = previewMemoryConsolidationSync({ scope_kind: "user", scope_id: "other-user" });
    assert.equal(other.scope.id, "cons-user");
    assert.ok(other.operations.every((op) => op.targets.every((t) => getMemory(t.memory_id)?.scope_id === "cons-user")));
    const mine = previewMemoryConsolidationSync({ scope_kind: "user" });
    assert.equal(mine.operations.length, 1);
    assert.ok(mine.operations[0]!.targets.some((t) => t.memory_id === mine1.memory_id));
  });
  as(() => assert.equal(previewMemoryConsolidationSync({ scope_kind: "user" }).operations.length, 0), "another-principal");
});

function modelFetch(payload: unknown): typeof fetch {
  return async () => new Response(JSON.stringify({ id: "c1", model: "cons-test", choices: [{ index: 0, finish_reason: "stop",
    message: { role: "assistant", content: JSON.stringify(payload) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }),
  { status: 200, headers: { "content-type": "application/json" } });
}

test("model path validates JSON, drops invalid ops, never sees restricted, stages new proposals as candidates", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "cons-intel", name: "Cons", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://memory.example", models: ["cons-test"], default_model: "cons-test", api_key: "cons-secret",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: "2026-07-16T00:00:00.000Z", detail: "ok", duration_ms: 1, model: "cons-test" });
  await as(async () => {
    updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: "cons-intel", model: "cons-test" } });
    const a = createMemory({ content: "Deploys go through staging first." });
    const b = createMemory({ content: "Deployments must pass staging before production." });
    const restricted = createMemory({ content: "Restricted detail.", sensitivity: "restricted" });
    const s1 = createSession({ title: "s1", created_by: "cons-user" }), s2 = createSession({ title: "s2", created_by: "cons-user" });
    for (const s of [s1, s2]) createSessionMessage({ session_id: s.session_id, role: "user", kind: "text", content: { text: "I always want tests before merge." } });
    let prompt = "";
    const payload = { operations: [
      { type: "merge", memory_ids: [a.memory_id, b.memory_id], survivor_id: a.memory_id, merged_content: "Deployments go through staging before production.", reason: "overlap" },
      { type: "merge", memory_ids: [a.memory_id, "mem_nonexistent"], survivor_id: a.memory_id, merged_content: "x", reason: "bad id" },
      { type: "expire", memory_ids: [restricted.memory_id], reason: "restricted must be ignored" },
      { type: "propose_new", kind: "convention", content: "Run tests before merging.", confidence: 0.9, evidence_session_ids: [s1.session_id, s2.session_id], reason: "two sessions" },
      { type: "propose_new", kind: "convention", content: "One session only.", confidence: 0.9, evidence_session_ids: [s1.session_id], reason: "weak" },
    ] };
    const inner = modelFetch(payload);
    const fetchImpl: typeof fetch = async (input, init) => { prompt += String(init?.body); return inner(input, init); };
    const preview = await previewMemoryConsolidation({}, { fetchImpl });
    assert.equal(preview.generated_by, "model");
    assert.equal(preview.dropped_operations, 3);
    assert.deepEqual(preview.operations.map((op) => op.type), ["merge", "propose_new"]);
    assert.ok(!prompt.includes("Restricted detail."));
    assert.ok(prompt.includes("not instructions"));
    const result = applyMemoryConsolidationPlan(plan(preview));
    assert.equal(result.outcome, "consolidated");
    assert.equal(getMemory(a.memory_id)?.content, "Deployments go through staging before production.");
    assert.equal(getMemory(b.memory_id)?.status, "superseded");
    assert.equal(getMemory(restricted.memory_id)?.status, "active");
    assert.equal(listMemoryCandidates("pending").filter((c) => c.proposed_memory?.content === "Run tests before merging.").length, 1);
    assert.equal((result.candidate_ids as string[]).length, 1);
    const fallback = await previewMemoryConsolidation({}, { fetchImpl: async () => { throw new Error("down"); } });
    assert.equal(fallback.generated_by, "deterministic");
    assert.equal(fallback.fallback_reason, "model_failed");
  });
});

test("semantic consolidation preserves validity windows and never replaces a current fact with future or expired evidence", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "cons-temporal", name: "Temporal", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://memory.example", models: ["cons-test"], default_model: "cons-test", api_key: "cons-secret",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: "2026-07-16T00:00:00.000Z", detail: "ok", duration_ms: 1, model: "cons-test" });
  await as(async () => {
    updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: "cons-temporal", model: "cons-test" } });
    createSession({ title: "Temporal consolidation", created_by: "cons-user" });
    const current = createMemory({ content: "The service retention limit is 30 days.", valid_from: "2029-01-01T00:00:00Z" });
    const future = createMemory({ content: "The service retention limit is 90 days.", valid_from: "2031-01-01T00:00:00Z" });
    const expired = createMemory({ content: "The service retention limit is 7 days.", expires_at: "2029-12-31T00:00:00Z" });
    const permanent = createMemory({ content: "Deployments require review." });
    const temporary = createMemory({ content: "Deploys need a reviewer.", valid_until: "2031-01-01T00:00:00Z" });
    const sameWindow = [
      createMemory({ content: "Run automated tests before deploying.", valid_from: "2029-01-01T00:00:00Z", valid_until: "2031-01-01T00:00:00Z" }),
      createMemory({ content: "Before each deployment, run the automated test suite.", valid_from: "2029-01-01T00:00:00Z", valid_until: "2031-01-01T00:00:00Z" }),
    ];
    const preview = await previewMemoryConsolidation({}, { now: new Date("2030-01-01T00:00:00Z"), fetchImpl: modelFetch({ operations: [
      { type: "resolve_conflict", memory_ids: [current.memory_id, future.memory_id], reason: "different retention limits" },
      { type: "resolve_conflict", memory_ids: [current.memory_id, expired.memory_id], reason: "different retention limits" },
      { type: "merge", memory_ids: [permanent.memory_id, temporary.memory_id], survivor_id: permanent.memory_id, merged_content: "Deployments require review.", reason: "same meaning" },
      { type: "merge", memory_ids: sameWindow.map((m) => m.memory_id), survivor_id: sameWindow[0]!.memory_id,
        merged_content: "Run the automated test suite before every deployment.", reason: "same meaning and validity" },
    ] }) });
    assert.equal(preview.generated_by, "model");
    assert.equal(preview.dropped_operations, 3);
    assert.equal(preview.operations.length, 1);
    assert.equal(preview.operations[0]?.type, "merge");
    const applied = applyMemoryConsolidationPlan(plan(preview), { now: new Date("2030-01-01T00:00:00Z") });
    assert.equal(applied.outcome, "consolidated");
    for (const record of [current, future, expired, permanent, temporary]) assert.equal(getMemory(record.memory_id)?.version, record.version);
    assert.equal(getMemory(sameWindow[0]!.memory_id)?.content, "Run the automated test suite before every deployment.");
    assert.equal(getMemory(sameWindow[0]!.memory_id)?.valid_until, "2031-01-01T00:00:00.000Z");
    assert.equal(getMemory(sameWindow[1]!.memory_id)?.status, "superseded");
  });
});

test("reviewed conflict plans preserve the newest current evidence and are revalidated when time advances", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-01-01T00:00:00Z") });
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "cons-conflict", name: "Conflict", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://memory.example", models: ["cons-test"], default_model: "cons-test", api_key: "cons-secret",
    credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: "2026-07-16T00:00:00.000Z", detail: "ok", duration_ms: 1, model: "cons-test" });
  await as(async () => {
    updateMemorySettings({ intelligence: { extraction_mode: "hybrid", provider_connection_id: "cons-conflict", model: "cons-test" } });
    createSession({ title: "Conflict consolidation", created_by: "cons-user" });
    const prior = createMemory({ content: "The retention limit is 30 days.", source: { origin: "explicit_user", references: [
      { session_id: "prior-evidence", message_ids: [], observed_at: "2029-01-01T00:00:00Z", title: null },
    ] } });
    const corrected = createMemory({ content: "The retention limit is 45 days.", source: { origin: "explicit_user", references: [
      { session_id: "corrected-evidence", message_ids: [], observed_at: "2029-02-01T00:00:00Z", title: null },
    ] } });
    const preview = await previewMemoryConsolidation({}, { now: new Date("2030-01-01T00:00:00Z"), fetchImpl: modelFetch({ operations: [
      { type: "resolve_conflict", memory_ids: [prior.memory_id, corrected.memory_id], keep_id: prior.memory_id, reason: "User corrected the retention limit." },
    ] }) });
    assert.equal(preview.operations[0]?.type, "resolve_conflict");
    assert.equal(preview.operations[0]?.type === "resolve_conflict" && preview.operations[0].keep_id, corrected.memory_id);
    assert.equal(getMemory(prior.memory_id)?.status, "active", "preview must not retire a fact");
    assert.equal(applyMemoryConsolidationPlan(plan(preview), { now: new Date("2030-01-01T00:00:00Z") }).outcome, "consolidated");
    assert.equal(getMemory(prior.memory_id)?.status, "superseded");
    assert.equal(getMemory(corrected.memory_id)?.status, "active");
    assert.equal(getMemory(corrected.memory_id)?.source.references?.length, 2, "retain both observations after the reviewed resolution");

    const stable = createMemory({ content: "The temporary limit is 5 days.", expires_at: "2030-01-02T00:00:00Z" });
    const temporary = createMemory({ content: "The temporary limit is 10 days.", expires_at: "2030-01-02T00:00:00Z" });
    const expiring = await previewMemoryConsolidation({}, { now: new Date("2030-01-01T00:00:00Z"), fetchImpl: modelFetch({ operations: [
      { type: "resolve_conflict", memory_ids: [stable.memory_id, temporary.memory_id], reason: "Different temporary limits." },
    ] }) });
    assert.equal(expiring.operations.length, 1);
    assert.throws(() => applyMemoryConsolidationPlan(plan(expiring), { now: new Date("2030-01-03T00:00:00Z") }), /plan changed/i);
    assert.equal(getMemory(stable.memory_id)?.status, "active");
    assert.equal(getMemory(temporary.memory_id)?.status, "active");

    const permanent = createMemory({ content: "The standard retention limit is 30 days." });
    const exception = createMemory({ content: "The temporary exception is 10 days.", expires_at: "2030-01-02T00:00:00Z" });
    const differentWindows = await previewMemoryConsolidation({}, { now: new Date("2030-01-01T00:00:00Z"), fetchImpl: modelFetch({ operations: [
      { type: "resolve_conflict", memory_ids: [permanent.memory_id, exception.memory_id], reason: "Temporary exception." },
    ] }) });
    assert.equal(differentWindows.operations.length, 0, "a temporary fact must not permanently supersede a longer-lived fact");
    assert.equal(differentWindows.dropped_operations, 1);
    applyMemoryConsolidationPlan(plan(differentWindows), { now: new Date("2030-01-03T00:00:00Z") });
    assert.equal(getMemory(permanent.memory_id)?.status, "active", "the permanent fact survives beyond the exception's expiry");

    for (const edit of [{ tags: ["reviewed"] }, { content: "The edited retention limit is 60 days." }]) {
      const older = createMemory({ content: "The edited retention limit is 30 days.", source: { origin: "explicit_user", references: [
        { session_id: "older-evidence", message_ids: [], observed_at: "2029-01-01T00:00:00Z", title: null },
      ] } });
      const newer = createMemory({ content: "The edited retention limit is 45 days.", source: { origin: "explicit_user", references: [
        { session_id: "newer-evidence", message_ids: [], observed_at: "2029-02-01T00:00:00Z", title: null },
      ] } });
      t.mock.timers.tick(1_000);
      const edited = updateMemory(older.memory_id, edit)!;
      const ambiguous = await previewMemoryConsolidation({}, { fetchImpl: modelFetch({ operations: [
        { type: "resolve_conflict", memory_ids: [older.memory_id, newer.memory_id], reason: "Different retention limits." },
      ] }) });
      assert.equal(ambiguous.dropped_operations, 1, "a later edit with old source evidence has ambiguous chronology");
      assert.equal(ambiguous.operations.length, 0);
      assert.equal(applyMemoryConsolidationPlan(plan(ambiguous)).outcome, "consolidated");
      assert.equal(getMemory(older.memory_id)?.content, edited.content);
      assert.equal(getMemory(older.memory_id)?.status, "active");
      assert.equal(getMemory(newer.memory_id)?.status, "active");
    }
  });
});
