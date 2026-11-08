import assert from "node:assert/strict";
import test from "node:test";
import {
  hasProposalHydrationSignal,
  PROPOSAL_HYDRATION_RETRY_DELAYS_MS,
  shouldPreserveActiveProposal,
  shouldRetryMissingProposal,
} from "../src/proposal-hydration-model.js";

test("proposal hydration retries when the workspace or completed turn signals a durable proposal", () => {
  assert.equal(hasProposalHydrationSignal({ session: { metadata: { latest_proposal_id: "proposal-1" } } }), true);
  assert.equal(hasProposalHydrationSignal({ workspace_state: { latest_proposal_id: "proposal-1" } }), true);
  assert.equal(hasProposalHydrationSignal({ session: { metadata: { latest_orchestrator_intent: "dag_proposal_review_ready" } } }), true);
  assert.equal(shouldRetryMissingProposal({ sessionId: "session-1", conversationStream: { sessionId: "session-1", completed: true } }), true);
  assert.equal(shouldRetryMissingProposal({ sessionId: "session-1", conversationStream: { sessionId: "session-2", completed: true } }), false);
  assert.deepEqual(PROPOSAL_HYDRATION_RETRY_DELAYS_MS, [0, 120, 320, 700]);
});

test("an empty transient proposal response cannot erase the active proposal", () => {
  assert.equal(shouldPreserveActiveProposal({
    sessionId: "session-1",
    proposalSessionId: "session-1",
    activeProposal: { proposal_id: "proposal-1", status: "review_ready" },
    items: [],
  }), true);
  assert.equal(shouldPreserveActiveProposal({
    sessionId: "session-1",
    proposalSessionId: "session-2",
    activeProposal: { proposal_id: "proposal-1" },
    items: [],
  }), false);
  assert.equal(shouldPreserveActiveProposal({
    sessionId: "session-1",
    proposalSessionId: "session-1",
    activeProposal: { proposal_id: "proposal-1" },
    items: [{ proposal_id: "proposal-1" }],
  }), false);
});
