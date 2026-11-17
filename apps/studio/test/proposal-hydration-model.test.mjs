import assert from "node:assert/strict";
import test from "node:test";
import {
  hasProposalHydrationSignal,
  PROPOSAL_HYDRATION_RETRY_DELAYS_MS,
  shouldPreserveActiveProposal,
  shouldRetryMissingProposal,
  createProposalSessionLoader,
} from "../src/proposal-hydration-model.js";

test("proposal hydration refreshes a newly provisioned agent before presenting its assignment", async () => {
  const proposal = { proposal_id: "p1", assignments: [{ agent_id: "default-agent" }] };
  const state = { planner: {}, agentDefinitions: [], agentVersions: [], agentReadiness: [] };
  const calls = [];
  const load = createProposalSessionLoader({
    state, render() {}, resetDurableProposalState() {}, getWorkspaceLoadSeq: () => 1,
    preferredDagProposalId: () => "p1", proposalConfirmationErrorPresentation: () => null,
    applyDurableProposalToPlanner(value) {
      assert.equal(state.agentDefinitions[0]?.agent_id, "default-agent");
      state.planner.activeProposal = value;
    },
    request: async (url) => {
      calls.push(url);
      if (url.endsWith("/dag-proposals")) return { items: [{ proposal_id: "p1" }] };
      if (url.endsWith("/p1")) return { proposal };
      assert.equal(url, "/api/agent-catalog");
      return { items: [{ agent_id: "default-agent", status: "active" }], versions: [{ agent_id: "default-agent", version: 1 }], readiness: [{ agent_id: "default-agent", ready: true }] };
    },
  });
  assert.equal(await load("s1", false, 1), proposal);
  assert.equal(state.agentVersions[0].version, 1);
  assert.equal(state.agentReadiness[0].ready, true);
  await load("s1", false, 1);
  assert.equal(calls.filter(url => url === "/api/agent-catalog").length, 1);
});

for (const scenario of ["deleted", "task-scoped", "stale"]) {
  test(`proposal catalog refresh preserves ${scenario} assignment semantics`, async () => {
    const state = { planner: {}, agentDefinitions: [] };
    let sequence = 1;
    let applied = false;
    let catalogReads = 0;
    const proposal = { assignments: [{ agent_id: "unknown", metadata: { task_scoped: scenario === "task-scoped" } }] };
    const load = createProposalSessionLoader({
      state, render() {}, resetDurableProposalState() {}, getWorkspaceLoadSeq: () => sequence,
      preferredDagProposalId: () => "p1", proposalConfirmationErrorPresentation: () => null,
      applyDurableProposalToPlanner() { applied = true; },
      request: async (url) => {
        if (url.endsWith("/dag-proposals")) return { items: [{ proposal_id: "p1" }] };
        if (url.endsWith("/p1")) return { proposal };
        assert.equal(url, "/api/agent-catalog");
        catalogReads += 1;
        if (scenario === "stale") sequence += 1;
        return { items: [] };
      },
    });
    await load("s1", false, 1);
    assert.equal(applied, scenario !== "stale");
    assert.equal(catalogReads, scenario === "task-scoped" ? 0 : 1);
    assert.deepEqual(state.agentDefinitions, [], "unknown or stale Agents must never become valid bindings");
  });
}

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
