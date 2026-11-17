import assert from "node:assert/strict";
import test from "node:test";
import { recoverableCompletionObservations } from "../src/agent-completion-recovery.js";

const observation = (id: string, tool: string, code: string) => ({ action_id: id, tool_name: tool, status: "failed" as const,
  error_code: code, result: { code } });

test("only verified read-only technical/source failures qualify for a correction", () => {
  const failed = observation("pdf", "web_fetch", "web_document_unreadable");
  assert.deepEqual(recoverableCompletionObservations(undefined, [failed], ["web_fetch"]), [], "legacy contracts without failure IDs remain ordinary output corrections");
  assert.deepEqual(recoverableCompletionObservations(["pdf", "pdf"], [failed], ["web_fetch"]),
    [{ action_id: "pdf", tool_name: "web_fetch", error_code: "web_document_unreadable" }]);
  assert.deepEqual(recoverableCompletionObservations(["unknown"], [failed], ["web_fetch"]), []);
  for (const code of ["web_fetch_required_evidence_missing", "web_salary_source_exhausted"]) {
    assert.equal(recoverableCompletionObservations(["gap"], [observation("gap", "web_fetch", code)], ["web_fetch"]).length, 1, code);
  }
  assert.deepEqual(recoverableCompletionObservations(["pdf"], [failed], []), []);
  for (const code of ["web_url_private_blocked", "web_tls_certificate_untrusted", "web_research_budget_reached",
    "desktop_approval_unavailable", "permission_denied", "unknown_failure"]) {
    assert.deepEqual(recoverableCompletionObservations(["x"], [observation("x", "web_fetch", code)], ["web_fetch"]), [], code);
  }
  assert.deepEqual(recoverableCompletionObservations(["x"], [observation("x", "workspace_apply_operations", "web_request_timeout")], ["workspace_apply_operations"]), []);
  assert.deepEqual(recoverableCompletionObservations(["pdf", "x"], [failed, observation("x", "web_fetch", "web_url_private_blocked")], ["web_fetch"]), []);
});
