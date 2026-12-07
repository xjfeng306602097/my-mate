import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { buildAutomaticMemoryRecallContext } from "../src/memory-auto-recall.js";
import { searchMemoryRetrieval, searchMemoryRetrievalCached } from "../src/memory-retrieval-index.js";
import { createMemory } from "../src/memory-store.js";
import { runWithRequestContext } from "../src/request-security.js";
import { createSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { saveTaskWorkspace } from "../src/task-workspace-store.js";
import { resetTestRoot } from "./helpers.js";

const owner = { principal_id: "recall-quality-owner", principal_type: "user" as const, display_name: "Recall quality owner" };
const member = { workspace_id: "default", workspace_name: "Default", role: "owner" as const };
const actor = <T>(run: () => T) => runWithRequestContext({ schema_version: 1, principal: owner,
  memberships: [member], selected_workspace: member, permissions: ["memory.read", "memory.write"],
  auth_method: "bearer", issued_at: new Date().toISOString(), request_id: "recall-quality" }, run);

const memories = {
  rollback: "Release rollback playbook: swap traffic back to the previous deployment image after failed smoke tests. Verification tag quartz-2951.",
  incident: "生产故障复盘约定：按时间顺序整理根因和修复记录，移交时使用交接代号海棠。",
  release: "本项目约定发布交接，项目发布交接代号统一使用 cedar-7281。",
  otherProject: "本项目约定发布交接，项目发布交接代号统一使用 elm-9426。",
  privateNote: "私人测试台账审阅标记统一使用 cobalt-3589。",
  expired: "本项目约定发布交接，过期的发布交接代号是 ember-2714。",
  commonPolicy: "全工作区的工单流转流程要求先确认负责人，再更新状态。",
  maintenance: "定期设施巡检规则：先登记地点，再归档设备状态。",
  printability: "Print fabrication printability checks cover geometry and wall thickness.",
};

const cases = [
  { id: "literal-en", query: "What is the release rollback playbook?", expected: ["rollback"] },
  { id: "rephrased-en", query: "How do we undo a bad rollout?", expected: ["rollback"] },
  { id: "literal-zh", query: "生产故障复盘的交接代号是什么？", expected: ["incident"] },
  { id: "rephrased-zh", query: "线上事故事后分析的移交编号是什么？", expected: [], hybrid: ["incident"] },
  { id: "cross-language", query: "线上变更已经切走流量，出故障时该怎么退回？", expected: [], hybrid: ["rollback"] },
  { id: "project-topic-ambiguity", query: "本项目发布交接代号是什么？", expected: ["release"], project: true },
  { id: "project-fallback", query: "本项目的工单流转流程是什么？", expected: ["commonPolicy"], project: true },
  { id: "short-follow-up", query: "那还是按上次的流程吧。", previous: "请确认发布回滚约定和 release rollback playbook。", expected: ["rollback"] },
  { id: "new-topic", query: "What is the orbital period of Europa?", previous: "Check the release rollback playbook.", expected: [] },
  { id: "word-variant-another-domain", query: "Check the printable mockup?", expected: ["printability"] },
];

function fixtureVector(text: string): number[] {
  if (text.includes(memories.rollback) || [cases[0]!.query, cases[1]!.query, cases[4]!.query].includes(text)) return [1, 0, 0, 0];
  if (text.includes(memories.incident) || [cases[2]!.query, cases[3]!.query].includes(text)) return [0, 1, 0, 0];
  if (text.includes(memories.release) || text === cases[5]!.query) return [0, 0.55, 1, 0];
  if (text.includes(memories.commonPolicy) || text === cases[6]!.query) return [0, 0, 0, 1];
  if (text.includes(memories.maintenance)) return [0.81, 0, 0, Math.sqrt(1 - 0.81 ** 2)];
  return [0, 0, 0, 0];
}

for (const hybrid of [false, true]) test(`annotated Memory recall corpus with ${hybrid ? "hybrid" : "local"} retrieval`, async t => {
  resetTestRoot();
  const envKeys = ["MY_MATE_MEMORY_EMBEDDING_PROVIDER", "MY_MATE_MEMORY_EMBEDDING_BASE_URL", "MY_MATE_MEMORY_EMBEDDING_MODEL"] as const;
  const previousEnv = envKeys.map(key => process.env[key]);
  t.after(() => envKeys.forEach((key, index) => {
    if (previousEnv[index] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[index];
  }));
  envKeys.forEach(key => { delete process.env[key]; });
  const embeddingInputs: string[] = [];
  let delayedQuery: string | null = null;
  if (hybrid) {
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf-8");
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const { input } = JSON.parse(body) as { input: string[] };
        embeddingInputs.push(...input);
        if (input.length === 1 && input[0] === delayedQuery) return;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: input.map((value, index) => ({ index, embedding: fixtureVector(value) })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "openai-compatible";
    process.env.MY_MATE_MEMORY_EMBEDDING_BASE_URL = `http://127.0.0.1:${address.port}`;
    process.env.MY_MATE_MEMORY_EMBEDDING_MODEL = "fixture-vectors";
  }
  await actor(async () => {
    const projectId = "recall-quality-current-project";
    const seeds = Object.entries(memories).map(([name, content]) => {
      const isProject = ["release", "otherProject", "expired"].includes(name);
      const scope = isProject ? { scope_kind: "project" as const, scope_id: name === "otherProject" ? "recall-quality-other-project" : projectId }
        : name === "privateNote" ? { scope_kind: "user" as const, scope_id: owner.principal_id, sensitivity: "private" as const }
        : { scope_kind: "workspace" as const };
      return [name, createMemory({ content, kind: "decision", ...scope, ...(name === "expired" ? { expires_at: "2020-01-01T00:00:00.000Z" } : {}) })] as const;
    });
    const byId = new Map(seeds.map(([name, memory]) => [memory.memory_id, { name, version: memory.version }]));
    const errors: string[] = [];
    const latencies: number[] = [];
    for (const item of cases) {
      const session = createSession({ title: item.id, created_by: owner.principal_id });
      if (item.project) {
        const timestamp = new Date().toISOString();
        saveTaskWorkspace({ task_workspace_id: `fixture-${item.id}`, workspace_id: "default", session_id: session.session_id,
          project_id: projectId, binding_id: "fixture-binding", output_relative_path: "output", status: "active",
          created_at: timestamp, updated_at: timestamp, archived_at: null, metadata: {} });
      }
      for (const text of [item.previous, item.query]) if (text) createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text } });
      const raw = await searchMemoryRetrieval({ query: item.query, principalId: owner.principal_id, projectId: item.project ? projectId : null, limit: 20 });
      assert.ok(raw.hits.every(hit => !["otherProject", "expired"].includes(byId.get(hit.memory.memory_id)?.name || "")), item.id);
      const started = performance.now();
      const injected = await buildAutomaticMemoryRecallContext(session, listSessionMessages(session.session_id));
      latencies.push(performance.now() - started);
      const expected = [...(hybrid && item.hybrid ? item.hybrid : item.expected)].sort();
      const labels = injected.entries.map(entry => byId.get(entry.memory_id)?.name || "unknown").sort();
      if (JSON.stringify(expected) !== JSON.stringify(labels)) errors.push(`${item.id}: expected ${JSON.stringify(expected)}, injected ${JSON.stringify(labels)}, retrieved ${JSON.stringify(raw.hits.map(hit => byId.get(hit.memory.memory_id)?.name))}`);
      assert.ok(injected.entries.every(entry => entry.memory_version === byId.get(entry.memory_id)?.version), item.id);
    }
    assert.ok(embeddingInputs.every(text => !text.includes(memories.privateNote) && !text.includes(memories.expired) && !text.includes(memories.otherProject)), "ineligible document text must never reach the embedding endpoint");
    assert.deepEqual(errors, []);
    t.diagnostic(`Recall preparation median across ${cases.length} fixtures: ${latencies.sort((a, b) => a - b)[Math.floor(latencies.length / 2)]!.toFixed(1)} ms`);
    if (hybrid) {
      const lookup = { query: cases[3]!.query, projectId: null, principalId: owner.principal_id, embeddingBudgetMs: 150 };
      delayedQuery = lookup.query;
      const fallback = await searchMemoryRetrievalCached(lookup);
      assert.equal(fallback.result.embedding_fallback, true);
      delayedQuery = null;
      const recovered = await searchMemoryRetrievalCached(lookup);
      assert.equal(recovered.cache_hit, false);
      assert.equal(recovered.result.embedding_fallback, false);
      assert.ok(recovered.result.hits.some(hit => byId.get(hit.memory.memory_id)?.name === "incident" && hit.evidence.matched_by.includes("embedding")));
    }
  });
});
