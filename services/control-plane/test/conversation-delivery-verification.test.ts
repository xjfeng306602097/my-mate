import assert from "node:assert/strict";
import test from "node:test";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { completionContractForReply } from "../src/conversation-provider.js";
import { createSession } from "../src/session-store.js";
import type { ConversationActionRecord, SessionRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function receipt(session: SessionRecord, tool: string, args: Record<string, unknown>, result: Record<string, unknown>): ConversationActionRecord {
  assert.ok(session.workspace_id);
  return completeConversationAction({ action: createConversationAction({ workspaceId: session.workspace_id, sessionId: session.session_id,
    toolCallId: `call-${tool}`, toolName: tool, arguments: args, riskLevel: "T0" }), result });
}

function verify(session: SessionRecord, userRequest: string, text: string, actions: ConversationActionRecord[]) {
  return completionContractForReply({ session, text, userRequest, finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
    toolResults: actions.map(action => ({ action_id: action.action_id, tool_call_id: action.tool_call_id, tool_name: action.tool_name,
      is_error: action.status !== "succeeded", content: action.result || {} })) });
}

test("direct research needs receipt-backed findings for every requested original source", () => {
  resetTestRoot();
  const session = createSession({ title: "Research verification" });
  const other = createSession({ title: "Unrelated turn" });
  const url = "https://publisher.example/fiscal-report";
  const anotherUrl = "https://office.example/permit-report";
  const publication = (owner: SessionRecord, source: string, quote: string) => receipt(owner, "web_fetch", { url: source },
    { ok: true, url: source, title: "Publication June 2026", content: quote });
  const a = publication(session, url, "The authority completed 16,500 inspections in June 2026.");
  const b = publication(session, anotherUrl, "The office issued 590 permits in June 2026.");
  const foreign = publication(other, anotherUrl, String(b.result!.content));
  const report = (r: ConversationActionRecord, id: string, value: string) => ({ id, status: "verified", value, observed_at: "June 2026",
    quote: r.result!.content, action_id: r.action_id });
  const aRow = report(a, "inspections", "16,500"), bRow = report(b, "permits", "590");
  const request = `Read ${url} and ${anotherUrl}. Return a JSON object with research_findings.`;
  const answer = (...research_findings: unknown[]) => "Results:\n```json\n" + JSON.stringify({ research_findings }) + "\n```";
  assert.equal(verify(session, request, answer(aRow, bRow), [a, b]).status, "satisfied");
  assert.match(verify(session, request, answer(aRow), [a, b]).reason, /required original source/u);
  const inexact = verify(session, request, answer({ ...aRow, value: "16500" }, bRow), [a, b]);
  assert.equal(inexact.status, "incomplete");
  assert.equal(inexact.auto_resume_eligible, false);
  assert.match(inexact.reason, /inspections/u);
  assert.equal(verify(session, request, answer(aRow, { ...bRow, action_id: foreign.action_id }), [a, foreign]).status, "incomplete");
  assert.equal(verify(session, request, answer(aRow, bRow, bRow), [a, b]).status, "incomplete");
  assert.equal(verify(session, "Explain the research_findings schema.", "It contains evidence rows.", []).status, "satisfied");
});

test("a declared research checklist enforces multiple metrics from a single source", () => {
  resetTestRoot();
  const session = createSession({ title: "Checklist verification" });
  const url = "https://publisher.example/annual-report";
  const quote = "The 2025 register contains 16 completed audits and 3 deferred audits.";
  const source = receipt(session, "web_fetch", { url }, { ok: true, url, title: "2025 annual audit", content: quote });
  const request = `Read ${url}. Submit research_findings.\n` + JSON.stringify({ research_requirements: [
    { id: "completed", scope: "register", metric: "completed audits", period: "2025", required: true },
    { id: "deferred", scope: "register", metric: "deferred audits", period: "2025", required: true },
  ] });
  const first = { id: "completed", status: "verified", value: "16", observed_at: "2025", quote, action_id: source.action_id };
  const second = { ...first, id: "deferred", value: "3" };
  const answer = (...research_findings: unknown[]) => JSON.stringify({ research_findings });
  assert.match(verify(session, request, answer(first), [source]).reason, /deferred/u);
  assert.equal(verify(session, request, answer(first, second), [source]).status, "satisfied");
});

test("direct staged changes require a real passing test after the final edit when requested", () => {
  resetTestRoot();
  const session = createSession({ title: "Code verification" });
  const transaction = "txn-verified";
  const run = (args: string[], tx = transaction, code = 0, replay = false) => receipt(session, "workspace_run_command", { command: "node", args },
    { ok: code === 0, transaction_id: tx, exit_code: code, idempotent_replay: replay });
  const before = run(["--test", "test/fixture.mjs"]);
  const staged = receipt(session, "workspace_apply_patch", {}, { ok: true, transaction_id: transaction });
  const unrelated = run(["--test", "test/fixture.mjs"], "txn-other");
  const fakeTest = run(["--version"]);
  const request = "Fix the available implementation and run the public tests.";
  const reply = "The staged change is ready. The tests pass.";
  const invalid = verify(session, request, reply, [before, staged, unrelated, fakeTest]);
  assert.equal(invalid.status, "incomplete");
  assert.equal(invalid.auto_resume_eligible, false);
  assert.match(invalid.reason, /after the final edit/u);
  const after = run(["--test", "test/fixture.mjs"]);
  const replayed = run(["--test", "test/fixture.mjs"], transaction, 0, true);
  assert.equal(verify(session, request, reply, [before, staged, after, replayed]).status, "satisfied");
  const failed = run(["--test", "test/fixture.mjs"], transaction, 1);
  assert.equal(verify(session, request, reply, [staged, after, failed]).status, "incomplete");
  const laterWrite = receipt(session, "workspace_apply_operations", {}, { ok: true, transaction_id: transaction });
  assert.equal(verify(session, request, reply, [staged, after, laterWrite]).status, "incomplete");
  assert.equal(verify(session, "Stage the change. Do not run tests.", "Ready for review.", [staged]).status, "satisfied");
});
