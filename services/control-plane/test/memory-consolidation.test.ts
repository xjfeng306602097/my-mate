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
