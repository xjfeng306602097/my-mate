import assert from "node:assert/strict";
import test from "node:test";
import { agentDagCriticalPath } from "../src/agent-dag-critical-path.js";
import type { AgentDagRecord, AgentRunRecord } from "../src/types.js";
const node = (id: string, parents: string[] = [], metadata = {}) => ({ node_id: id, status: "completed", depends_on: parents, metadata });
const dag = { dag_id: "dag", nodes: [node("a"), node("b"), node("join", ["a", "b"])], edges: [] } as unknown as AgentDagRecord;
const run = (id: string, seconds: number) => ({ agent_run_id: id, workflow_run_id: "dag", node_run_id: id, started_at: "2026-11-15T00:00:00Z",
  finished_at: new Date(Date.parse("2026-11-15T00:00:00Z") + seconds * 1000).toISOString() }) as AgentRunRecord;
test("parallel branches use the longest dependency path; retries add node work once", () => {
  const first = run("a", 10), retry = { ...run("a", 5), agent_run_id: "a-retry" };
  const result = agentDagCriticalPath(dag, [first, first, retry, run("b", 20), run("join", 3)]);
  assert.equal(result.work_ms, 23000);
  assert.deepEqual(result.node_ids, ["b", "join"]);
  assert.equal(result.bottleneck_node_id, "b");
  assert.equal(result.coverage, "complete");
});
test("selected dependency pins exclude an unused any-join branch and missing timestamps stay partial", () => {
  const selected = { ...dag, nodes: [dag.nodes[0]!, dag.nodes[1]!, { ...dag.nodes[2]!, metadata: { dependency_result_bindings: { a: { result_id: "result-a" } } } }] };
  assert.deepEqual(agentDagCriticalPath(selected, [run("a", 10), run("b", 11), run("join", 3)]).node_ids, ["a", "join"]);
  assert.equal(agentDagCriticalPath(dag, [run("a", 10)]).coverage, "partial");
  assert.equal(agentDagCriticalPath({ ...dag, nodes: [] }, []).work_ms, null);
});
