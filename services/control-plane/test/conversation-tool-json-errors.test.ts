import assert from "node:assert/strict";
import test from "node:test";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test("nested graph JSON failures expose a repair location without echoing sensitive arguments", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "Create a workflow" });
  const result = await executeConversationTool({ session, call: { id: "broken-graph", name: "dag_propose", arguments: {
    _invalid_json: '{"credential":"do-not-echo-secret-value","nodes":[{"output_contract":{"properties":{"x":{"type":"string"}}}],"edges":[]}',
  } } });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "invalid_arguments");
  assert.match(String(result.content.message), /Syntax error at offset \d+.*Check the delimiter/);
  assert.match(String(result.content.message), /No operation was executed/);
  assert.doesNotMatch(String(result.content.message), /do-not-echo-secret-value|credential/);
});
