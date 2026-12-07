import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { findSecretLeaks, flattenMessages, parseExecJson, toolResultsFromBody, verifyHeadlessDelivery } from "./lib/headless-smoke-lib.mjs";
import { chooseReply, FINAL_TEXT } from "./fixtures/headless-mock-model.mjs";

test("parseExecJson tolerates leading noise", () => {
  assert.equal(parseExecJson('warn\n{"status":"completed","exit_code":0}\n').exit_code, 0);
  assert.throws(() => parseExecJson("nothing"));
});

test("findSecretLeaks ignores short and absent secrets", () => {
  assert.deepEqual(findSecretLeaks(["a sk-abcdef b"], ["sk-abcdef", "zzzzzzzz", "ab"]), ["sk-abcdef"]);
});

test("toolResultsFromBody parses JSON tool content and flattenMessages joins", () => {
  const body = { messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "x", content: '{"engine":"rg"}' }, { role: "tool", content: "plain" }] };
  const r = toolResultsFromBody(body);
  assert.equal(r[0].value.engine, "rg");
  assert.equal(r[1].value, null);
  assert.match(flattenMessages(body), /hi/u);
});

test("mock model scripts tools first then a final answer", () => {
  const first = chooseReply({ messages: [{ role: "user", content: "x" }], tools: [] });
  assert.equal(first.phase, "tools");
  assert.deepEqual(first.reply.tool_calls.map((c) => c.function.name), ["workspace_search", "workspace_glob", "workspace_apply_patch", "workspace_read_text"]);
  assert.equal(chooseReply({ messages: [{ role: "tool", content: "{}" }] }).reply.content, FINAL_TEXT);
  assert.equal(chooseReply({ messages: [], tools: [{ function: { name: "my_mate_connection_probe" } }] }).phase, "probe");
});

function deliveryFixture(t, failure) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "headless-delivery-"));
  t.after(() => { assert.equal(path.dirname(workspace), path.resolve(os.tmpdir())); fs.rmSync(workspace, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(workspace, "file.txt"), "before\n");
  fs.writeFileSync(path.join(workspace, "keep.txt"), "unchanged\n");
  const digest = createHash("sha256").update("after\n").digest("hex");
  const changes = [{ relative_path: "file.txt", after_sha256: digest }];
  let applied = false, applyCalls = 0, key;
  return {
    applyCalls: () => applyCalls,
    input: {
      workspace, sessionId: "session", files: [{ path: "file.txt", before: "before\n", after: "after\n" }], unchangedFiles: { "keep.txt": "unchanged\n" },
      api: async route => {
        if (route.startsWith("/api/runtime/workspace-change-sets/")) return { change_set_id: "cs", session_id: "session", source_root: workspace, status: "pending", changes };
        if (route.includes("workspace-sandbox-file")) {
          assert.equal(new URL(route, "http://local").searchParams.get("transaction_id"), "tx");
          if (failure === "preview") throw new Error("409 workspace_transaction_changed");
          return { sandbox_preview: true, content: "after\n", sha256: failure === "digest" ? "wrong" : digest };
        }
        return { workspace_change_set: { change_set_id: "cs", status: applied ? "applied" : "pending", changes }, workspace_sandbox_files: [{ relative_path: "file.txt", transaction_id: "tx" }] };
      },
      apply: async (id, requestKey) => {
        applyCalls++;
        assert.equal(id, "cs");
        if (key) assert.equal(requestKey, key); else key = requestKey;
        if (failure === "apply") return { change_set_id: "cs", status: "apply_failed" };
        if (failure !== "disk") fs.writeFileSync(path.join(workspace, "file.txt"), "after\n");
        applied = true;
        return { change_set_id: "cs", status: "applied", idempotency_replayed: applyCalls > 1 };
      },
    },
  };
}

test("delivery binds preview to its transaction, applies once and independently checks actual files", async t => {
  const fixture = deliveryFixture(t);
  const result = await verifyHeadlessDelivery(fixture.input);
  assert.equal(result.independent_verification_exit_code, 0);
  assert.equal(result.apply_replayed, true);
  assert.equal(fixture.applyCalls(), 2);
});

for (const failure of ["preview", "digest", "apply", "disk"]) test(`delivery fails closed on ${failure} failure`, async t => {
  const fixture = deliveryFixture(t, failure);
  await assert.rejects(verifyHeadlessDelivery(fixture.input));
  if (failure === "preview" || failure === "digest") assert.equal(fixture.applyCalls(), 0);
});
