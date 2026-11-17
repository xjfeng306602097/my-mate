import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getCapabilityRegistry } from "../../src/capability-registry.js";
import { executeConversationTool } from "../../src/conversation-tools.js";
import { createSession, getSession } from "../../src/session-store.js";
import { getConversationAction, listConversationActions, reconcileConversationAction } from "../../src/conversation-action-store.js";

const [mode, directory, endpoint, point] = process.argv.slice(2);
const manifest = path.join(directory, "session.json");
const tool = "closure_external_write";
getCapabilityRegistry().registerTool({
  descriptor: { capability_id: tool, plugin_id: "closure.acceptance", name: tool, description: "Isolated external operation", version: "1", risk_level: "T0", permission_scopes: [], executor: "control-plane", metadata: {} },
  input_schema: { type: "object", properties: { idempotency_key: { type: "string" } }, required: ["idempotency_key"] },
  execution_policy: { side_effects: "external_mutation", max_attempts: 1, idempotency_required: true },
  handler: async () => {
    if (mode === "execute" && point === "before") {
      fs.writeFileSync(path.join(directory, "ready"), "before external dispatch");
      await new Promise(() => {});
    }
    const response = await fetch(endpoint, { method: "POST" });
    assert.equal(response.status, 200);
    const receipt = await response.json() as Record<string, unknown>;
    if (mode === "execute") {
      fs.writeFileSync(path.join(directory, "ready"), "external committed; local receipt not yet saved");
      await new Promise(() => {});
    }
    return { ok: true, ...receipt };
  },
});
const session = mode === "execute" ? createSession({ title: "Side effect crash acceptance" }) : getSession(JSON.parse(fs.readFileSync(manifest, "utf8")).session_id)!;
const call = (id: string) => executeConversationTool({ session, call: { id, name: tool, arguments: { idempotency_key: "one-external-operation" } } });
if (mode === "execute") {
  fs.writeFileSync(manifest, JSON.stringify({ session_id: session.session_id }));
  setInterval(() => {}, 1000);
  await call("first");
} else {
  const original = listConversationActions(session.session_id)[0]!;
  assert.equal(original.status, "unknown");
  const blocked = await call("blocked-after-restart");
  assert.equal(blocked.content.code, "idempotency_action_unknown");
  reconcileConversationAction({ action: getConversationAction(session.session_id, original.action_id)!, outcome: point === "before" ? "retry" : "succeeded", response: { verified_external_receipt: point === "after" } });
  const resolved = await call("after-human-reconciliation");
  assert.equal(resolved.is_error, false);
  const replay = await call("duplicate-after-reconciliation");
  assert.equal(replay.is_error, false);
  console.log(JSON.stringify({ ok: true, recovered_unknown: true, blocked_before_reconciliation: true, point }));
  process.exit(0);
}
