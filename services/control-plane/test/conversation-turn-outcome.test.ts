import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointStatusFor,
  classifyTurnOutcome,
  publicTerminalStatusFor,
} from "../src/conversation-turn-outcome.js";

test("unknown or missing completion evidence never becomes completed", () => {
  const outcome = classifyTurnOutcome({ providerEvidencePresent: false, providerFinishReason: "stop" });
  assert.equal(outcome.kind, "incomplete");
  assert.equal(checkpointStatusFor(outcome), "resumable");
  assert.equal(publicTerminalStatusFor(outcome), "interrupted");
});

test("only an explicit satisfied completion contract becomes completed", () => {
  const outcome = classifyTurnOutcome({
    providerEvidencePresent: true,
    providerFinishReason: "stop",
    completionContract: { status: "satisfied" },
  });
  assert.deepEqual(outcome, { kind: "completed", contract: "satisfied" });
  assert.equal(checkpointStatusFor(outcome), "completed");
  assert.equal(publicTerminalStatusFor(outcome), "completed");
});

test("blocked, limits, interruptions and failures retain their lifecycle meaning", () => {
  const blocked = classifyTurnOutcome({ blockedReason: "Approval is required." });
  assert.equal(checkpointStatusFor(blocked), "waiting_human");
  assert.equal(publicTerminalStatusFor(blocked), "blocked");

  const budget = classifyTurnOutcome({ limit: "budget" });
  assert.equal(checkpointStatusFor(budget), "waiting_human");
  assert.equal(publicTerminalStatusFor(budget), "interrupted");

  const interrupted = classifyTurnOutcome({ interruptedBy: "shutdown" });
  assert.equal(checkpointStatusFor(interrupted), "resumable");

  const failed = classifyTurnOutcome({ failureCode: "provider_http_error", partialEvidence: { tool_rounds: 1 } });
  assert.equal(checkpointStatusFor(failed), "failed");
  assert.equal(publicTerminalStatusFor(failed), "interrupted");
});

