import assert from "node:assert/strict";
import test from "node:test";
import { findSecretLeaks, flattenMessages, parseExecJson, toolResultsFromBody } from "./lib/headless-smoke-lib.mjs";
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
