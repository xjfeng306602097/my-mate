import assert from "node:assert/strict";
import test from "node:test";
import { createMemory } from "../src/memory-store.js";
import { getJson, resetTestRoot, startTestServer } from "./helpers.js";

test("Memory HTTP lists all matching records through pages with accurate totals", async () => {
  resetTestRoot();
  const expected = new Set([1, 2, 3].map(index => createMemory({ content: `pagination-canary ${index}` }).memory_id));
  createMemory({ content: "unrelated content" });
  const server = await startTestServer();
  try {
    const first = await getJson(`${server.baseUrl}/api/memories?query=pagination-canary&limit=2`);
    assert.equal(first.status, 200);
    assert.equal(first.body.total, 3);
    assert.equal(first.body.has_more, true);
    assert.equal(first.body.next_offset, 2);
    const last = await getJson(`${server.baseUrl}/api/memories?query=pagination-canary&limit=2&offset=2`);
    assert.equal(last.body.has_more, false);
    assert.equal(last.body.next_offset, null);
    const records = [...first.body.items as Array<{ memory_id: string }>, ...last.body.items as Array<{ memory_id: string }>];
    assert.equal(records.length, 3);
    assert.deepEqual(new Set(records.map(record => record.memory_id)), expected);
    assert.equal((await getJson(`${server.baseUrl}/api/memories?offset=-1`)).status, 400);
    assert.equal((await getJson(`${server.baseUrl}/api/memories?limit=1.5`)).status, 400);
  } finally { await server.close(); }
});
