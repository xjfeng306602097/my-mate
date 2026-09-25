// Read-only source snapshot; retrieval/index mutations stay in a fresh audit directory.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { MemoryRecord } from "../src/types.js";

const repo = path.resolve(import.meta.dirname, "../../..");
const output = path.join(repo, "output/harness-continuation-20260924");
fs.mkdirSync(output, { recursive: true });
process.env.MY_MATE_DATA_DIR = fs.mkdtempSync(path.join(output, "memory-audit-data-"));
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_MEMORY_EMBEDDING_PROVIDER = "disabled";
const source = new DatabaseSync(path.join(repo, "services/control-plane/data/_storage/control-plane.sqlite3"), { readOnly: true });
const records = source.prepare("SELECT json_text FROM json_records WHERE parent_path = ? ORDER BY name").all("memories/default")
  .map((row) => JSON.parse(String(row.json_text)) as MemoryRecord);
source.close();
const { getJsonStorageBackend } = await import("../src/storage-backend.js");
const { MEMORIES_DIR } = await import("../src/config.js");
const { searchMemoryRetrieval, rebuildMemoryRetrievalIndex } = await import("../src/memory-retrieval-index.js");
const storage = getJsonStorageBackend();
for (const record of records) storage.writeJson(path.join(MEMORIES_DIR, "default", `${record.memory_id}.json`), record);
const owner = "studio-orchestrator";
const cases = [
  { query: "四城市工资调研对比报告的待审批 Change Set", relevant: ["mem_04e605ed-5a75-49df-b4e1-8abb5c2cf346"] },
  { query: "四个独立 delegate_task 委派是否成功", relevant: ["mem_1e85c158-8d4f-48b7-9481-c4d7c35789c8"] },
  { query: "北京上海广州深圳薪酬调研为什么没有可靠数据", relevant: ["mem_205be167-0c4b-48bc-b9d5-31ceb6f8ac34"] },
  { query: "任务助手叫什么名字", relevant: ["mem_4f24612c-9ed7-497a-8bb3-e6e203635d7d"] },
  { query: "深南电路网上工作评价两极分化", relevant: ["mem_64dcc748-b3f7-4d5d-8b26-5941116b1be4"] },
  { query: "用户过敏的药物有哪些", relevant: [] },
  { query: "北京开发工程师平均工资的准确数值", relevant: [] },
  { query: "项目下季度已经批准的预算是多少", relevant: [] },
  { query: "用户喜欢的咖啡和颜色", relevant: [] },
];
const results = [];
for (const item of cases) {
  const start = performance.now();
  const result = await searchMemoryRetrieval({ query: item.query, principalId: owner, limit: 3 });
  const ids = result.hits.map((hit) => hit.memory.memory_id);
  results.push({ ...item, retrieved: ids, elapsed_ms: performance.now() - start, true_positives: ids.filter((id) => item.relevant.includes(id)).length, retrieval: result.retrieval });
}
const privacy = await searchMemoryRetrieval({ query: "四城市工资调研 深南电路 My Mate delegate_task", principalId: "audit-other-user", limit: 20 });
const changed = { ...records[0]!, version: records[0]!.version + 1, content: "AUDIT_ONLY_UPDATED_MEMORY_20260924", updated_at: new Date().toISOString() };
storage.writeJson(path.join(MEMORIES_DIR, "default", `${changed.memory_id}.json`), changed);
rebuildMemoryRetrievalIndex();
const updated = await searchMemoryRetrieval({ query: changed.content, principalId: owner, limit: 3 });
storage.writeJson(path.join(MEMORIES_DIR, "default", `${changed.memory_id}.json`), { ...changed, status: "deleted" });
rebuildMemoryRetrievalIndex();
const deleted = await searchMemoryRetrieval({ query: changed.content, principalId: owner, limit: 3 });
const positive = results.filter((r) => r.relevant.length);
const negative = results.filter((r) => !r.relevant.length);
const latencies = results.map((r) => r.elapsed_ms).sort((a,b) => a-b);
const evidence = {
  created_at: new Date().toISOString(), source_read_only: true, source_count: records.length,
  corpus_sha256: createHash("sha256").update(JSON.stringify(records)).digest("hex"),
  annotation: "Assistant-authored relevance labels after reading 5 existing production records; not independent annotations or a representative benchmark. No-answer means no record can answer the requested fact; retrieval is not answer generation.",
  source_quality: "All 5 originated in background review. Includes transient execution narration, self-introduction, and a truncated search excerpt; not a validated durable-memory corpus.",
  metrics: {
    recall_at_3: positive.reduce((n,r) => n+r.true_positives,0) / positive.reduce((n,r) => n+r.relevant.length,0),
    precision_at_3_returned: results.reduce((n,r) => n+r.true_positives,0) / Math.max(1,results.reduce((n,r) => n+r.retrieved.length,0)),
    no_answer_false_positive_rate: negative.filter((r) => r.retrieved.length).length / negative.length,
    p95_ms_including_cold_start: latencies[Math.ceil(latencies.length * .95)-1],
  },
  checks: {
    cross_user_no_leak: privacy.hits.length === 0,
    current_version: updated.hits.some((h) => h.memory.memory_id === changed.memory_id && h.memory.version === changed.version && h.memory.content === changed.content),
    deleted_not_retrieved: !deleted.hits.some((h) => h.memory.memory_id === changed.memory_id),
  }, results,
};
fs.writeFileSync(path.join(output, "real-memory-audit.json"), JSON.stringify(evidence,null,2));
console.log(JSON.stringify({ source_count: evidence.source_count, metrics: evidence.metrics, checks: evidence.checks }));
