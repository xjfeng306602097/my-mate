import assert from "node:assert/strict";
import test from "node:test";
import { fetchE2E } from "./e2e-fetch.mjs";

const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read reset"), { code: "ECONNRESET" }) });

test("a read-only state request recovers one connection reset without changing its deadline", async () => {
  const init = { method: "GET", signal: new AbortController().signal };
  const observed = [];
  const retries = [];
  const response = await fetchE2E("http://127.0.0.1/state", init, code => retries.push(code), async (url, options) => {
    observed.push([url, options]);
    if (observed.length === 1) throw reset();
    return Response.json({ status: "completed" });
  });
  assert.deepEqual(await response.json(), { status: "completed" });
  assert.equal(observed.length, 2);
  assert.ok(observed.every(([url, options]) => url === "http://127.0.0.1/state" && options === init));
  assert.deepEqual(retries, ["ECONNRESET"]);
});

test("mutation, abort, HTTP failure and repeated reset remain failures", async () => {
  for (const init of [{ method: "POST" }, { method: "GET", signal: AbortSignal.abort() }]) {
    let calls = 0;
    await assert.rejects(fetchE2E("http://127.0.0.1/run", init, undefined, async () => { calls += 1; throw reset(); }));
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(fetchE2E("http://127.0.0.1/state", { method: "GET" }, undefined, async () => { calls += 1; throw reset(); }));
  assert.equal(calls, 2, "no third attempt");
  calls = 0;
  const response = await fetchE2E("http://127.0.0.1/state", { method: "GET" }, undefined, async () => { calls += 1; return new Response("denied", { status: 403 }); });
  assert.equal(response.status, 403);
  assert.equal(calls, 1);
});
