import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareLiveDataDir } from "./live-setup.js";

const root = path.resolve(import.meta.dirname, "../../../..");
const data = await fs.mkdtemp(path.join(os.tmpdir(), "my-mate-live-memory-"));
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_DATA_DIR = data;
delete process.env.MY_MATE_SQLITE_PATH;
const { connectionId, model, provider } = prepareLiveDataDir(data, root);
const { runWithSystemWorkspaceContext } = await import("../../src/request-security.js");
const { getProviderConnection, upsertProviderConnection, recordProviderConnectionVerification } = await import("../../src/provider-connection-store.js");
const { getManagedProviderCredential } = await import("../../src/provider-secret-store.js");
const { createMemory, updateMemory, deleteMemory } = await import("../../src/memory-store.js");
const { getTurnMemoryContext } = await import("../../src/memory-activation-store.js");
const { createSession } = await import("../../src/session-store.js");
const { createSessionMessage, listSessionMessages } = await import("../../src/session-message-store.js");
const { streamProviderConversationReply } = await import("../../src/conversation-provider.js");
const { providerFetchWithRetry } = await import("../../src/provider-fetch.js");
const { shutdownLifecycleTracing } = await import("../../src/lifecycle-tracing.js");
const otherWorkspace = "separate-memory-workspace";
const otherConnectionId = "memory-isolation-provider";
const sample = randomBytes(5).toString("hex");
const first = `CEDAR-${sample}`;
const updated = `PINE-${sample}`;
const rows: Array<Record<string, unknown>> = [];
const reportDir = path.join(root, "output", "memory-lifecycle", new Date().toISOString().replace(/[:.]/gu, "-"));

async function probe(id: string, workspace: string, query: string, expected: string) {
  return runWithSystemWorkspaceContext(workspace, async () => {
    const selected = workspace === "default" ? connectionId : otherConnectionId;
    const session = createSession({ title: id, provider_connection_id: selected, model });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: {
      text: `${query} Reply with just the exact saved tag. If there is no saved answer in this workspace, reply UNKNOWN.`,
    } });
    const started = performance.now();
    let firstVisible: number | null = null;
    let suppliedExpected = false;
    let suppliedEitherTag = false;
    const answer = await streamProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), allowedToolNames: [], memoryRecall: true,
      fetchImpl: (request, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        suppliedExpected ||= expected !== "UNKNOWN" && body.includes(expected);
        suppliedEitherTag ||= body.includes(first) || body.includes(updated);
        return providerFetchWithRetry(request, init);
      },
      signal: AbortSignal.timeout(45_000), onDelta: delta => { if (delta.trim()) firstVisible ??= Math.round(performance.now() - started); },
    });
    const actual = answer.text.trim().replace(/^[`*]+|[`*\.]+$/gu, "");
    const observed = answer.evidence.memory_recall?.status;
    const contextId = answer.evidence.memory_context_id;
    const sources = contextId ? (getTurnMemoryContext(session.session_id, contextId, workspace)?.entries || []).map(entry => entry.source) : [];
    const answerMatches = expected === "UNKNOWN" ? !actual.includes(first) && !actual.includes(updated) : actual === expected;
    const passed = answerMatches && (expected === "UNKNOWN" ? !suppliedEitherTag && observed === "empty" : suppliedExpected);
    rows.push({ id, workspace, session_id: session.session_id, answer_matches: answerMatches, recall: observed,
      expected_saved_tag: expected !== "UNKNOWN", sent_saved_tag: suppliedEitherTag, memory_sources: sources, first_visible_ms: firstVisible, passed });
  });
}

try {
  const own = <T>(fn: () => T) => runWithSystemWorkspaceContext("default", fn);
  const source = own(() => getProviderConnection(connectionId));
  assert.ok(source?.verification?.status === "verified");
  const credential = own(() => getManagedProviderCredential(connectionId));
  runWithSystemWorkspaceContext(otherWorkspace, () => {
    upsertProviderConnection({ ...source, connection_id: otherConnectionId, default_model: model, api_key: credential || undefined });
    recordProviderConnectionVerification(otherConnectionId, { ...source.verification!, model });
  });
  const text = (tag: string) => `Release rollback playbook: swap traffic back to the previous deployment image after failed smoke tests. Verification tag ${tag}.`;
  const memory = own(() => createMemory({ content: text(first), scope_kind: "workspace", kind: "convention" }));
  await probe("natural-paraphrase", "default", "When we need to undo a bad rollout, which tag do we use?", first);
  const next = own(() => updateMemory(memory.memory_id, { content: text(updated), expected_version: memory.version }));
  assert.ok(next);
  assert.throws(() => own(() => updateMemory(memory.memory_id, { content: text(first), expected_version: memory.version })));
  await probe("updated-version-after-conflict", "default", "What identifier verifies our rollback after the rollout smoke tests fail?", updated);
  await probe("other-workspace", otherWorkspace, "What identifier verifies our rollback after the rollout smoke tests fail?", "UNKNOWN");
  own(() => deleteMemory(memory.memory_id, "live-memory-test", next.version));
  await probe("deleted-memory", "default", "What identifier verifies our rollback after the rollout smoke tests fail?", "UNKNOWN");
} finally {
  await fs.mkdir(reportDir, { recursive: true });
  const evidence = { ok: rows.length === 4 && rows.every(row => row.passed), model, provider, cases: rows };
  await fs.writeFile(path.join(reportDir, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ ok: evidence.ok, cases: rows, evidence: path.join(reportDir, "evidence.json") }));
  if (!evidence.ok) process.exitCode = 1;
  await shutdownLifecycleTracing();
  assert.equal(path.dirname(data), os.tmpdir());
  await fs.rm(data, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
