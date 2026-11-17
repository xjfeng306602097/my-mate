import assert from "node:assert/strict";
import test from "node:test";
import { executeApprovalDecision, executeApprovalsList } from "../src/commands/approvals.js";

function fakeClient() {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  return { calls, client: {
    async get<T>(path: string) { calls.push({ method: "GET", path }); return { items: [{ action_id: "a1", tool_name: "t", risk_level: "T0", low_risk: true, requested_at: "now" }] } as T; },
    async post<T>(path: string, body: unknown) { calls.push({ method: "POST", path, body }); return { status: "approved" } as T; },
  } };
}

test("approvals list/approve/reject call the session approval routes", async () => {
  const { calls, client } = fakeClient();
  const out: string[] = [];
  const io = { stdout: (l: string) => out.push(l), stderr: () => {} };
  assert.equal(await executeApprovalsList(client, { session: "s 1" }, io), 0);
  assert.match(out[0], /a1\tt\tT0\tlow-risk/);
  assert.equal(await executeApprovalDecision(client, "approve", { session: "s", action: "a1", onlyIfLowRisk: true }, io), 0);
  assert.equal(await executeApprovalDecision(client, "reject", { session: "s", action: "a1" }, io), 0);
  assert.deepEqual(calls.map((c) => c.path), [
    "/api/sessions/s%201/pending-approvals", "/api/sessions/s/pending-approvals/a1/approve", "/api/sessions/s/pending-approvals/a1/reject"]);
  assert.deepEqual(calls[1].body, { only_if_low_risk: true });
  assert.deepEqual(calls[2].body, {});
});
